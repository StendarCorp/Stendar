import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonLogs } from './daemon-logs.js';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { ConnectorDefinitionSchema } from '@stendar/control/connectors';
import { ConnectorRevisionDigestConflict } from '@stendar/control/connectors/assembly';
import {
  type ProtectedSecretHandleCustody,
  type ProviderHttpTransport,
  ResourceUnavailable,
  Secret,
  type TransactionContext,
} from '@stendar/control/resources';
import { EnrollmentRequestIdSchema, type ConnectionsTrustedNow } from '@stendar/connections';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createConnection,
  generateConnectionId,
  generateCredentialHandle,
  generateSecretEffectId,
  markSecretEffectAbandoned,
  readSecretEffect,
  recordSecretEffectIntent,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import {
  encryptedFileProtectedSecretCustody,
  installationCustodyScope,
} from '../../src/adapters/configured-protected-secret-custody.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { resolveDaemonLayout } from '../../src/composition/daemon.js';
import {
  BUILT_IN_CONNECTOR_DEFINITIONS,
  VerificationTransportNotAllowed,
  connectionLineageRails,
  connectionsAuditAppend,
  providerHostRules,
} from '../../src/connections/assembly.js';
import { recoverConnectionSecretEffects } from '../../src/connections/startup.js';
import { createPostM3Lineage } from '../fixtures/redesign/m2-lineage.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
  type InProcessDaemon,
  custodyPassphrase,
} from './composition-harness.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';
import { matching } from '../../../../tests/matchers.js';

const scratchDirectories: string[] = [];

