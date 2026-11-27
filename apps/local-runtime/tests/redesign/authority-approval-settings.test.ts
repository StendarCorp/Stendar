import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  approvalDeadline,
  type ApprovalSettingValue,
  type ApprovalValidity,
} from '@stendar/control/authority/approval-settings';
import {
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  readApprovalSettings,
  resolveApprovalValidity,
  setApprovalSetting,
  type ApprovalSettingsAuditRecord,
  type ApprovalSettingsPersistenceAccess,
} from '@stendar/control/authority/approval-settings/assembly';
import { humanId } from '@stendar/control/identity';
import type { TransactionContext } from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const owner = humanId('human-1');
const recordedAt = '2026-10-09T12:00:00.000Z';

interface Database {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ApprovalSettingsPersistenceAccess;
  readonly appendAudit: (context: TransactionContext, record: ApprovalSettingsAuditRecord) => void;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-approval-settings-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access: ApprovalSettingsPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        return yield* Effect.promise(() =>
          operation({
            resource,
            access,
            appendAudit: (context, record) => {
              appendAuditRecord(context, { persistence, record });
            },
          }),
        );
      }),
    ),
  );
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const read = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(database.resource.read((context) => Effect.sync(() => operation(context))));

const writeExit = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromiseExit(
    database.resource.write((context) => Effect.sync(() => operation(context))),
  );

const write = async <A>(database: Database, operation: (context: TransactionContext) => A) => {
  const exit = await writeExit(database, operation);
  if (Exit.isFailure(exit)) throw new Error('expected the write to commit');
  return exit.value;
};

const set = (
  database: Database,
  settingKey: string,
  value: ApprovalSettingValue,
  expectedVersion: number,
) =>
  write(database, (context) =>
    setApprovalSetting(context, {
      access: database.access,
      humanId: owner,
      settingKey,
      value,
      expectedVersion,
      recordedAt,
      appendAudit: database.appendAudit,
    }),
  );

const resolve = (
  database: Database,
  effectType: string,
  override: ApprovalValidity | null = null,
) =>
  read(database, (context) =>
    resolveApprovalValidity(context, { access: database.access, effectType, override }),
  );

const settings = (database: Database) =>
  read(database, (context) => readApprovalSettings(context, { access: database.access }));

const settingRows = (database: Database) =>
  read(database, (context) =>
    database.access.queryRows(context, 'SELECT * FROM stendar_authority_approval_settings'),
  );

const auditRows = (database: Database) =>
  read(database, (context) =>
    database.access
      .queryRows(
        context,
        'SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records ORDER BY ordinal',
      )
      .map((row) => ({
        scope: row.scope,
        eventType: row.event_type,
        actorId: row.actor_id,
        recordedAt: row.recorded_at,
        evidence: JSON.parse(String(row.evidence_json)) as unknown,
      })),
  );

describe('approval validity resolution', () => {
  it('with no stored settings, exchange resolves to the fifteen-minute default from the default level', async () => {
    await withDatabase(async (database) => {
      const resolved = await resolve(database, 'exchange');

      expect(resolved).toEqual({
        validity: { kind: 'milliseconds', milliseconds: 900_000 },
        source: 'default',
      });
      expect(
        approvalDeadline({ decidedAt: '2026-01-01T00:00:00.000Z', validity: resolved.validity }),
      ).toEqual({ approvalValidUntil: '2026-01-01T00:15:00.000Z', approvalNoExpiry: false });
    });
  });

  it('an effect-type setting outranks the global setting, which still covers other effect types', async () => {
    await withDatabase(async (database) => {
      await set(database, 'global', { kind: 'milliseconds', milliseconds: 60_000 }, 0);
      await set(
        database,
        'effect_type:exchange',
        { kind: 'milliseconds', milliseconds: 120_000 },
        0,
      );

      expect(await resolve(database, 'exchange')).toEqual({
        validity: { kind: 'milliseconds', milliseconds: 120_000 },
        source: 'effect_type',
      });
      expect(await resolve(database, 'other_effect')).toEqual({
        validity: { kind: 'milliseconds', milliseconds: 60_000 },
        source: 'global',
      });
    });
  });

  it('a per-approval no_expiry override outranks every stored level and yields no deadline', async () => {
    await withDatabase(async (database) => {
      await set(database, 'global', { kind: 'milliseconds', milliseconds: 60_000 }, 0);
      await set(
        database,
        'effect_type:exchange',
        { kind: 'milliseconds', milliseconds: 120_000 },
        0,
      );

      const resolved = await resolve(database, 'exchange', { kind: 'no_expiry' });

      expect(resolved).toEqual({ validity: { kind: 'no_expiry' }, source: 'approval' });
      expect(
        approvalDeadline({ decidedAt: '2026-01-01T00:00:00.000Z', validity: resolved.validity }),
      ).toEqual({ approvalValidUntil: null, approvalNoExpiry: true });
    });
  });

  it('clearing the effect-type setting to default makes resolution fall back to the global setting', async () => {
    await withDatabase(async (database) => {
      await set(database, 'global', { kind: 'milliseconds', milliseconds: 60_000 }, 0);
      await set(
        database,
        'effect_type:exchange',
        { kind: 'milliseconds', milliseconds: 120_000 },
        0,
      );

      await set(database, 'effect_type:exchange', { kind: 'default' }, 1);

      expect(await resolve(database, 'exchange')).toEqual({
        validity: { kind: 'milliseconds', milliseconds: 60_000 },
        source: 'global',
      });
    });
  });
});

