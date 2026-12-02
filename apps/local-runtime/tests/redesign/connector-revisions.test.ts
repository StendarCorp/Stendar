import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import type { ConnectorDefinitionDescriptor } from '@stendar/control/connectors';
import {
  CONNECTORS_PERSISTENCE_DEFINITIONS,
  ConnectorRevisionDigestConflict,
  readConnectorRevisions,
  recordConnectorRevisions,
  type ConnectorsPersistenceAccess,
} from '@stendar/control/connectors/assembly';
import { makeConnectorRevisionRecording } from '@stendar/control/coordination/connector-revisions';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const wallClock = Date.UTC(2026, 9, 30, 12);
const wallClockRecordedAt = '2026-10-30T12:00:00.000Z';
const clockEpoch = 'connector-revisions-epoch';

const coinbaseRevision1: ConnectorDefinitionDescriptor = {
  connectorId: 'coinbase-advanced-trade',
  revision: 1,
  definitionDigest: 'a'.repeat(64),
};

const solanaRevision1: ConnectorDefinitionDescriptor = {
  connectorId: 'solana-jupiter',
  revision: 1,
  definitionDigest: 'c'.repeat(64),
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (Exit.isSuccess(exit)) throw new Error('expected the recording to fail');
  return Cause.squash(exit.cause);
};

const trustedClock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch(clockEpoch)),
  monotonicNow: () => Effect.succeed(wallClock),
  wallClockNow: () => Effect.succeed(wallClock),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(null),
};

const oneMinuteLaterRecordedAt = '2026-10-30T12:01:00.000Z';

const oneMinuteLaterClock: TrustedClockResource = {
  ...trustedClock,
  monotonicNow: () => Effect.succeed(wallClock + 60_000),
  wallClockNow: () => Effect.succeed(wallClock + 60_000),
};

interface Database {
  readonly resource: SqliteProductDatabaseResource;
  readonly access: ConnectorsPersistenceAccess;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connector-revisions-'));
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
        const access: ConnectorsPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...CONNECTORS_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        return yield* Effect.promise(() => operation({ resource, access }));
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

const recordExit = (
  database: Database,
  descriptors: readonly ConnectorDefinitionDescriptor[],
  clock: TrustedClockResource = trustedClock,
) =>
  Effect.runPromiseExit(
    makeConnectorRevisionRecording({
      resource: database.resource,
      access: database.access,
      clock,
    })(descriptors),
  );

const record = async (
  database: Database,
  descriptors: readonly ConnectorDefinitionDescriptor[],
  clock: TrustedClockResource = trustedClock,
) => {
  const exit = await recordExit(database, descriptors, clock);
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
};

const executeInOwnWrite = (database: Database, sql: string, parameters: readonly unknown[] = []) =>
  Effect.runPromise(
    database.resource.write((context) =>
      Effect.sync(() => database.resource.writeTransaction(context).execute(sql, parameters)),
    ),
  );

const revisions = (database: Database) =>
  read(database, (context) => readConnectorRevisions(context, { access: database.access }));

const auditRows = (database: Database) =>
  read(database, (context) =>
    database.access
      .queryRows(
        context,
        'SELECT id, scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records ORDER BY ordinal',
      )
      .map((row) => ({
        id: row.id,
        scope: row.scope,
        eventType: row.event_type,
        actorId: row.actor_id,
        recordedAt: row.recorded_at,
        evidence: JSON.parse(String(row.evidence_json)) as unknown,
      })),
  );

const recordedAudit = (descriptor: ConnectorDefinitionDescriptor, recordedAt: string) => ({
  id: matching.stringMatching(/^aud_[0-9a-f]{32}$/u),
  scope: 'default',
  eventType: 'connectors.revision.recorded',
  actorId: null,
  recordedAt,
  evidence: {
    connectorId: descriptor.connectorId,
    revision: descriptor.revision,
    definitionDigest: descriptor.definitionDigest,
    stendarAttribution: { actorId: null, subjectCredentialIds: [] },
  },
});

describe('connector revision recording', () => {
  it('records a new connector revision once with its first recorded time and one default-workspace audit record', async () => {
    await withDatabase(async (database) => {
      const result = await record(database, [coinbaseRevision1]);

      expect(result).toEqual({ recorded: [coinbaseRevision1] });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
      expect(await auditRows(database)).toEqual([
        recordedAudit(coinbaseRevision1, wallClockRecordedAt),
      ]);
    });
  });

  it('records nothing and appends no audit record when the same connector revision and digest are recorded again', async () => {
    await withDatabase(async (database) => {
      await record(database, [coinbaseRevision1]);

      const result = await record(database, [coinbaseRevision1], oneMinuteLaterClock);

      expect(result).toEqual({ recorded: [] });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
      expect(await auditRows(database)).toEqual([
        recordedAudit(coinbaseRevision1, wallClockRecordedAt),
      ]);
    });
  });

  it('refuses a stored connector revision whose digest changed, naming both digests, and writes no revision or audit record from the same call', async () => {
    await withDatabase(async (database) => {
      await record(database, [coinbaseRevision1]);
      const changed = { ...coinbaseRevision1, definitionDigest: 'b'.repeat(64) };

      const failure = failureOf(await recordExit(database, [solanaRevision1, changed]));

      expect(failure).toBeInstanceOf(ConnectorRevisionDigestConflict);
      expect(failure).toMatchObject({
        connectorId: 'coinbase-advanced-trade',
        revision: 1,
        storedDigest: 'a'.repeat(64),
        definitionDigest: 'b'.repeat(64),
      });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
      expect(await auditRows(database)).toEqual([
        recordedAudit(coinbaseRevision1, wallClockRecordedAt),
      ]);
    });
  });

  it('appends a new revision of a recorded connector and keeps the earlier revision', async () => {
    await withDatabase(async (database) => {
      await record(database, [coinbaseRevision1]);
      const coinbaseRevision2 = {
        ...coinbaseRevision1,
        revision: 2,
        definitionDigest: 'd'.repeat(64),
      };

      const result = await record(database, [coinbaseRevision2], oneMinuteLaterClock);

      expect(result).toEqual({ recorded: [coinbaseRevision2] });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
        { ...coinbaseRevision2, firstRecordedAt: oneMinuteLaterRecordedAt },
      ]);
      expect(await auditRows(database)).toEqual([
        recordedAudit(coinbaseRevision1, wallClockRecordedAt),
        recordedAudit(coinbaseRevision2, oneMinuteLaterRecordedAt),
      ]);
    });
  });