afterEach(async () => {
  await cleanupCompositionHarness();
  for (const directory of scratchDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const M4_TABLES_IN_APPEND_ORDER = [
  'stendar_connectors_revisions',
  'stendar_connections_enrollment_requests',
  'stendar_connections_enrollment_claims',
  'stendar_connections_idempotency_bindings',
  'stendar_connections_records',
  'stendar_connections_secret_effects',
  'stendar_connections_observation_status',
  'stendar_books_balance_observations',
];

const POST_M3_MIGRATION_COUNT = 84;

const POST_M4_MIGRATION_COUNT = POST_M3_MIGRATION_COUNT + M4_TABLES_IN_APPEND_ORDER.length;

const M4_MIGRATION_UNIT_IDS = Array.from(
  { length: M4_TABLES_IN_APPEND_ORDER.length },
  (_, index) => `production-composition-${String(POST_M3_MIGRATION_COUNT + 1 + index)}`,
);

const COINBASE_CONNECTOR_ID = 'coinbase-advanced-trade';
const REVISION_RECORDED_EVENT = 'connectors.revision.recorded';
const SECRET_EFFECT_RECOVERED_EVENT = 'connections.secret-effect.recovered';
const SECRET_EFFECTS_UNRECOVERED_EVENT = 'connections.secret-effects.unrecovered';
const DEFAULT_WORKSPACE = 'default';
const PROVIDER_CREDENTIAL_PURPOSE = 'provider-credential';
const kernelAttribution = { actorId: null, subjectCredentialIds: [] };
const pendingRequestId = EnrollmentRequestIdSchema.parse(`cer_${'a'.repeat(32)}`);

const productDatabasePath = (layout: CompositionLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const readRows = (layout: CompositionLayout, sql: string): readonly unknown[] => {
  const database = new Database(productDatabasePath(layout), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const writeRows = (layout: CompositionLayout, sql: string): void => {
  const database = new Database(productDatabasePath(layout), { fileMustExist: true });
  try {
    database.prepare(sql).run();
  } finally {
    database.close();
  }
};

const textColumn = (row: unknown, column: string): string => {
  const value = recordOf(row)?.[column];
  if (typeof value !== 'string') throw new TypeError(`expected ${column} in ${String(row)}`);
  return value;
};

const tablesInCreationOrder = (layout: CompositionLayout): readonly string[] =>
  readRows(
    layout,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
  ).map((row) => textColumn(row, 'name'));

const m4TableWindow = (layout: CompositionLayout): readonly string[] => {
  const tables = tablesInCreationOrder(layout);
  const start = tables.indexOf(M4_TABLES_IN_APPEND_ORDER[0] ?? '');
  return tables.slice(start, start + M4_TABLES_IN_APPEND_ORDER.length);
};

const migrationHistory = (layout: CompositionLayout) =>
  readRows(
    layout,
    'SELECT unit_id, definition_checksum, cumulative_head FROM stendar_lifecycle_migration_history ORDER BY ordinal',
  ).map((row) => ({
    unitId: textColumn(row, 'unit_id'),
    definitionChecksum: textColumn(row, 'definition_checksum'),
    cumulativeHead: textColumn(row, 'cumulative_head'),
  }));

const connectorRevisions = (layout: CompositionLayout): readonly unknown[] =>
  readRows(
    layout,
    'SELECT connector_id AS connectorId, revision, definition_digest AS definitionDigest FROM stendar_connectors_revisions ORDER BY connector_id, revision',
  );

const auditRecordsOfType = (layout: CompositionLayout, eventType: string) =>
  readRows(
    layout,
    `SELECT scope, evidence_json FROM stendar_audit_records WHERE event_type = '${eventType}' ORDER BY ordinal`,
  ).map((row) => ({
    scope: textColumn(row, 'scope'),
    evidence: JSON.parse(textColumn(row, 'evidence_json')) as unknown,
  }));

const digestDirectory = (directory: string): readonly { path: string; sha256: string }[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const relativePath = path.relative(directory, path.join(entry.parentPath, entry.name));
      return {
        path: relativePath,
        sha256: createHash('sha256')
          .update(readFileSync(path.join(directory, relativePath)))
          .digest('hex'),
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

const startupFailure = (pending: Promise<InProcessDaemon>): Promise<unknown> =>
  pending.then(
    () => {
      throw new Error('expected the daemon start to fail');
    },
    (failure: unknown) => (failure instanceof Error ? failure.cause : failure),
  );

const runOnce = async (layout: CompositionLayout): Promise<void> => {
  const daemon = await startInProcessDaemon({ layout });
  await daemon.stop();
};

const uncalledTransport: ProviderHttpTransport = {
  send: () => Effect.die(new Error('a verification transport is never called at startup')),
};

const accessFor = (resource: SqliteProductDatabaseResource): ConnectionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withProductDatabase = <A>(
  databasePath: string,
  operation: (
    resource: SqliteProductDatabaseResource,
    access: ConnectionsPersistenceAccess,
  ) => Effect.Effect<A, unknown>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy product database');
        return yield* operation(resource, accessFor(resource));
      }),
    ),
  );

const daemonCustody = async (layout: CompositionLayout): Promise<ProtectedSecretHandleCustody> => {
  const resolved = resolveDaemonLayout({ platform: process.platform, env: layout.env });
  if (resolved.kind !== 'located') throw new Error('expected the daemon to locate the test layout');
  return encryptedFileProtectedSecretCustody({
    filePath: layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '',
    passphrase: Secret.fromText(custodyPassphrase),
    installationScope: installationCustodyScope(resolved.stateDirectory),
  }).custody;
};

const freshPrivateKeyPem = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

const writeUnfinishedImport = (
  databasePath: string,
  credentialHandle: ReturnType<typeof generateCredentialHandle>,
) => {
  const secretEffectId = generateSecretEffectId();
  return withProductDatabase(databasePath, (resource, access) =>
    resource.write((context) =>
      Effect.sync(() => {
        recordSecretEffectIntent(context, {
          access,
          secretEffectId,
          workspaceId: DEFAULT_WORKSPACE,
          kind: 'import',
          credentialHandle,
          requestId: pendingRequestId,
          connectionId: null,
          recordedAt: '2026-10-30T09:00:00.000Z',
        });
        return secretEffectId;
      }),
    ),
  );
};

describe('connection lifecycle composition', () => {
  it('every daemon appends the M4 tables after the released M2 and M3 migrations in the fixed order: connector revisions, connections tables in table order, then books balances', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);

    const history = migrationHistory(layout);
    expect(
      history.slice(POST_M3_MIGRATION_COUNT, POST_M4_MIGRATION_COUNT).map((unit) => unit.unitId),
    ).toEqual(M4_MIGRATION_UNIT_IDS);
    expect(m4TableWindow(layout)).toEqual(M4_TABLES_IN_APPEND_ORDER);
  }, 180_000);

  it('an installation created by the post-M3 daemon applies the M4 migrations after the M3 ones on its next start and records coinbase-advanced-trade revision 1 once across two starts', async () => {
    const layout = temporaryLayout();
    const resolved = resolveDaemonLayout({ platform: process.platform, env: layout.env });
    if (resolved.kind !== 'located')
      throw new Error('expected the daemon to locate the test layout');
    await createPostM3Lineage({
      stateDirectory: resolved.stateDirectory,
      productDatabasePath: resolved.productDatabasePath,
    });
    const postM3History = migrationHistory(layout);
    expect(postM3History.at(-1)?.unitId).toBe(
      `production-composition-${String(POST_M3_MIGRATION_COUNT)}`,
    );
    expect(
      tablesInCreationOrder(layout).filter((table) => M4_TABLES_IN_APPEND_ORDER.includes(table)),
    ).toEqual([]);

    await runOnce(layout);
    const history = migrationHistory(layout);
    expect(history.slice(0, POST_M3_MIGRATION_COUNT)).toStrictEqual(postM3History);
    expect(
      history.slice(POST_M3_MIGRATION_COUNT, POST_M4_MIGRATION_COUNT).map((unit) => unit.unitId),
    ).toEqual(M4_MIGRATION_UNIT_IDS);
    expect(m4TableWindow(layout)).toEqual(M4_TABLES_IN_APPEND_ORDER);
    const recorded = connectorRevisions(layout);
    expect(recorded).toEqual([
      matching.objectContaining({ connectorId: COINBASE_CONNECTOR_ID, revision: 1 }),
    ]);
    expect(auditRecordsOfType(layout, REVISION_RECORDED_EVENT)).toHaveLength(1);

    await runOnce(layout);
    expect(migrationHistory(layout)).toStrictEqual(history);
    expect(connectorRevisions(layout)).toEqual(recorded);
    expect(auditRecordsOfType(layout, REVISION_RECORDED_EVENT)).toHaveLength(1);
  }, 240_000);

  it('a first start records coinbase-advanced-trade revision 1 with one default-workspace audit record and a second start records nothing new', async () => {
    const layout = temporaryLayout();

    await runOnce(layout);
    const recorded = connectorRevisions(layout);
    const definitionDigest = textColumn(recorded[0], 'definitionDigest');
    const expectedRevision = { connectorId: COINBASE_CONNECTOR_ID, revision: 1, definitionDigest };
    const expectedAudit = [
      {
        scope: DEFAULT_WORKSPACE,
        evidence: { ...expectedRevision, stendarAttribution: kernelAttribution },
      },
    ];
    expect(recorded).toEqual([expectedRevision]);
    expect(auditRecordsOfType(layout, REVISION_RECORDED_EVENT)).toEqual(expectedAudit);

    await runOnce(layout);
    expect(connectorRevisions(layout)).toEqual([expectedRevision]);
    expect(auditRecordsOfType(layout, REVISION_RECORDED_EVENT)).toEqual(expectedAudit);
  }, 180_000);

  it('a stored revision 1 with a different digest stops startup with ConnectorRevisionDigestConflict and records no revision or revision audit', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);
    const builtInDigest = textColumn(connectorRevisions(layout)[0], 'definitionDigest');
    const storedDigest = 'f'.repeat(64);
    writeRows(
      layout,
      `UPDATE stendar_connectors_revisions SET definition_digest = '${storedDigest}' WHERE connector_id = '${COINBASE_CONNECTOR_ID}' AND revision = 1`,
    );
    const revisionsBefore = connectorRevisions(layout);
    const auditBefore = auditRecordsOfType(layout, REVISION_RECORDED_EVENT);

    const failure = await startupFailure(startInProcessDaemon({ layout }));

    expect(failure).toBeInstanceOf(ConnectorRevisionDigestConflict);
    expect(failure).toMatchObject({
      connectorId: COINBASE_CONNECTOR_ID,
      revision: 1,
      storedDigest,
      definitionDigest: builtInDigest,
    });
    expect(connectorRevisions(layout)).toEqual(revisionsBefore);
    expect(auditRecordsOfType(layout, REVISION_RECORDED_EVENT)).toEqual(auditBefore);
  }, 180_000);

  it('startup removes the custody handle of an unfinished import and marks its record removed before the listener reports ready', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);
    const credentialHandle = generateCredentialHandle();
    const custody = await daemonCustody(layout);
    await Effect.runPromise(
      custody.importSigningKey({
        purpose: PROVIDER_CREDENTIAL_PURPOSE,
        handle: credentialHandle,
        privateKeyPem: freshPrivateKeyPem(),
      }),
    );
    expect(
      await Effect.runPromise(custody.listHandles({ purpose: PROVIDER_CREDENTIAL_PURPOSE })),
    ).toContain(credentialHandle);
    const secretEffectId = await writeUnfinishedImport(
      productDatabasePath(layout),
      credentialHandle,
    );

    const daemon = await startInProcessDaemon({ layout });
    const atReady = readRows(
      layout,
      `SELECT state FROM stendar_connections_secret_effects WHERE secret_effect_id = '${secretEffectId}'`,
    );
    await daemon.stop();

    expect(atReady).toEqual([{ state: 'removed' }]);
    expect(
      await Effect.runPromise(
        (await daemonCustody(layout)).listHandles({ purpose: PROVIDER_CREDENTIAL_PURPOSE }),
      ),
    ).not.toContain(credentialHandle);
    expect(auditRecordsOfType(layout, SECRET_EFFECT_RECOVERED_EVENT)).toEqual([
      {
        scope: DEFAULT_WORKSPACE,
        evidence: {
          secretEffectId,
          kind: 'import',
          state: 'removed',
          step: 'delete_then_mark_removed',
          stendarAttribution: kernelAttribution,
        },
      },
    ]);
  }, 180_000);

  it('startup keeps a key that a connection still uses, warns that the connection is unaffected without naming the key handle, and then admits requests', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);
    const credentialHandle = generateCredentialHandle();
    const connectionId = generateConnectionId();
    const custody = await daemonCustody(layout);
    await Effect.runPromise(
      custody.importSigningKey({
        purpose: PROVIDER_CREDENTIAL_PURPOSE,
        handle: credentialHandle,
        privateKeyPem: freshPrivateKeyPem(),
      }),
    );
    const secretEffectId = await writeUnfinishedImport(
      productDatabasePath(layout),
      credentialHandle,
    );
    await withProductDatabase(productDatabasePath(layout), (resource, access) =>
      resource.write((context) =>
        Effect.sync(() => {
          const recordedAt = '2026-10-30T09:00:00.000Z';
          const portfolioUuid = '8f1b0c2e-3d4a-4b5c-9d6e-7f8a9b0c1d2e';
          markSecretEffectAbandoned(context, { access, secretEffectId, recordedAt });
          createConnection(context, {
            access,
            connection: {
              connectionId,
              workspaceId: DEFAULT_WORKSPACE,
              connectorId: COINBASE_CONNECTOR_ID,
              connectorRevision: 1,
              rail: 'live_rail',
              label: null,
              accountBinding: {
                providerAccountRef: portfolioUuid,
                accountKind: 'DEFAULT',
                booksAccountId: `coinbase:live:${portfolioUuid}`,
              },
              settlementAsset: 'USD',
              credential: {
                handle: credentialHandle,
                keyName: 'organizations/org-1/apiKeys/key-1',
                fingerprint: 'e'.repeat(64),
                algorithm: 'ecdsa-p256',
              },
              permissions: {
                canView: true,
                canTrade: true,
                canTransfer: false,
                observedAt: recordedAt,
              },
              warnings: [],
              transferOverride: false,
            },
            recordedAt,
          });
        }),
      ),
    );
    writeRows(
      layout,
      `UPDATE stendar_connections_records SET state = 'blocked', blocked_reason = 'credential_rejected' WHERE connection_id = '${connectionId}'`,
    );

    const daemon = await startInProcessDaemon({ layout });
    const human = await authenticateHuman(daemon);
    const logLines = daemon.logLines();
    await daemon.stop();

    expect(human.session.sessionId).not.toBe('');
    const warnings = logLines.filter((line) => line.includes(secretEffectId));
    expect(warnings).toHaveLength(1);
    expect(recordOf(JSON.parse(warnings[0] ?? ''))).toMatchObject({
      level: 'warn',
      msg: `connection secret effect recovery left 1 record unrecovered: ${secretEffectId} (import, abandoned, handle_referenced) was left unchanged, no key was deleted, and the connections that use the key are unaffected: ${connectionId}`,
    });
    expect(
      auditRecordsOfType(layout, SECRET_EFFECTS_UNRECOVERED_EVENT).map((record) => record.scope),
    ).toEqual([DEFAULT_WORKSPACE]);
    expect(auditRecordsOfType(layout, SECRET_EFFECT_RECOVERED_EVENT)).toEqual([]);
    expect(
      await Effect.runPromise(
        (await daemonCustody(layout)).listHandles({ purpose: PROVIDER_CREDENTIAL_PURPOSE }),
      ),
    ).toContain(credentialHandle);
    expect(logLines.join('\n')).not.toContain(credentialHandle);
  }, 180_000);

  it('a verification transport map in an ordinary lineage fails startup with VerificationTransportNotAllowed and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);
    const before = digestDirectory(layout.root);

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        verificationTransports: new Map([[COINBASE_CONNECTOR_ID, uncalledTransport]]),
      }),
    );

    expect(failure).toBeInstanceOf(VerificationTransportNotAllowed);
    expect(failure).toMatchObject({ lineagePosture: 'ordinary' });
    expect(digestDirectory(layout.root)).toEqual(before);
  }, 180_000);

  it('a verification transport map in a verification_fixture lineage is accepted at startup', async () => {
    const layout = temporaryLayout();
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });

    const daemon = await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [recorded.assembly],
      verificationTransports: new Map([[COINBASE_CONNECTOR_ID, uncalledTransport]]),
    });
    await daemon.stop();

    expect(connectorRevisions(layout)).toHaveLength(1);
  }, 180_000);
});