describe('approval setting writes', () => {
  it('two sets with current versions yield versions 1 and 2, each with its own audit record in the default workspace', async () => {
    await withDatabase(async (database) => {
      const first = await set(database, 'global', { kind: 'no_expiry' }, 0);
      const second = await set(
        database,
        'global',
        { kind: 'milliseconds', milliseconds: 300_000 },
        1,
      );

      expect(first).toEqual({
        kind: 'set',
        setting: { settingKey: 'global', value: { kind: 'no_expiry' }, version: 1 },
      });
      expect(second).toEqual({
        kind: 'set',
        setting: {
          settingKey: 'global',
          value: { kind: 'milliseconds', milliseconds: 300_000 },
          version: 2,
        },
      });
      expect(await settings(database)).toEqual([
        {
          settingKey: 'global',
          value: { kind: 'milliseconds', milliseconds: 300_000 },
          version: 2,
        },
      ]);
      expect(await auditRows(database)).toEqual([
        {
          scope: 'default',
          eventType: 'authority.approval-settings.set',
          actorId: 'human-1',
          recordedAt,
          evidence: {
            settingKey: 'global',
            validityKind: 'no_expiry',
            milliseconds: null,
            version: 1,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
        {
          scope: 'default',
          eventType: 'authority.approval-settings.set',
          actorId: 'human-1',
          recordedAt,
          evidence: {
            settingKey: 'global',
            validityKind: 'milliseconds',
            milliseconds: 300_000,
            version: 2,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('a stale expected version returns version_conflict with the current setting and writes no row and no audit record', async () => {
    await withDatabase(async (database) => {
      const unset = await set(
        database,
        'effect_type:exchange',
        { kind: 'milliseconds', milliseconds: 60_000 },
        3,
      );

      expect(unset).toEqual({
        kind: 'version_conflict',
        setting: { settingKey: 'effect_type:exchange', value: { kind: 'default' }, version: 0 },
      });
      expect(await settingRows(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('clearing keeps the stored version, so a version read before the first set still conflicts', async () => {
    await withDatabase(async (database) => {
      await set(database, 'global', { kind: 'no_expiry' }, 0);
      await set(database, 'global', { kind: 'default' }, 1);

      const stale = await set(database, 'global', { kind: 'no_expiry' }, 0);

      expect(stale).toEqual({
        kind: 'version_conflict',
        setting: { settingKey: 'global', value: { kind: 'default' }, version: 2 },
      });
      expect(await settings(database)).toEqual([
        { settingKey: 'global', value: { kind: 'default' }, version: 2 },
      ]);
      expect(await auditRows(database)).toHaveLength(2);
    });
  });

  it('keys other than global or effect_type with a lowercase effect type return invalid_key and write nothing', async () => {
    await withDatabase(async (database) => {
      for (const settingKey of [
        'workspace:w1',
        'effect_type:Exchange',
        'effect_type:',
        'effect_type:exchange-order',
        `effect_type:${'a'.repeat(65)}`,
        'Global',
        ' global',
      ]) {
        expect(await set(database, settingKey, { kind: 'no_expiry' }, 0), settingKey).toEqual({
          kind: 'invalid_key',
        });
      }
      expect(await settingRows(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('milliseconds that are not a positive safe integer are refused before any write', async () => {
    await withDatabase(async (database) => {
      for (const milliseconds of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const exit = await writeExit(database, (context) =>
          setApprovalSetting(context, {
            access: database.access,
            humanId: owner,
            settingKey: 'global',
            value: { kind: 'milliseconds', milliseconds },
            expectedVersion: 0,
            recordedAt,
            appendAudit: database.appendAudit,
          }),
        );
        expect(Exit.isFailure(exit), String(milliseconds)).toBe(true);
      }
      expect(await settingRows(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('a storage fault at the audit append leaves neither the setting row nor an audit record', async () => {
    await withDatabase(async (database) => {
      await write(database, (context) =>
        database.resource
          .writeTransaction(context)
          .execute(
            "CREATE TRIGGER fail_audit_insert BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          ),
      );

      const exit = await writeExit(database, (context) =>
        setApprovalSetting(context, {
          access: database.access,
          humanId: owner,
          settingKey: 'global',
          value: { kind: 'no_expiry' },
          expectedVersion: 0,
          recordedAt,
          appendAudit: database.appendAudit,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await settingRows(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
      expect(await resolve(database, 'exchange')).toEqual({
        validity: { kind: 'milliseconds', milliseconds: 900_000 },
        source: 'default',
      });
    });
  });
});
