import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { AuditRecord } from '@stendar/control/audit';
import {
  type ProtectedSecretHandleCustody,
  ResourceUnavailable,
  StorageTransactionError,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  generateCredentialHandle,
  generateSecretEffectId,
  listUnfinishedSecretEffects,
  makeSecretEffects,
  markSecretEffectAbandoned,
  markSecretEffectApplied,
  markSecretEffectRemoved,
  readSecretEffect,
  recordSecretEffectIntent,
  type ConnectionsPersistenceAccess,
  type SecretEffects,
} from '@stendar/connections/assembly';
import {
  ConnectionIdSchema,
  SecretEffectIdSchema,
  type ConnectionsTrustedNow,
  type CredentialHandle,
  type SecretEffectId,
  type SecretEffectRecord,
} from '@stendar/connections';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import { protectedSecretFileStore } from '../../../control/tests/support/protected-secret-file-store.js';
import {
  openSqliteTestDatabase,
  type SqliteTestDatabase,
} from '../../../control/tests/support/sqlite-test-database.js';
import { matching } from '../../../tests/matchers.js';
import { columnsOf } from '../../../control/tests/support/stored-columns.js';

type CustodyCall = keyof ProtectedSecretHandleCustody;

interface CustodyFaults {
  readonly failing: Set<CustodyCall>;
  beforeCall?: ((call: CustodyCall) => Promise<void>) | undefined;
}

interface Installation {
  readonly databasePath: string;
  readonly secretFilePath: string;
}

interface Owner {
  readonly secretEffects: SecretEffects;
  readonly resource: SqliteTestDatabase;
  readonly access: ConnectionsPersistenceAccess;
  readonly custody: ProtectedSecretHandleCustody;
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
}

const directories: string[] = [];
const workspaceId = 'workspace-a';
const otherWorkspaceId = 'workspace-b';
const defaultWorkspaceId = 'default';
const actorId = 'human-1';
const requestId = `cer_${'a'.repeat(32)}`;
const intentRecordedAt = '2026-10-23T09:00:00.000Z';
const recoveryRecordedAt = '2026-10-23T10:00:00.000Z';
const purpose = 'provider-credential';
const custodyFaultMessage = 'injected custody fault';

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const noFaults = (): CustodyFaults => ({ failing: new Set() });

const faultInjecting = (
  custody: ProtectedSecretHandleCustody,
  faults: CustodyFaults,
): ProtectedSecretHandleCustody => {
  const guarded = <A, E>(
    call: CustodyCall,
    operation: () => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | ResourceUnavailable> =>
    Effect.flatMap(
      Effect.promise(() => faults.beforeCall?.(call) ?? Promise.resolve()),
      (): Effect.Effect<A, E | ResourceUnavailable> =>
        faults.failing.has(call)
          ? Effect.fail(
              new ResourceUnavailable({
                resource: 'protected-secret-custody',
                cause: new Error(custodyFaultMessage),
              }),
            )
          : operation(),
    );
  return {
    importBearer: (input) => guarded('importBearer', () => custody.importBearer(input)),
    importSigningKey: (input) => guarded('importSigningKey', () => custody.importSigningKey(input)),
    signWithHandle: (input) => guarded('signWithHandle', () => custody.signWithHandle(input)),
    deleteHandle: (input) => guarded('deleteHandle', () => custody.deleteHandle(input)),
    listHandles: (input) => guarded('listHandles', () => custody.listHandles(input)),
  };
};

const clock =
  (now: ConnectionsTrustedNow) =>
  (_context: TransactionContext): Effect.Effect<ConnectionsTrustedNow> =>
    Effect.succeed(now);

const intentClock = clock({
  kind: 'trusted',
  nowMilliseconds: Date.parse(intentRecordedAt),
  recordedAt: intentRecordedAt,
});
const uncertainRecoveryClock = clock({ kind: 'clock_uncertain', recordedAt: recoveryRecordedAt });

const createInstallation = async (): Promise<Installation> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-secret-effects-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return { databasePath, secretFilePath: join(directory, 'secrets.json') };
};

const accessFor = (resource: SqliteTestDatabase): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withOwner = async <A>(
  installation: Installation,
  options: {
    readonly faults?: CustodyFaults;
    readonly trustedTime?: ReturnType<typeof clock>;
  },
  operation: (owner: Owner) => Promise<A>,
): Promise<A> => {
  const storedCustody = createProtectedSecretCustodyResource(
    protectedSecretFileStore(installation.secretFilePath),
  );
  const custody = faultInjecting(storedCustody, options.faults ?? noFaults());
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(installation.databasePath);
        const access = accessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        const secretEffects = makeSecretEffects({
          resource,
          access,
          trustedTime: options.trustedTime ?? intentClock,
          appendAudit: (context, record) => {
            appendAuditRecord(context, { persistence, record });
          },
          custody,
        });
        return yield* Effect.promise(() =>
          operation({
            secretEffects,
            resource,
            access,
            custody: storedCustody,
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 100 })),
          }),
        );
      }),
    ),
  );
};

const recoverWithNewOwner = (installation: Installation, faults: CustodyFaults = noFaults()) =>
  withOwner(installation, { faults, trustedTime: uncertainRecoveryClock }, (owner) =>
    Effect.runPromise(owner.secretEffects.recoverAtStartup()),
  );

const read = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(owner.resource.read((context) => Effect.sync(() => operation(context))));

const write = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  Effect.runPromise(owner.resource.write((context) => Effect.sync(() => operation(context))));

const writeExit = <A>(owner: Owner, operation: (context: TransactionContext) => A) =>
  Effect.runPromiseExit(owner.resource.write((context) => Effect.sync(() => operation(context))));

const executeInOwnWrite = (owner: Owner, sql: string): Promise<void> =>
  Effect.runPromise(
    owner.resource.write((context) =>
      Effect.sync(() => owner.resource.writeTransaction(context).execute(sql)),
    ),
  );