describe('connection lifecycle assembly', () => {
  it('providerHostRules for the built-in definitions returns exactly the two live Coinbase hosts with their credential settings', () => {
    expect(providerHostRules(BUILT_IN_CONNECTOR_DEFINITIONS)).toEqual([
      {
        connectorId: COINBASE_CONNECTOR_ID,
        rail: 'live_rail',
        host: 'api.coinbase.com',
        pathPrefix: '/api/v3/brokerage',
        role: 'brokerage',
        credentials: 'allowed',
        bearerHeaders: [],
      },
      {
        connectorId: COINBASE_CONNECTOR_ID,
        rail: 'live_rail',
        host: 'api.exchange.coinbase.com',
        pathPrefix: '',
        role: 'public_market_data',
        credentials: 'forbidden',
        bearerHeaders: [],
      },
    ]);
  });

  it('providerHostRules copies a live rail host response bound and bearer header slots and returns no rule for a fixture rail', () => {
    const definition = ConnectorDefinitionSchema.parse({
      connectorId: 'example-swaps',
      revision: 2,
      displayName: 'Example swaps',
      rails: [
        {
          rail: 'live_rail',
          hosts: [
            {
              host: 'api.example.test',
              pathPrefix: '/swap/v1',
              role: 'brokerage',
              credentials: 'allowed',
              maximumResponseBytes: 4_194_304,
            },
          ],
          credentialSlots: [
            {
              slot: 'api_key',
              kind: 'opaque_bearer',
              insertion: { kind: 'header', name: 'x-api-key' },
            },
            { slot: 'wallet_key', kind: 'ed25519_wallet_key' },
          ],
        },
        {
          rail: 'verification_fixture',
          hosts: [
            {
              host: 'example.verification.invalid',
              pathPrefix: '',
              role: 'verification_fixture',
              credentials: 'allowed',
            },
          ],
          credentialSlots: [
            {
              slot: 'api_key',
              kind: 'opaque_bearer',
              insertion: { kind: 'header', name: 'x-api-key' },
            },
          ],
        },
      ],
      enrollmentVerification: { procedureId: 'example_probe' },
      observationCapabilities: [],
      liveCapabilityEvidence: [],
    });

    expect(providerHostRules([definition])).toEqual([
      {
        connectorId: 'example-swaps',
        rail: 'live_rail',
        host: 'api.example.test',
        pathPrefix: '/swap/v1',
        role: 'brokerage',
        credentials: 'allowed',
        maximumResponseBytes: 4_194_304,
        bearerHeaders: [{ slot: 'api_key', name: 'x-api-key' }],
      },
    ]);
  });

  it('connectionLineageRails admits only the live rail in an ordinary lineage and only the fixture rail in a verification lineage', () => {
    expect(connectionLineageRails('ordinary')).toEqual(['live_rail']);
    expect(connectionLineageRails('verification_fixture')).toEqual(['verification_fixture']);
  });

  it('startup secret-effect recovery that cannot reach custody logs one warning naming each record and its retry, keeps the records unfinished, and completes', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-connection-recovery-'));
    scratchDirectories.push(directory);
    const databasePath = path.join(directory, 'product.sqlite');
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
    await withProductDatabase(databasePath, (resource, access) =>
      resource.write((context) =>
        Effect.sync(() => {
          for (const definition of [
            ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
            ...AUDIT_PERSISTENCE_DEFINITIONS,
          ]) {
            access.execute(context, definition.createStatement);
          }
        }),
      ),
    );
    const secretEffectIds = [
      await writeUnfinishedImport(databasePath, generateCredentialHandle()),
      await writeUnfinishedImport(databasePath, generateCredentialHandle()),
    ];
    const unreachable = (): Effect.Effect<never, ResourceUnavailable> =>
      Effect.fail(
        new ResourceUnavailable({
          resource: 'protected-secret-custody',
          cause: new Error('injected custody fault'),
        }),
      );
    const unreachableCustody: ProtectedSecretHandleCustody = {
      importBearer: unreachable,
      importSigningKey: unreachable,
      signWithHandle: unreachable,
      deleteHandle: unreachable,
      listHandles: unreachable,
    };
    const recoveredAt: ConnectionsTrustedNow = {
      kind: 'trusted',
      nowMilliseconds: Date.parse('2026-10-30T10:00:00.000Z'),
      recordedAt: '2026-10-30T10:00:00.000Z',
    };
    const logs = daemonLogs();

    const report = await withProductDatabase(databasePath, (resource, access) =>
      recoverConnectionSecretEffects({
        resource,
        access,
        trustedTime: (_context: TransactionContext) => Effect.succeed(recoveredAt),
        appendAudit: connectionsAuditAppend(makeAuditPersistence({ resource, access })),
        custody: unreachableCustody,
      }).pipe(Effect.provide(logs.layer)),
    );
    const states = await withProductDatabase(databasePath, (resource, access) =>
      resource.read((context) =>
        Effect.sync(() =>
          secretEffectIds.map(
            (secretEffectId) => readSecretEffect(context, { access, secretEffectId })?.state,
          ),
        ),
      ),
    );

    expect(report).toEqual({
      applied: 0,
      removed: 0,
      unrecovered: matching.arrayContaining(
        secretEffectIds.map((secretEffectId) => ({
          secretEffectId,
          kind: 'import',
          state: 'intended',
          reason: 'custody_failed',
        })),
      ),
    });
    const warnings = logs.entries.filter((entry) => entry.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('left 2 records unrecovered');
    for (const secretEffectId of secretEffectIds) {
      expect(warnings[0]?.message).toContain(
        `${secretEffectId} (import, intended, custody_failed) is retried at the next start`,
      );
    }
    expect(states).toEqual(['intended', 'intended']);
  });
});