  it('leaves no revision row and no audit record when the revision insert hits a storage fault after an earlier insert in the same call', async () => {
    await withDatabase(async (database) => {
      await executeInOwnWrite(
        database,
        "CREATE TRIGGER fault_connector_revision_insert BEFORE INSERT ON stendar_connectors_revisions WHEN NEW.connector_id = 'solana-jupiter' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const failure = failureOf(await recordExit(database, [coinbaseRevision1, solanaRevision1]));

      expect(failure).toBeInstanceOf(StorageTransactionError);
      expect(await revisions(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('leaves no revision row and no audit record when the audit append hits a storage fault', async () => {
    await withDatabase(async (database) => {
      await executeInOwnWrite(
        database,
        "CREATE TRIGGER fault_connector_revision_audit BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const failure = failureOf(await recordExit(database, [coinbaseRevision1]));

      expect(failure).toBeInstanceOf(StorageTransactionError);
      expect(await revisions(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('records with the checkpoint wall-clock time when trusted time is uncertain', async () => {
    await withDatabase(async (database) => {
      const laterTrustedHighWater = wallClock + 600_000;
      await executeInOwnWrite(
        database,
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [
          laterTrustedHighWater,
          laterTrustedHighWater,
          'previous-boot-epoch',
          'trusted',
          laterTrustedHighWater,
        ],
      );

      const result = await record(database, [coinbaseRevision1]);

      expect(result).toEqual({ recorded: [coinbaseRevision1] });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
      expect(await auditRows(database)).toEqual([
        recordedAudit(coinbaseRevision1, wallClockRecordedAt),
      ]);
    });
  });

  it.each([
    {
      repeat: 'an identical unrecorded revision',
      stored: [],
      descriptors: [solanaRevision1, coinbaseRevision1, coinbaseRevision1],
    },
    {
      repeat: 'an unrecorded revision with two digests',
      stored: [],
      descriptors: [
        solanaRevision1,
        coinbaseRevision1,
        { ...coinbaseRevision1, definitionDigest: 'b'.repeat(64) },
      ],
    },
    {
      repeat: 'an identical recorded revision',
      stored: [coinbaseRevision1],
      descriptors: [solanaRevision1, coinbaseRevision1, coinbaseRevision1],
    },
  ])(
    'refuses a call that names $repeat twice before writing any revision or audit record',
    async ({ stored, descriptors }) => {
      await withDatabase(async (database) => {
        if (stored.length > 0) await record(database, stored);
        const revisionsBefore = await revisions(database);
        const auditBefore = await auditRows(database);

        const failure = failureOf(await recordExit(database, descriptors));

        expect(failure).toBeInstanceOf(StorageTransactionError);
        expect(failure).toMatchObject({ cause: matching.any(TypeError) });
        expect(await revisions(database)).toEqual(revisionsBefore);
        expect(await auditRows(database)).toEqual(auditBefore);
      });
    },
  );

  it('writes no revision or audit record when a call carries a descriptor whose digest is not lowercase hex SHA-256', async () => {
    await withDatabase(async (database) => {
      const malformed = { ...solanaRevision1, definitionDigest: 'C'.repeat(64) };

      const failure = failureOf(await recordExit(database, [coinbaseRevision1, malformed]));

      expect(failure).toBeInstanceOf(StorageTransactionError);
      expect(await revisions(database)).toEqual([]);
      expect(await auditRows(database)).toEqual([]);
    });
  });

  it('reports a changed digest for a stored revision as a digest conflict even when the call repeats that revision', async () => {
    await withDatabase(async (database) => {
      await record(database, [coinbaseRevision1]);
      const changed = { ...coinbaseRevision1, definitionDigest: 'b'.repeat(64) };

      const failure = failureOf(await recordExit(database, [solanaRevision1, changed, changed]));

      expect(failure).toBeInstanceOf(ConnectorRevisionDigestConflict);
      expect(failure).toMatchObject({
        storedDigest: 'a'.repeat(64),
        definitionDigest: 'b'.repeat(64),
      });
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
    });
  });

  it('checks every descriptor against stored revisions before the owner inserts any of them', async () => {
    await withDatabase(async (database) => {
      await record(database, [coinbaseRevision1]);
      const changed = { ...coinbaseRevision1, definitionDigest: 'b'.repeat(64) };

      const thrown = await Effect.runPromise(
        database.resource.write((context) =>
          Effect.sync(() => {
            try {
              recordConnectorRevisions(context, {
                access: database.access,
                descriptors: [solanaRevision1, changed],
                recordedAt: wallClockRecordedAt,
              });
              return null;
            } catch (error) {
              return error;
            }
          }),
        ),
      );

      expect(thrown).toBeInstanceOf(ConnectorRevisionDigestConflict);
      expect(await revisions(database)).toEqual([
        { ...coinbaseRevision1, firstRecordedAt: wallClockRecordedAt },
      ]);
    });
  });
});