const readEffect = (owner: Owner, secretEffectId: string): Promise<SecretEffectRecord | null> =>
  read(owner, (context) =>
    readSecretEffect(context, {
      access: owner.access,
      secretEffectId: SecretEffectIdSchema.parse(secretEffectId),
    }),
  );

const secretEffectRows = (owner: Owner) =>
  read(owner, (context) =>
    columnsOf(owner.access.queryRows(context, 'SELECT * FROM stendar_connections_secret_effects')),
  );

const listedHandles = (owner: Owner) => Effect.runPromise(owner.custody.listHandles({ purpose }));

const generatedPrivateKeyPem = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey,
  };
};

const importGeneratedKey = (owner: Owner, handle: string) =>
  Effect.runPromise(
    owner.secretEffects.importKey({
      handle,
      privateKeyPem: generatedPrivateKeyPem().privateKeyPem,
    }),
  );

const intendAndImport = async (owner: Owner) => {
  const intent = await Effect.runPromise(
    owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
  );
  await importGeneratedKey(owner, intent.handle);
  return intent;
};

const recordDeletionIntent = (owner: Owner, handle: CredentialHandle): Promise<SecretEffectId> => {
  const secretEffectId = generateSecretEffectId();
  return write(owner, (context) => {
    recordSecretEffectIntent(context, {
      access: owner.access,
      secretEffectId,
      workspaceId,
      kind: 'delete',
      credentialHandle: handle,
      requestId: null,
      connectionId: null,
      recordedAt: intentRecordedAt,
    });
    return secretEffectId;
  });
};

const activeConnectionId = ConnectionIdSchema.parse(`con_${'c'.repeat(32)}`);
const secondConnectionId = ConnectionIdSchema.parse(`con_${'d'.repeat(32)}`);
const activePortfolioUuid = '8f1b0c2e-3d4a-4b5c-9d6e-7f8a9b0c1d2e';
const secondPortfolioUuid = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

interface ConnectionRow {
  readonly handle: string;
  readonly state: 'active' | 'disconnected';
  readonly connectionId?: string;
  readonly portfolioUuid?: string;
}

const insertConnectionRowIn = (owner: Owner, context: TransactionContext, input: ConnectionRow) => {
  const portfolioUuid = input.portfolioUuid ?? activePortfolioUuid;
  const row: Readonly<Record<string, unknown>> = {
    connection_id: input.connectionId ?? activeConnectionId,
    workspace_id: workspaceId,
    connector_id: 'coinbase-advanced-trade',
    connector_revision: 1,
    rail: 'live_rail',
    label: null,
    provider_account_ref: portfolioUuid,
    account_kind: 'DEFAULT',
    books_account_id: `coinbase:live:${portfolioUuid}`,
    settlement_asset: 'USD',
    credential_handle: input.handle,
    credential_key_name: 'organizations/org-1/apiKeys/key-1',
    credential_fingerprint: 'e'.repeat(64),
    credential_algorithm: 'ecdsa-p256',
    can_view: 1,
    can_trade: 1,
    can_transfer: 0,
    permissions_observed_at: intentRecordedAt,
    warnings_json: '["shared_key_risk"]',
    transfer_override: 0,
    state: input.state,
    blocked_reason: null,
    created_at: intentRecordedAt,
    updated_at: intentRecordedAt,
    version: 1,
  };
  const columns = Object.keys(row);
  owner.access.execute(
    context,
    `INSERT INTO stendar_connections_records (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    Object.values(row),
  );
};

const insertConnectionRow = (owner: Owner, input: ConnectionRow) =>
  write(owner, (context) => insertConnectionRowIn(owner, context, input));

const liveConnectionHandles = (owner: Owner) =>
  read(owner, (context) =>
    columnsOf(
      owner.access.queryRows(
        context,
        "SELECT credential_handle FROM stendar_connections_records WHERE state <> 'disconnected'",
      ),
    ).map((row) => String(row.credential_handle)),
  );

const recoverWhileSecondConnectionWrites = (
  installation: Installation,
  writerOperation: (writer: Owner, context: TransactionContext) => void,
) => {
  const faults: CustodyFaults = { failing: new Set() };
  return withOwner(installation, {}, async (writer) => {
    let writerExit: Exit.Exit<void, StorageTransactionError> | undefined;
    faults.beforeCall = async (call) => {
      if (call !== 'deleteHandle') return;
      faults.beforeCall = undefined;
      writerExit = await writeExit(writer, (context) => writerOperation(writer, context));
    };
    const report = await withOwner(
      installation,
      { faults, trustedTime: uncertainRecoveryClock },
      (owner) => Effect.runPromise(owner.secretEffects.recoverAtStartup()),
    );
    if (writerExit === undefined) throw new Error('expected the writer to run during the deletion');
    return { report, writerExit };
  });
};

const recoverWhileListingWrites = (
  installation: Installation,
  writerOperation: (owner: Owner, context: TransactionContext) => void,
  failing: readonly CustodyCall[] = [],
) => {
  const faults: CustodyFaults = { failing: new Set(failing) };
  return withOwner(installation, { faults, trustedTime: uncertainRecoveryClock }, (owner) => {
    faults.beforeCall = async (call) => {
      if (call !== 'listHandles') return;
      faults.beforeCall = undefined;
      await write(owner, (context) => writerOperation(owner, context));
    };
    return Effect.runPromise(owner.secretEffects.recoverAtStartup());
  });
};

const failureOf = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (!Exit.isFailure(exit)) throw new Error('expected a failure');
  return Cause.squash(exit.cause);
};

describe('connections secret-effect procedure', () => {
  it('commits an intended import record with a fresh pcr handle and one audit record scoped to its workspace, and writes no custody entry', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intent = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      expect(intent.handle).toMatch(/^pcr_[0-9a-f]{32}$/u);
      expect(intent.secretEffectId).toMatch(/^sef_[0-9a-f]{32}$/u);
      expect(await readEffect(owner, intent.secretEffectId)).toEqual({
        secretEffectId: intent.secretEffectId,
        workspaceId,
        kind: 'import',
        state: 'intended',
        credentialHandle: intent.handle,
        requestId,
        connectionId: null,
        createdAt: intentRecordedAt,
        updatedAt: intentRecordedAt,
        version: 1,
      });
      const audit = await owner.auditRecords();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        scope: workspaceId,
        eventType: 'connections.secret-effect.intended',
        recordedAt: intentRecordedAt,
        actorId,
        evidence: { secretEffectId: intent.secretEffectId, kind: 'import', state: 'intended' },
      });
      expect(audit[0]?.id).toMatch(/^aud_[0-9a-f]{32}$/u);
      expect(JSON.stringify(audit)).not.toContain(intent.handle);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('gives each intent a distinct handle and secret-effect ID', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const first = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const second = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      expect(second.handle).not.toBe(first.handle);
      expect(second.secretEffectId).not.toBe(first.secretEffectId);
    });
  });

  it('leaves no record, no audit record, and no custody entry after a storage fault at the intent insert', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(
        owner,
        "CREATE TRIGGER fail_secret_effect_insert BEFORE INSERT ON stendar_connections_secret_effects BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const exit = await Effect.runPromiseExit(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      expect(failureOf(exit)).toBeInstanceOf(StorageTransactionError);
      expect(await secretEffectRows(owner)).toEqual([]);
      expect(await owner.auditRecords()).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('leaves no intent record after a storage fault at the intent audit append', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(
        owner,
        "CREATE TRIGGER fail_audit_insert BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const exit = await Effect.runPromiseExit(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      expect(failureOf(exit)).toBeInstanceOf(StorageTransactionError);
      expect(await secretEffectRows(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('imports the key under the provider-credential purpose so it signs, and writes nothing to the database', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intent = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const before = await secretEffectRows(owner);
      const key = generatedPrivateKeyPem();
      const imported = await Effect.runPromise(
        owner.secretEffects.importKey({ handle: intent.handle, privateKeyPem: key.privateKeyPem }),
      );
      expect(imported).toMatchObject({ handle: intent.handle, algorithm: 'ecdsa-p256' });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
      const payload = new TextEncoder().encode('secret-effect payload');
      const signature = await Effect.runPromise(
        owner.custody.signWithHandle({
          purpose,
          handle: intent.handle,
          payload,
          encoding: 'ieee-p1363',
        }),
      );
      expect(
        verify('sha256', payload, { key: key.publicKey, dsaEncoding: 'ieee-p1363' }, signature),
      ).toBe(true);
      expect(await secretEffectRows(owner)).toEqual(before);
      expect(await owner.auditRecords()).toHaveLength(1);
    });
  });

  it('deletes an abandoned import from custody, then commits removed with one audit record scoped to its workspace', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intent = await intendAndImport(owner);
      await write(owner, (context) =>
        markSecretEffectAbandoned(context, {
          access: owner.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      await Effect.runPromise(
        owner.secretEffects.removeHandle({ secretEffectId: intent.secretEffectId }),
      );
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 3,
      });
      expect(await listedHandles(owner)).toEqual([]);
      const audit = await owner.auditRecords();
      expect(audit.map((record) => [record.scope, record.eventType])).toEqual([
        [workspaceId, 'connections.secret-effect.intended'],
        [workspaceId, 'connections.secret-effect.removed'],
      ]);
      expect(audit[1]).toMatchObject({
        actorId: null,
        evidence: { secretEffectId: intent.secretEffectId, kind: 'import', state: 'removed' },
      });
    });
  });

  it('deletes the handle of an intended deletion from custody, then commits removed', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = generateCredentialHandle();
      await importGeneratedKey(owner, handle);
      const secretEffectId = await recordDeletionIntent(owner, handle);
      await Effect.runPromise(owner.secretEffects.removeHandle({ secretEffectId }));
      expect(await readEffect(owner, secretEffectId)).toMatchObject({
        kind: 'delete',
        state: 'removed',
        version: 2,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('changes nothing when removeHandle meets a record that is already removed', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = generateCredentialHandle();
      const secretEffectId = await recordDeletionIntent(owner, handle);
      await Effect.runPromise(owner.secretEffects.removeHandle({ secretEffectId }));
      await importGeneratedKey(owner, handle);
      const rows = await secretEffectRows(owner);
      const audit = await owner.auditRecords();
      await Effect.runPromise(owner.secretEffects.removeHandle({ secretEffectId }));
      expect(await secretEffectRows(owner)).toEqual(rows);
      expect(await owner.auditRecords()).toEqual(audit);
      expect(await listedHandles(owner)).toEqual([handle]);
    });
  });

  it('leaves the record unchanged and returns the custody failure when removeHandle cannot delete, and a later recovery removes it', async () => {
    const installation = await createInstallation();
    const faults: CustodyFaults = { failing: new Set(['deleteHandle']) };
    const intent = await withOwner(installation, { faults }, async (owner) => {
      const imported = await intendAndImport(owner);
      await write(owner, (context) =>
        markSecretEffectAbandoned(context, {
          access: owner.access,
          secretEffectId: imported.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      const before = await readEffect(owner, imported.secretEffectId);
      const exit = await Effect.runPromiseExit(
        owner.secretEffects.removeHandle({ secretEffectId: imported.secretEffectId }),
      );
      expect(failureOf(exit)).toBeInstanceOf(ResourceUnavailable);
      expect(await readEffect(owner, imported.secretEffectId)).toEqual(before);
      expect(await listedHandles(owner)).toEqual([imported.handle]);
      expect((await owner.auditRecords()).map((record) => record.eventType)).toEqual([
        'connections.secret-effect.intended',
      ]);
      return imported;
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({ state: 'removed' });
      expect(await listedHandles(owner)).toEqual([]);
    });
  }, 120_000);

  it('reports a malformed handle or secret-effect ID as a defect when the program runs, not when it is built', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const programs: readonly (() => Effect.Effect<unknown, unknown>)[] = [
        () => owner.secretEffects.importKey({ handle: 'pcr_not-a-handle', privateKeyPem: '' }),
        () => owner.secretEffects.removeHandle({ secretEffectId: 'sef_not-an-id' }),
      ];
      for (const build of programs) {
        const program = build();
        const exit = await Effect.runPromiseExit(program);
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      }
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('refuses to remove the handle of an applied import and keeps the handle in custody', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intent = await intendAndImport(owner);
      await write(owner, (context) =>
        markSecretEffectApplied(context, {
          access: owner.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      const exit = await Effect.runPromiseExit(
        owner.secretEffects.removeHandle({ secretEffectId: intent.secretEffectId }),
      );
      expect(failureOf(exit)).toBeInstanceOf(TypeError);
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({ state: 'applied' });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
    });
  });
});

describe('connections secret-effect participants', () => {
  it('move a record one allowed step, advance its version, and set its update time', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intent = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const moved = await write(owner, (context) =>
        markSecretEffectApplied(context, {
          access: owner.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: recoveryRecordedAt,
        }),
      );
      expect(moved).toMatchObject({
        state: 'applied',
        version: 2,
        createdAt: intentRecordedAt,
        updatedAt: recoveryRecordedAt,
      });
      expect(await readEffect(owner, intent.secretEffectId)).toEqual(moved);
    });
  });

  it('throw TypeError for a move the state machine forbids and leave the record unchanged', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const applied = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      await write(owner, (context) =>
        markSecretEffectApplied(context, {
          access: owner.access,
          secretEffectId: applied.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      const deletion = await recordDeletionIntent(owner, generateCredentialHandle());
      const forbidden = [
        [markSecretEffectRemoved, applied.secretEffectId],
        [markSecretEffectAbandoned, applied.secretEffectId],
        [markSecretEffectApplied, deletion],
        [markSecretEffectAbandoned, deletion],
      ] as const;
      const before = await secretEffectRows(owner);
      for (const [participant, secretEffectId] of forbidden) {
        const exit = await writeExit(owner, (context) =>
          participant(context, {
            access: owner.access,
            secretEffectId,
            recordedAt: recoveryRecordedAt,
          }),
        );
        expect(failureOf(exit)).toBeInstanceOf(TypeError);
      }
      expect(await secretEffectRows(owner)).toEqual(before);
    });
  });

  it('list exactly the records whose state is not terminal for their kind', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const intended = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const abandoned = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const applied = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const removed = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      const pendingDeletion = await recordDeletionIntent(owner, generateCredentialHandle());
      const finishedDeletion = await recordDeletionIntent(owner, generateCredentialHandle());
      await write(owner, (context) => {
        const move = (
          participant: typeof markSecretEffectApplied,
          secretEffectId: SecretEffectId,
        ) =>
          participant(context, {
            access: owner.access,
            secretEffectId,
            recordedAt: intentRecordedAt,
          });
        move(markSecretEffectAbandoned, abandoned.secretEffectId);
        move(markSecretEffectApplied, applied.secretEffectId);
        move(markSecretEffectRemoved, removed.secretEffectId);
        move(markSecretEffectRemoved, finishedDeletion);
      });
      const unfinished = await read(owner, (context) =>
        listUnfinishedSecretEffects(context, { access: owner.access }),
      );
      expect(unfinished.map((record) => record.secretEffectId).toSorted()).toEqual(
        [intended.secretEffectId, abandoned.secretEffectId, pendingDeletion].toSorted(),
      );
    });
  });
});

describe('connections secret-effect startup recovery from a new owner instance', () => {
  it('recovers a crash after the intent and before the import to removed, and custody lists no handle', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, (owner) =>
      Effect.runPromise(owner.secretEffects.intendImport({ workspaceId, requestId, actorId })),
    );
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 2,
        updatedAt: recoveryRecordedAt,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('recovers a crash after the import and before any commit by deleting the handle, then marking the record removed', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({ state: 'removed' });
      expect(await listedHandles(owner)).toEqual([]);
    });
  }, 120_000);

  it('recovers an abandoned import whose deletion did not happen by deleting the handle, then marking the record removed', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, async (owner) => {
      const imported = await intendAndImport(owner);
      await write(owner, (context) =>
        markSecretEffectAbandoned(context, {
          access: owner.access,
          secretEffectId: imported.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      return imported;
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 3,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('recovers an intended deletion by deleting the handle, then marking the record removed', async () => {
    const installation = await createInstallation();
    const deletion = await withOwner(installation, {}, async (owner) => {
      const handle = generateCredentialHandle();
      await importGeneratedKey(owner, handle);
      return recordDeletionIntent(owner, handle);
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, deletion)).toMatchObject({ kind: 'delete', state: 'removed' });
      expect(await listedHandles(owner)).toEqual([]);
    });
  }, 120_000);

  it('reports a custody failure during a deletion as unrecovered, leaves that record intended, continues with the next record, and a later recovery removes it', async () => {
    const installation = await createInstallation();
    const { deletion, handle, orphanIntent } = await withOwner(installation, {}, async (owner) => {
      const deletionHandle = generateCredentialHandle();
      await importGeneratedKey(owner, deletionHandle);
      const recorded = await recordDeletionIntent(owner, deletionHandle);
      const intent = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId, requestId, actorId }),
      );
      return { deletion: recorded, handle: deletionHandle, orphanIntent: intent };
    });
    expect(await recoverWithNewOwner(installation, { failing: new Set(['deleteHandle']) })).toEqual(
      {
        applied: 0,
        removed: 1,
        unrecovered: [
          {
            secretEffectId: deletion,
            kind: 'delete',
            state: 'intended',
            reason: 'custody_failed',
          },
        ],
      },
    );
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, deletion)).toMatchObject({ state: 'intended', version: 1 });
      expect(await readEffect(owner, orphanIntent.secretEffectId)).toMatchObject({
        state: 'removed',
      });
      expect(await listedHandles(owner)).toEqual([handle]);
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, deletion)).toMatchObject({ state: 'removed' });
      expect(await listedHandles(owner)).toEqual([]);
    });
  }, 120_000);

  it('reports a custody listing failure as unrecovered and leaves the record unchanged', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    expect(await recoverWithNewOwner(installation, { failing: new Set(['listHandles']) })).toEqual({
      applied: 0,
      removed: 0,
      unrecovered: [
        {
          secretEffectId: intent.secretEffectId,
          kind: 'import',
          state: 'intended',
          reason: 'custody_failed',
        },
      ],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'intended',
        version: 1,
      });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
    });
  });

  it('recovers an intended import that a non-disconnected connection row names to applied, and custody still holds the handle', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, async (owner) => {
      const imported = await intendAndImport(owner);
      await insertConnectionRow(owner, { handle: imported.handle, state: 'active' });
      return imported;
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 1,
      removed: 0,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'applied',
        version: 2,
      });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
    });
  });

  it('treats a handle named only by a disconnected connection row as unreferenced and removes it', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, async (owner) => {
      const imported = await intendAndImport(owner);
      await insertConnectionRow(owner, { handle: imported.handle, state: 'disconnected' });
      return imported;
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({ state: 'removed' });
      expect(await listedHandles(owner)).toEqual([]);
    });
  }, 120_000);

  it('never deletes a custody handle that has no record', async () => {
    const installation = await createInstallation();
    const unrecorded = generateCredentialHandle();
    await withOwner(installation, {}, async (owner) => {
      await importGeneratedKey(owner, unrecorded);
      await intendAndImport(owner);
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await listedHandles(owner)).toEqual([unrecorded]);
    });
  }, 120_000);

  it('scopes every recovery audit record to the default workspace and every intent and removal record to its own workspace, without the handle in evidence', async () => {
    const installation = await createInstallation();
    const handles = await withOwner(installation, {}, async (owner) => {
      const removedIntent = await intendAndImport(owner);
      await write(owner, (context) =>
        markSecretEffectAbandoned(context, {
          access: owner.access,
          secretEffectId: removedIntent.secretEffectId,
          recordedAt: intentRecordedAt,
        }),
      );
      await Effect.runPromise(
        owner.secretEffects.removeHandle({ secretEffectId: removedIntent.secretEffectId }),
      );
      const crashed = await Effect.runPromise(
        owner.secretEffects.intendImport({ workspaceId: otherWorkspaceId, requestId, actorId }),
      );
      const appliedIntent = await intendAndImport(owner);
      await insertConnectionRow(owner, { handle: appliedIntent.handle, state: 'active' });
      return [removedIntent.handle, crashed.handle, appliedIntent.handle];
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 1,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      const audit = await owner.auditRecords();
      expect(audit.map((record) => [record.eventType, record.scope])).toEqual([
        ['connections.secret-effect.intended', workspaceId],
        ['connections.secret-effect.removed', workspaceId],
        ['connections.secret-effect.intended', otherWorkspaceId],
        ['connections.secret-effect.intended', workspaceId],
        ['connections.secret-effect.recovered', defaultWorkspaceId],
        ['connections.secret-effect.recovered', defaultWorkspaceId],
      ]);
      expect(
        audit
          .filter((record) => record.eventType === 'connections.secret-effect.recovered')
          .map((record) => [record.recordedAt, record.evidence]),
      ).toEqual(
        matching.arrayContaining([
          [
            recoveryRecordedAt,
            matching.objectContaining({ state: 'removed', step: 'mark_removed' }),
          ],
          [
            recoveryRecordedAt,
            matching.objectContaining({ state: 'applied', step: 'mark_applied' }),
          ],
        ]),
      );
      const serialized = JSON.stringify(audit);
      for (const handle of handles) expect(serialized).not.toContain(handle);
    });
  });

  it('leaves the record unfinished after a storage fault at the recovery commit that follows a custody deletion, and the next recovery marks it removed', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    await withOwner(installation, {}, (owner) =>
      executeInOwnWrite(
        owner,
        "CREATE TRIGGER fail_secret_effect_update BEFORE UPDATE ON stendar_connections_secret_effects BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      ),
    );
    await withOwner(installation, { trustedTime: uncertainRecoveryClock }, async (owner) => {
      const exit = await Effect.runPromiseExit(owner.secretEffects.recoverAtStartup());
      expect(failureOf(exit)).toBeInstanceOf(StorageTransactionError);
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'intended',
        version: 1,
      });
      expect(await listedHandles(owner)).toEqual([]);
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_update');
    });
    expect(await recoverWithNewOwner(installation)).toEqual({
      applied: 0,
      removed: 1,
      unrecovered: [],
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({ state: 'removed' });
    });
  }, 120_000);

  it('refuses a writer on a second connection during the custody deletion, so no live connection row or applied record names the deleted handle', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const { report, writerExit } = await recoverWhileSecondConnectionWrites(
      installation,
      (writer, context) => {
        insertConnectionRowIn(writer, context, { handle: intent.handle, state: 'active' });
        markSecretEffectApplied(context, {
          access: writer.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: intentRecordedAt,
        });
      },
    );
    await withOwner(installation, {}, async (owner) => {
      expect(await liveConnectionHandles(owner)).toEqual([]);
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 2,
        updatedAt: recoveryRecordedAt,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
    expect(report).toEqual({ applied: 0, removed: 1, unrecovered: [] });
    const refusal = failureOf(writerExit);
    expect(refusal).toBeInstanceOf(StorageTransactionError);
    expect(refusal).toMatchObject({ kind: 'busy' });
  });

  it('refuses a writer on a second connection that tries to mark the record removed during the custody deletion, and recovery deletes the handle and commits the removal itself', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const { report, writerExit } = await recoverWhileSecondConnectionWrites(
      installation,
      (writer, context) => {
        markSecretEffectRemoved(context, {
          access: writer.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: intentRecordedAt,
        });
      },
    );
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 2,
        updatedAt: recoveryRecordedAt,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
    expect(report).toEqual({ applied: 0, removed: 1, unrecovered: [] });
    const refusal = failureOf(writerExit);
    expect(refusal).toBeInstanceOf(StorageTransactionError);
    expect(refusal).toMatchObject({ kind: 'busy' });
  }, 120_000);

  it('marks an intended import applied and keeps its handle when a connection row lands while recovery lists custody', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const report = await recoverWhileListingWrites(installation, (owner, context) => {
      insertConnectionRowIn(owner, context, { handle: intent.handle, state: 'active' });
    });
    expect(report).toEqual({ applied: 1, removed: 0, unrecovered: [] });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'applied',
        version: 2,
        updatedAt: recoveryRecordedAt,
      });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
    });
  }, 120_000);

  it('counts a record that another writer marked removed while recovery lists custody as removed, deletes nothing, and appends no recovery audit record', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const report = await recoverWhileListingWrites(installation, (owner, context) => {
      markSecretEffectRemoved(context, {
        access: owner.access,
        secretEffectId: intent.secretEffectId,
        recordedAt: intentRecordedAt,
      });
    });
    expect(report).toEqual({ applied: 0, removed: 1, unrecovered: [] });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'removed',
        version: 2,
        updatedAt: intentRecordedAt,
      });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
      expect(
        (await owner.auditRecords()).filter(
          (record) => record.eventType === 'connections.secret-effect.recovered',
        ),
      ).toEqual([]);
    });
  }, 120_000);

  it('counts an import that another writer applied while recovery listed custody as applied and keeps its handle', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const report = await recoverWhileListingWrites(installation, (owner, context) => {
      insertConnectionRowIn(owner, context, { handle: intent.handle, state: 'active' });
      markSecretEffectApplied(context, {
        access: owner.access,
        secretEffectId: intent.secretEffectId,
        recordedAt: intentRecordedAt,
      });
    });
    expect(report).toEqual({ applied: 1, removed: 0, unrecovered: [] });
    await withOwner(installation, {}, async (owner) => {
      expect(await readEffect(owner, intent.secretEffectId)).toMatchObject({
        state: 'applied',
        version: 2,
      });
      expect(await listedHandles(owner)).toEqual([intent.handle]);
    });
  }, 120_000);
});

const unrecoveredSummaryEvent = 'connections.secret-effects.unrecovered';

const removableRecords = [
  { kind: 'import', state: 'abandoned' },
  { kind: 'delete', state: 'intended' },
] as const;

const recordRemovable = async (
  owner: Owner,
  record: (typeof removableRecords)[number],
  handle: CredentialHandle,
): Promise<SecretEffectId> => {
  if (record.kind === 'delete') return recordDeletionIntent(owner, handle);
  const secretEffectId = generateSecretEffectId();
  await write(owner, (context) => {
    recordSecretEffectIntent(context, {
      access: owner.access,
      secretEffectId,
      workspaceId,
      kind: 'import',
      credentialHandle: handle,
      requestId: null,
      connectionId: null,
      recordedAt: intentRecordedAt,
    });
    markSecretEffectAbandoned(context, {
      access: owner.access,
      secretEffectId,
      recordedAt: intentRecordedAt,
    });
  });
  return secretEffectId;
};

const recordUnreachableDeletion = async (
  owner: Owner,
  handle: CredentialHandle,
  state: 'applied' | 'abandoned',
): Promise<SecretEffectId> => {
  const secretEffectId = await recordDeletionIntent(owner, handle);
  await executeInOwnWrite(
    owner,
    `UPDATE stendar_connections_secret_effects SET state = '${state}' WHERE secret_effect_id = '${secretEffectId}'`,
  );
  return secretEffectId;
};

const recordManyDeletions = (owner: Owner): Promise<readonly SecretEffectId[]> =>
  write(owner, (context) =>
    Array.from({ length: 1_000 }, () => {
      const secretEffectId = generateSecretEffectId();
      recordSecretEffectIntent(context, {
        access: owner.access,
        secretEffectId,
        workspaceId,
        kind: 'delete',
        credentialHandle: generateCredentialHandle(),
        requestId: null,
        connectionId: null,
        recordedAt: intentRecordedAt,
      });
      return secretEffectId;
    }),
  );

const importedHandle = async (owner: Owner): Promise<CredentialHandle> => {
  const handle = generateCredentialHandle();
  await importGeneratedKey(owner, handle);
  return handle;
};

const SummaryEvidenceSchema = z.object({
  unrecovered: z.array(
    z.object({ secretEffectId: z.string(), connectionIds: z.array(z.string()).optional() }),
  ),
  part: z.number().optional(),
  parts: z.number().optional(),
});

const summariesOf = (records: readonly AuditRecord[]) =>
  records.filter((record) => record.eventType === unrecoveredSummaryEvent);

describe('connections secret-effect records that startup recovery leaves unrecovered', () => {
  it.each(removableRecords)(
    'keeps the key when a connection still uses it and reports the record with that connection, for kind $kind in state $state',
    async (removable) => {
      const installation = await createInstallation();
      await withOwner(installation, {}, async (owner) => {
        const handle = await importedHandle(owner);
        await insertConnectionRow(owner, { handle, state: 'active' });
        const secretEffectId = await recordRemovable(owner, removable, handle);
        const before = await secretEffectRows(owner);

        expect(await recoverWithNewOwner(installation)).toEqual({
          applied: 0,
          removed: 0,
          unrecovered: [
            {
              secretEffectId,
              ...removable,
              reason: 'handle_referenced',
              connectionIds: [activeConnectionId],
            },
          ],
        });
        expect(await secretEffectRows(owner)).toEqual(before);
        expect(await listedHandles(owner)).toEqual([handle]);
      });
    },
    120_000,
  );

  it.each(removableRecords)(
    'marks the record removed when a connection names its handle but custody no longer holds the key, for kind $kind in state $state',
    async (removable) => {
      const installation = await createInstallation();
      await withOwner(installation, {}, async (owner) => {
        const handle = generateCredentialHandle();
        await insertConnectionRow(owner, { handle, state: 'active' });
        const secretEffectId = await recordRemovable(owner, removable, handle);

        expect(await recoverWithNewOwner(installation)).toEqual({
          applied: 0,
          removed: 1,
          unrecovered: [],
        });
        expect(await readEffect(owner, secretEffectId)).toMatchObject({ state: 'removed' });
      });
    },
  );

  it('names every connection that still uses the key, and leaves out a disconnected one', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = await importedHandle(owner);
      await insertConnectionRow(owner, { handle, state: 'active' });
      await insertConnectionRow(owner, {
        handle,
        state: 'active',
        connectionId: secondConnectionId,
        portfolioUuid: secondPortfolioUuid,
      });
      await insertConnectionRow(owner, {
        handle,
        state: 'disconnected',
        connectionId: `con_${'e'.repeat(32)}`,
      });
      await recordDeletionIntent(owner, handle);

      expect(await recoverWithNewOwner(installation)).toMatchObject({
        unrecovered: [{ connectionIds: [activeConnectionId, secondConnectionId] }],
      });
    });
  }, 120_000);

  it('reports a connection whose stored ID is damaged as unreadable without repeating the stored value', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = await importedHandle(owner);
      await insertConnectionRow(owner, { handle, state: 'active' });
      await recordDeletionIntent(owner, handle);
      await executeInOwnWrite(owner, 'PRAGMA ignore_check_constraints = ON');
      await executeInOwnWrite(
        owner,
        'UPDATE stendar_connections_records SET connection_id = credential_handle',
      );

      const report = await recoverWithNewOwner(installation);
      expect(report).toMatchObject({
        applied: 0,
        removed: 0,
        unrecovered: [{ reason: 'handle_referenced', connectionIds: ['unreadable'] }],
      });
      expect(JSON.stringify([report, await owner.auditRecords()])).not.toContain(handle);
      expect(await listedHandles(owner)).toEqual([handle]);
    });
  }, 120_000);

  it.each(['applied', 'abandoned'] as const)(
    'leaves a deletion stored as %s unchanged and reports that no recovery step reaches it',
    async (state) => {
      const installation = await createInstallation();
      await withOwner(installation, {}, async (owner) => {
        const handle = await importedHandle(owner);
        const secretEffectId = await recordUnreachableDeletion(owner, handle, state);
        const before = await secretEffectRows(owner);

        expect(await recoverWithNewOwner(installation)).toEqual({
          applied: 0,
          removed: 0,
          unrecovered: [{ secretEffectId, kind: 'delete', state, reason: 'unreachable_state' }],
        });
        expect(await secretEffectRows(owner)).toEqual(before);
        expect(await listedHandles(owner)).toEqual([handle]);
      });
    },
    120_000,
  );

  it('accounts for every unfinished record, audits the unrecovered ones once per start, and holds no credential handle', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const referencedHandle = await importedHandle(owner);
      await insertConnectionRow(owner, { handle: referencedHandle, state: 'active' });
      const referenced = await recordRemovable(owner, removableRecords[0], referencedHandle);
      const failingHandle = await importedHandle(owner);
      const failing = await recordDeletionIntent(owner, failingHandle);
      const unreachableHandle = generateCredentialHandle();
      const unreachable = await recordUnreachableDeletion(owner, unreachableHandle, 'applied');
      const recoverableHandle = generateCredentialHandle();
      const recoverable = await recordDeletionIntent(owner, recoverableHandle);
      const unrecovered = [
        {
          secretEffectId: referenced,
          kind: 'import',
          state: 'abandoned',
          reason: 'handle_referenced',
          connectionIds: [activeConnectionId],
        },
        {
          secretEffectId: failing,
          kind: 'delete',
          state: 'intended',
          reason: 'custody_failed',
        },
        {
          secretEffectId: unreachable,
          kind: 'delete',
          state: 'applied',
          reason: 'unreachable_state',
        },
      ].sort((left, right) => left.secretEffectId.localeCompare(right.secretEffectId));
      const deletionFails = (): CustodyFaults => ({ failing: new Set(['deleteHandle']) });

      const first = await recoverWithNewOwner(installation, deletionFails());
      expect(first).toEqual({ applied: 0, removed: 1, unrecovered });
      expect(await readEffect(owner, recoverable)).toMatchObject({ state: 'removed' });
      const auditAfterFirst = await owner.auditRecords();
      expect(summariesOf(auditAfterFirst)).toEqual([
        matching.objectContaining({
          scope: defaultWorkspaceId,
          recordedAt: recoveryRecordedAt,
          evidence: matching.objectContaining({ unrecovered }),
        }),
      ]);
      const rowsAfterFirst = await secretEffectRows(owner);
      const handlesAfterFirst = await listedHandles(owner);

      const second = await recoverWithNewOwner(installation, deletionFails());
      expect(second).toEqual({ applied: 0, removed: 0, unrecovered });
      const auditAfterSecond = await owner.auditRecords();
      expect(auditAfterSecond.slice(0, auditAfterFirst.length)).toEqual(auditAfterFirst);
      expect(auditAfterSecond.slice(auditAfterFirst.length)).toEqual([
        matching.objectContaining({
          eventType: unrecoveredSummaryEvent,
          evidence: matching.objectContaining({ unrecovered }),
        }),
      ]);
      expect(await secretEffectRows(owner)).toEqual(rowsAfterFirst);
      expect(await listedHandles(owner)).toEqual(handlesAfterFirst);

      const reported = JSON.stringify([first, second, auditAfterSecond]);
      for (const handle of [
        referencedHandle,
        failingHandle,
        unreachableHandle,
        recoverableHandle,
      ]) {
        expect(reported).not.toContain(handle);
      }
    });
  }, 120_000);

  it('removes the key and stops reporting the record once the connection that used it is disconnected', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = await importedHandle(owner);
      await insertConnectionRow(owner, { handle, state: 'active' });
      const secretEffectId = await recordDeletionIntent(owner, handle);
      expect(await recoverWithNewOwner(installation)).toMatchObject({
        unrecovered: [{ secretEffectId }],
      });
      await executeInOwnWrite(
        owner,
        "UPDATE stendar_connections_records SET state = 'disconnected'",
      );

      expect(await recoverWithNewOwner(installation)).toEqual({
        applied: 0,
        removed: 1,
        unrecovered: [],
      });
      expect(await listedHandles(owner)).toEqual([]);
      expect(summariesOf(await owner.auditRecords())).toHaveLength(1);
    });
  }, 120_000);

  it.each([
    ['removed', markSecretEffectRemoved, { applied: 0, removed: 1 }],
    ['applied', markSecretEffectApplied, { applied: 1, removed: 0 }],
  ] as const)(
    'counts a record that another writer marked %s while custody failed as finished and writes no summary',
    async (_state, finish, counts) => {
      const installation = await createInstallation();
      const intent = await withOwner(installation, {}, intendAndImport);
      const report = await recoverWhileListingWrites(
        installation,
        (owner, context) => {
          finish(context, {
            access: owner.access,
            secretEffectId: intent.secretEffectId,
            recordedAt: intentRecordedAt,
          });
        },
        ['listHandles'],
      );

      expect(report).toEqual({ ...counts, unrecovered: [] });
      await withOwner(installation, {}, async (owner) => {
        expect(summariesOf(await owner.auditRecords())).toEqual([]);
      });
    },
  );

  it('reports and audits the state another writer left when custody failed', async () => {
    const installation = await createInstallation();
    const intent = await withOwner(installation, {}, intendAndImport);
    const report = await recoverWhileListingWrites(
      installation,
      (owner, context) => {
        markSecretEffectAbandoned(context, {
          access: owner.access,
          secretEffectId: intent.secretEffectId,
          recordedAt: intentRecordedAt,
        });
      },
      ['listHandles'],
    );

    const unrecovered = [
      {
        secretEffectId: intent.secretEffectId,
        kind: 'import',
        state: 'abandoned',
        reason: 'custody_failed',
      },
    ];
    expect(report).toEqual({ applied: 0, removed: 0, unrecovered });
    await withOwner(installation, {}, async (owner) => {
      expect(summariesOf(await owner.auditRecords())).toEqual([
        matching.objectContaining({ evidence: matching.objectContaining({ unrecovered }) }),
      ]);
    });
  });

  it('promises no retry for a deletion that no recovery step reaches when custody fails', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await recordUnreachableDeletion(owner, generateCredentialHandle(), 'applied');
      expect(
        await recoverWithNewOwner(installation, { failing: new Set(['listHandles']) }),
      ).toMatchObject({ unrecovered: [{ reason: 'unreachable_state' }] });
    });
  });

  it('keeps every recovered record when the summary cannot be stored, and returns the storage failure', async () => {
    const installation = await createInstallation();
    await withOwner(installation, { trustedTime: uncertainRecoveryClock }, async (owner) => {
      const recoverable = await recordDeletionIntent(owner, generateCredentialHandle());
      const unreachable = await recordUnreachableDeletion(
        owner,
        generateCredentialHandle(),
        'applied',
      );
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_summary BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = '${unrecoveredSummaryEvent}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );

      const exit = await Effect.runPromiseExit(owner.secretEffects.recoverAtStartup());
      expect(failureOf(exit)).toBeInstanceOf(StorageTransactionError);
      expect(await readEffect(owner, recoverable)).toMatchObject({ state: 'removed' });
      expect(await readEffect(owner, unreachable)).toMatchObject({ state: 'applied', version: 1 });
      expect(summariesOf(await owner.auditRecords())).toEqual([]);
    });
  });

  it('stores no part of a long summary when its second part cannot be stored, and returns the storage failure', async () => {
    const installation = await createInstallation();
    const faults: CustodyFaults = { failing: new Set(['listHandles']) };
    await withOwner(installation, { faults }, async (owner) => {
      await recordManyDeletions(owner);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_second_part BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = '${unrecoveredSummaryEvent}' AND json_extract(NEW.evidence_json, '$.part') = 2 BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );

      const exit = await Effect.runPromiseExit(owner.secretEffects.recoverAtStartup());
      expect(failureOf(exit)).toBeInstanceOf(StorageTransactionError);
      expect(summariesOf(await owner.auditRecords())).toEqual([]);

      await executeInOwnWrite(owner, 'DROP TRIGGER fail_second_part');
      await Effect.runPromise(owner.secretEffects.recoverAtStartup());
      expect(summariesOf(await owner.auditRecords()).length).toBeGreaterThan(1);
    });
  }, 120_000);

  it('completes and audits every unrecovered record once when one audit record cannot hold them all', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const recorded = await recordManyDeletions(owner);

      const report = await recoverWithNewOwner(installation, {
        failing: new Set(['listHandles']),
      });
      expect(report).toMatchObject({ applied: 0, removed: 0 });
      expect(report).toHaveProperty('unrecovered.length', recorded.length);
      const summaries = summariesOf(await owner.auditRecords()).map((record) =>
        SummaryEvidenceSchema.parse(record.evidence),
      );
      expect(
        summaries.flatMap(({ unrecovered }) => unrecovered.map((entry) => entry.secretEffectId)),
      ).toEqual(recorded.toSorted());
      expect(summaries.length).toBeGreaterThan(1);
      expect(summaries.map(({ part, parts }) => [part, parts])).toEqual(
        summaries.map((_, index) => [index + 1, summaries.length]),
      );
    });
  }, 120_000);

  it('completes and audits every connection when more use one key than one audit record can hold', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const handle = await importedHandle(owner);
      const secretEffectId = await recordDeletionIntent(owner, handle);
      const connectionIds = Array.from(
        { length: 2_000 },
        (_, index) => `con_${index.toString(16).padStart(32, '0')}`,
      );
      await write(owner, (context) => {
        for (const connectionId of connectionIds) {
          insertConnectionRowIn(owner, context, {
            handle,
            state: 'active',
            connectionId,
            portfolioUuid: connectionId,
          });
        }
      });

      expect(await recoverWithNewOwner(installation)).toMatchObject({
        unrecovered: [{ secretEffectId, connectionIds }],
      });
      expect(
        summariesOf(await owner.auditRecords())
          .flatMap((record) => SummaryEvidenceSchema.parse(record.evidence).unrecovered)
          .flatMap((entry) => (entry.secretEffectId === secretEffectId ? entry.connectionIds : [])),
      ).toEqual(connectionIds);
    });
  }, 120_000);
});
