import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit, Logger, References } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionClaim, ActionCoverage, PlanDraft, StoredPlan } from '@stendar/control/actions';
import { createActionRecord, type ActionRow } from '@stendar/control/actions/assembly';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  CapabilityControlsDocumentSchema,
  type CapabilityControlsDocument,
  type LiveControlFacts,
} from '@stendar/control/authority/capability-controls';
import { CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/capability-controls/assembly';
import { VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/valuation-settings/assembly';
import type { ObservationBatch } from '@stendar/control/books';
import { DecimalSchema, EffectFactsSchema, parseDecimal } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import {
  type ProtectedSecretHandleCustody,
  ResourceUnavailable,
  runtimeInstanceId,
  Secret,
  StorageTransactionError,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  blockConnection,
  createConnection,
  generateConnectionId,
  generateCredentialHandle,
  generateSecretEffectId,
  initializeObservationStatus,
  makeDisconnection,
  makeObservationRuns,
  makeSecretEffects,
  recordSecretEffectIntent,
  type DisconnectInput,
  type DisconnectResult,
  type DisconnectionObligations,
  type ObservationRuns,
  type RefreshResult,
  type SecretEffects,
} from '@stendar/connections/assembly';
import type {
  ConnectionId,
  ConnectionObservationReader,
  ConnectionsPrincipal,
  ConnectionsTrustedNow,
  CredentialHandle,
  ObservationRead,
} from '@stendar/connections';
import { encryptedFileProtectedSecretCustody } from '../../src/adapters/configured-protected-secret-custody.js';
import { makeDisconnectionObligations } from '../../src/connections/programs.js';
import {
  financialStart,
  seedAgentInWorkspace,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';

const waitForCustody = { timeout: 10_000 };

type Row = Readonly<Record<string, unknown>>;
type ReaderScript = (
  input: Parameters<ConnectionObservationReader['read']>[0],
) => ReturnType<ConnectionObservationReader['read']>;

interface LogEntry {
  readonly level: string;
  readonly message: string;
  readonly annotations: Readonly<Record<string, unknown>>;
}

interface Disconnecting {
  readonly harness: FinancialHarness;
  readonly connectionId: ConnectionId;
  readonly handle: CredentialHandle;
  readonly disconnect: (input?: Partial<DisconnectInput>) => Promise<DisconnectResult>;
  readonly disconnectExit: (
    input?: Partial<DisconnectInput>,
  ) => Promise<Exit.Exit<DisconnectResult, StorageTransactionError>>;
  readonly runs: ObservationRuns;
  readonly secretEffects: SecretEffects;
  readonly retryRemovals: () => Promise<void>;
  readonly retryRemovalsExit: () => Promise<
    Exit.Exit<void, ResourceUnavailable | StorageTransactionError>
  >;
  readonly custodyFaults: {
    deleteUnavailable: boolean;
    deleteHalt: Effect.Effect<never> | null;
    deleteGate: Promise<void> | null;
    deleteCalls: number;
  };
  readonly logs: LogEntry[];
  readonly signedHandles: string[];
  readonly readerCalls: string[];
  readonly setReader: (script: ReaderScript) => void;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly listedHandles: () => Promise<ReadonlyArray<string>>;
  readonly afterFirstOpenActionsRead: (step: () => Promise<void>) => void;
  readonly afterNarrowing: (step: () => Promise<void>) => void;
}

const directories: string[] = [];

const noObligations: DisconnectionObligations = {
  listOpenActions: () => [],
  disableControls: () => Effect.void,
};
const passphrase = 'connections-disconnection-passphrase';
const workspace = 'workspace-disconnecting';
const connectorId = 'coinbase-advanced-trade';
const purpose = 'provider-credential';
const portfolioUuid = '4f9d2c1e-8b7a-4c3d-9e2f-1a0b3c4d5e6f';
const booksAccountId = `coinbase:fixture:${portfolioUuid}`;
const posture = 'verification_fixture';
const keyName = 'organizations/org-9/apiKeys/key-9';
const disconnectContractDigest = 'd'.repeat(64);
const refreshContractDigest = 'e'.repeat(64);
const startRecordedAt = new Date(financialStart).toISOString();
const disconnectedMilliseconds = financialStart + 60_000;
const disconnectedAt = new Date(disconnectedMilliseconds).toISOString();
const disconnectedEvent = 'connections.connection.disconnected';
const secretEffectRemovedEvent = 'connections.secret-effect.removed';
const publishedEvent = 'books.connection-observation.published';
const signedProbe = new TextEncoder().encode('disconnection signer probe');

const human: ConnectionsPrincipal = {
  kind: 'human',
  humanId: 'human-1',
  sessionId: 'session-1',
  workspaceId: workspace,
};

const agent: ConnectionsPrincipal = {
  kind: 'agent',
  principalId: 'agent-1',
  workspaceId: workspace,
};

const trustedAt = (milliseconds: number): ConnectionsTrustedNow => ({
  kind: 'trusted',
  nowMilliseconds: milliseconds,
  recordedAt: new Date(milliseconds).toISOString(),
});

afterEach(() => {
  removeFinancialDatabases();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const balanceBatch = (connectionId: string, observedAt: string): ObservationBatch => ({
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  balances: [
    ['BTC', '0.5', '0.25'],
    ['USDC', '100', '0'],
  ].map(([asset, available, held]) => ({
    accountId: booksAccountId,
    asset: String(asset),
    available: parseDecimal(available),
    held: parseDecimal(held),
    executionPosture: posture,
    provenance: { bindingId: connectionId, sourceSequence: null, observedAt },
  })),
  completeBalanceSnapshots: [
    {
      accountId: booksAccountId,
      executionPosture: posture,
      provenance: { bindingId: connectionId, sourceSequence: null, observedAt },
    },
  ],
});

const snapshotRead = (input: Parameters<ReaderScript>[0]): ObservationRead => ({
  kind: 'snapshot',
  providerAccountRef: portfolioUuid,
  permissions: { canView: true, canTrade: true, canTransfer: false },
  batch: balanceBatch(input.connection.connectionId, input.observedAt),
});

const signedSnapshot: ReaderScript = (input) =>
  Effect.map(input.sign(signedProbe), () => snapshotRead(input));

interface DisconnectingOptions {
  readonly obligations?: boolean;
}

const withDisconnecting = (
  run: (subject: Disconnecting) => Promise<void>,
  options: DisconnectingOptions = {},
) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...BOOKS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
        ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
        ...(options.obligations === true
          ? [
              ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
              ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
            ]
          : []),
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    const directory = mkdtempSync(join(tmpdir(), 'stendar-connections-disconnection-'));
    directories.push(directory);
    const configured = encryptedFileProtectedSecretCustody({
      filePath: join(directory, 'secrets.enc.json'),
      passphrase: Secret.fromText(passphrase),
      installationScope: 'installation-connections-disconnection',
    });
    if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const handle = generateCredentialHandle();
    const imported = await Effect.runPromise(
      configured.custody.importSigningKey({
        purpose,
        handle,
        privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      }),
    );
    const connectionId = generateConnectionId();
    await harness.write((context) => {
      createConnection(context, {
        access: harness.access,
        connection: {
          connectionId,
          workspaceId: workspace,
          connectorId,
          connectorRevision: 1,
          rail: 'verification_fixture',
          label: 'Main portfolio',
          accountBinding: {
            providerAccountRef: portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId,
          },
          settlementAsset: 'USDC',
          credential: {
            handle,
            keyName,
            fingerprint: imported.publicKeyFingerprint,
            algorithm: 'ecdsa-p256',
          },
          permissions: {
            canView: true,
            canTrade: true,
            canTransfer: false,
            observedAt: startRecordedAt,
          },
          warnings: ['shared_key_risk'],
          transferOverride: false,
        },
        recordedAt: startRecordedAt,
      });
      initializeObservationStatus(context, {
        access: harness.access,
        connectionId,
        nowMilliseconds: financialStart,
        recordedAt: startRecordedAt,
      });
    });
    const custodyFaults: Disconnecting['custodyFaults'] = {
      deleteUnavailable: false,
      deleteHalt: null,
      deleteGate: null,
      deleteCalls: 0,
    };
    const signedHandles: string[] = [];
    const custody: ProtectedSecretHandleCustody = {
      ...configured.custody,
      signWithHandle: (input) => {
        signedHandles.push(input.handle);
        return configured.custody.signWithHandle(input);
      },
      deleteHandle: (input) =>
        Effect.suspend(() => {
          custodyFaults.deleteCalls += 1;
          const gate = custodyFaults.deleteGate;
          return gate === null ? Effect.void : Effect.promise(() => gate);
        }).pipe(
          Effect.andThen(
            Effect.suspend(
              () =>
                custodyFaults.deleteHalt ??
                (custodyFaults.deleteUnavailable
                  ? Effect.fail(
                      new ResourceUnavailable({
                        resource: 'protected-secret-custody',
                        cause: new Error('injected custody outage'),
                      }),
                    )
                  : configured.custody.deleteHandle(input)),
            ),
          ),
        ),
    };
    let now = trustedAt(financialStart);
    const persistence = makeAuditPersistence({
      resource: harness.resource,
      access: harness.access,
    });
    const ports = {
      resource: harness.resource,
      access: harness.access,
      trustedTime: () => Effect.sync(() => now),
      appendAudit: (
        context: TransactionContext,
        record: Parameters<typeof appendAuditRecord>[1]['record'],
      ) => {
        appendAuditRecord(context, { persistence, record });
      },
    };
    const secretEffects = makeSecretEffects({ ...ports, custody });
    let afterFirstRead: (() => Promise<void>) | null = null;
    let afterNarrowing: (() => Promise<void>) | null = null;
    const runOnce = (take: () => (() => Promise<void>) | null) => {
      const step = take();
      return step === null ? Effect.void : Effect.promise(step);
    };
    const interleaved = (obligations: DisconnectionObligations): DisconnectionObligations => ({
      ...obligations,
      disableControls: (input) =>
        runOnce(() => {
          const step = afterFirstRead;
          afterFirstRead = null;
          return step;
        }).pipe(
          Effect.andThen(obligations.disableControls(input)),
          Effect.andThen(
            runOnce(() => {
              const step = afterNarrowing;
              afterNarrowing = null;
              return step;
            }),
          ),
        ),
    });
    const disconnection = makeDisconnection({
      ...ports,
      secretEffects,
      ...(options.obligations === true
        ? {
            obligations: interleaved(
              makeDisconnectionObligations({
                resource: harness.resource,
                access: harness.access,
                clock: harness.clock,
              }),
            ),
          }
        : { obligations: noObligations }),
    });
    const readerCalls: string[] = [];
    let script: ReaderScript = signedSnapshot;
    const runs = makeObservationRuns({
      ...ports,
      custody,
      readers: [
        {
          connectorId,
          read: (input) => {
            readerCalls.push(input.connection.connectionId);
            return script(input);
          },
        },
      ],
      publish: makeConnectionObservationPublication({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      }),
    });
    const inputOf = (input: Partial<DisconnectInput> = {}): DisconnectInput => ({
      principal: human,
      connectionId,
      idempotencyKey: 'disconnect-key-1',
      callerRequestId: 'request-1',
      operationContractDigest: disconnectContractDigest,
      ...input,
    });
    const logs: LogEntry[] = [];
    const recorder = Logger.make(({ logLevel, message, fiber }) => {
      logs.push({
        level: String(logLevel).toLowerCase(),
        message: (Array.isArray(message) ? message : [message]).map(String).join(' '),
        annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      });
    });
    const disconnectRecordingLogs = (input?: Partial<DisconnectInput>) =>
      disconnection.disconnect(inputOf(input)).pipe(Effect.provide(Logger.layer([recorder])));
    await run({
      harness,
      connectionId,
      handle,
      disconnect: (input) => Effect.runPromise(disconnectRecordingLogs(input)),
      disconnectExit: (input) => Effect.runPromiseExit(disconnectRecordingLogs(input)),
      runs,
      secretEffects,
      retryRemovals: () =>
        Effect.runPromise(
          secretEffects.retryRemovals().pipe(Effect.provide(Logger.layer([recorder]))),
        ),
      retryRemovalsExit: () =>
        Effect.runPromiseExit(
          secretEffects.retryRemovals().pipe(Effect.provide(Logger.layer([recorder]))),
        ),
      custodyFaults,
      logs,
      signedHandles,
      readerCalls,
      setReader: (next) => {
        script = next;
      },
      setClock: (next) => {
        now = next;
      },
      listedHandles: () => Effect.runPromise(configured.custody.listHandles({ purpose })),
      afterFirstOpenActionsRead: (step) => {
        afterFirstRead = step;
      },
      afterNarrowing: (step) => {
        afterNarrowing = step;
      },
    });
  });

const connectionRow = async (subject: Disconnecting): Promise<Row | undefined> =>
  (
    await subject.harness.query(
      'SELECT state, blocked_reason, credential_handle, credential_key_name, updated_at, version FROM stendar_connections_records WHERE connection_id = ?',
      [subject.connectionId],
    )
  )[0];

const secretEffectRows = (subject: Disconnecting) =>
  subject.harness.query(
    'SELECT workspace_id, kind, state, credential_handle, request_id, connection_id FROM stendar_connections_secret_effects ORDER BY created_at, secret_effect_id',
  );

const deletionIntentId = async (subject: Disconnecting): Promise<unknown> =>
  (
    await subject.harness.query(
      "SELECT secret_effect_id FROM stendar_connections_secret_effects WHERE kind = 'delete'",
    )
  )[0]?.secret_effect_id;

const expectNoHandleOrKeyNameIn = (subject: Disconnecting) => {
  const serialized = JSON.stringify(subject.logs);
  expect(serialized).not.toContain(subject.handle);
  expect(serialized).not.toContain(keyName);
};

const bindingRows = (subject: Disconnecting) =>
  subject.harness.query(
    'SELECT principal_kind, principal_id, operation_id, idempotency_key, target_kind, target_id, caller_request_id FROM stendar_connections_idempotency_bindings',
  );

const auditRows = async (subject: Disconnecting) =>
  (
    await subject.harness.query(
      'SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records ORDER BY ordinal',
    )
  ).map(
    (row): Row => ({ ...row, evidence_json: JSON.parse(String(row.evidence_json)) as unknown }),
  );

const balanceRows = (subject: Disconnecting) =>
  subject.harness.query(
    'SELECT asset, available, held, provenance_binding_id, observed_at FROM stendar_books_balance_observations ORDER BY asset, observed_at',
  );

describe('disconnecting a connection', () => {
  it('moves an active connection to disconnected, keeps its credential reference as history, and returns the human view with the instruction to revoke the key at the provider', async () => {
    await withDisconnecting(async (subject) => {
      subject.setClock(trustedAt(disconnectedMilliseconds));
      const result = await subject.disconnect();

      expect(result).toEqual({
        kind: 'disconnected',
        providerRevocation: 'required_by_human',
        connection: {
          connectionId: subject.connectionId,
          workspaceId: workspace,
          connectorId,
          connectorRevision: 1,
          rail: 'verification_fixture',
          label: 'Main portfolio',
          state: 'disconnected',
          blockedReason: null,
          accountBinding: {
            providerAccountRef: portfolioUuid,
            accountKind: 'DEFAULT',
            booksAccountId,
          },
          settlementAsset: 'USDC',
          credential: { algorithm: 'ecdsa-p256' },
          permissions: {
            canView: true,
            canTrade: true,
            canTransfer: false,
            observedAt: startRecordedAt,
          },
          warnings: ['shared_key_risk'],
          transferOverride: false,
          observation: {
            connectionId: subject.connectionId,
            health: 'unobserved',
            lastAttemptAt: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            lastFailureReason: null,
            consecutiveFailures: 0,
            nextRunAtMilliseconds: null,
            refreshRequestedAtMilliseconds: financialStart,
            updatedAt: startRecordedAt,
          },
          createdAt: startRecordedAt,
          updatedAt: disconnectedAt,
          version: 2,
        },
      } satisfies DisconnectResult);
      expect(await connectionRow(subject)).toEqual({
        state: 'disconnected',
        blocked_reason: null,
        credential_handle: subject.handle,
        credential_key_name: keyName,
        updated_at: disconnectedAt,
        version: 2,
      });
    });
  });

  it('records the deletion of the connection handle, completes it, and leaves custody without the handle', async () => {
    await withDisconnecting(async (subject) => {
      expect(await subject.listedHandles()).toContain(subject.handle);

      await subject.disconnect();

      expect(await secretEffectRows(subject)).toEqual([
        {
          workspace_id: workspace,
          kind: 'delete',
          state: 'removed',
          credential_handle: subject.handle,
          request_id: null,
          connection_id: subject.connectionId,
        },
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

const writtenRows = async (subject: Disconnecting) => ({
  connection: await connectionRow(subject),
  secretEffects: await secretEffectRows(subject),
  bindings: await bindingRows(subject),
  audits: await auditRows(subject),
});

describe('disconnecting a blocked connection or on an uncertain clock', () => {
  it('disconnects a blocked connection the same way and clears its blocking reason', async () => {
    await withDisconnecting(async (subject) => {
      await subject.harness.write((context) => {
        blockConnection(context, {
          access: subject.harness.access,
          connectionId: subject.connectionId,
          reason: 'credential_rejected',
          recordedAt: startRecordedAt,
        });
      });
      subject.setClock(trustedAt(disconnectedMilliseconds));

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect(result.kind === 'disconnected' ? result.connection.blockedReason : 'missing').toBe(
        null,
      );
      expect(await connectionRow(subject)).toMatchObject({
        state: 'disconnected',
        blocked_reason: null,
        version: 3,
      });
      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      const audits = await auditRows(subject);
      expect(audits[0]?.evidence_json).toMatchObject({ previousState: 'blocked' });
    });
  });

  it("disconnects while trusted time is uncertain and records the reading's recorded time", async () => {
    await withDisconnecting(async (subject) => {
      subject.setClock({ kind: 'clock_uncertain', recordedAt: disconnectedAt });

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect(await connectionRow(subject)).toMatchObject({
        state: 'disconnected',
        updated_at: disconnectedAt,
      });
      expect((await auditRows(subject))[0]).toMatchObject({
        event_type: disconnectedEvent,
        recorded_at: disconnectedAt,
      });
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

describe('disconnection idempotency', () => {
  it('binds the idempotency key to the disconnected connection for the human who sent it', async () => {
    await withDisconnecting(async (subject) => {
      await subject.disconnect();

      expect(await bindingRows(subject)).toEqual([
        {
          principal_kind: 'human',
          principal_id: 'human-1',
          operation_id: 'connections.disconnect',
          idempotency_key: 'disconnect-key-1',
          target_kind: 'connection',
          target_id: subject.connectionId,
          caller_request_id: 'request-1',
        },
      ]);
    });
  });

  it('replays the same idempotency key as replayed with the same human view and writes nothing more', async () => {
    await withDisconnecting(async (subject) => {
      const first = await subject.disconnect();
      const before = await writtenRows(subject);

      const replay = await subject.disconnect({ callerRequestId: 'request-2' });

      expect(first.kind).toBe('disconnected');
      if (first.kind !== 'disconnected') return;
      expect(replay).toEqual({
        kind: 'replayed',
        connection: first.connection,
        providerRevocation: 'required_by_human',
      } satisfies DisconnectResult);
      expect(await writtenRows(subject)).toEqual(before);
    });
  });

  it('rejects a second disconnect with a new idempotency key as already disconnected and writes nothing', async () => {
    await withDisconnecting(async (subject) => {
      await subject.disconnect();
      const before = await writtenRows(subject);

      const second = await subject.disconnect({ idempotencyKey: 'disconnect-key-2' });

      expect(second).toEqual({
        kind: 'rejected',
        reason: 'already_disconnected',
      } satisfies DisconnectResult);
      expect(await writtenRows(subject)).toEqual(before);
    });
  });

  it('rejects a reused idempotency key with another connection as an idempotency conflict and writes nothing', async () => {
    await withDisconnecting(async (subject) => {
      await subject.disconnect();
      const before = await writtenRows(subject);

      const conflict = await subject.disconnect({ connectionId: generateConnectionId() });

      expect(conflict).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      } satisfies DisconnectResult);
      expect(await writtenRows(subject)).toEqual(before);
    });
  });

  it('rejects an idempotency key and contract digest bound by a refresh of the same connection as an idempotency conflict, so the connection stays active and its handle stays in custody', async () => {
    await withDisconnecting(async (subject) => {
      const shared = { idempotencyKey: 'shared-key-1', operationContractDigest: 'f'.repeat(64) };
      const refresh = await Effect.runPromise(
        subject.runs.requestRefresh({
          principal: human,
          connectionId: subject.connectionId,
          callerRequestId: 'refresh-request-1',
          ...shared,
        }),
      );
      expect(refresh.kind).toBe('requested');
      const before = await writtenRows(subject);

      const conflict = await subject.disconnect(shared);

      expect(conflict).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      } satisfies DisconnectResult);
      expect(await writtenRows(subject)).toEqual(before);
      expect(before.connection?.state).toBe('active');
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });

  it('rejects a refresh whose idempotency key and contract digest were bound by a disconnect of the same connection as an idempotency conflict and writes nothing', async () => {
    await withDisconnecting(async (subject) => {
      const shared = { idempotencyKey: 'shared-key-2', operationContractDigest: 'f'.repeat(64) };
      expect((await subject.disconnect(shared)).kind).toBe('disconnected');
      const observationStatus = () =>
        subject.harness.query(
          'SELECT * FROM stendar_connections_observation_status WHERE connection_id = ?',
          [subject.connectionId],
        );
      const before = { rows: await writtenRows(subject), status: await observationStatus() };
      expect(before.rows.connection?.state).toBe('disconnected');

      const refresh = await Effect.runPromise(
        subject.runs.requestRefresh({
          principal: human,
          connectionId: subject.connectionId,
          callerRequestId: 'refresh-request-2',
          ...shared,
        }),
      );

      expect(refresh).toEqual({
        kind: 'rejected',
        reason: 'idempotency_conflict',
      } satisfies RefreshResult);
      expect({ rows: await writtenRows(subject), status: await observationStatus() }).toEqual(
        before,
      );
    });
  });
});

describe('disconnection authority', () => {
  it("returns unknown for an agent's disconnect and changes nothing, so the connection stays active and its handle stays in custody", async () => {
    await withDisconnecting(async (subject) => {
      const before = await writtenRows(subject);

      const result = await subject.disconnect({ principal: agent });

      expect(result).toEqual({ kind: 'rejected', reason: 'unknown' } satisfies DisconnectResult);
      expect(await writtenRows(subject)).toEqual(before);
      expect(before.connection?.state).toBe('active');
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });

  it("returns unknown for a human's disconnect of a connection outside the human's workspace or with a malformed identifier, and changes nothing", async () => {
    await withDisconnecting(async (subject) => {
      const before = await writtenRows(subject);

      const outside = await subject.disconnect({
        principal: { ...human, workspaceId: 'workspace-other' },
      });
      const malformed = await subject.disconnect({
        connectionId: 'con_not-a-connection',
        idempotencyKey: 'disconnect-key-2',
      });

      expect([outside, malformed]).toEqual([
        { kind: 'rejected', reason: 'unknown' },
        { kind: 'rejected', reason: 'unknown' },
      ] satisfies DisconnectResult[]);
      expect(await writtenRows(subject)).toEqual(before);
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });
});

describe('disconnection audit', () => {
  it('appends one disconnection record scoped to the workspace with the human as actor and evidence of the connection, connector, rail, and previous state, followed by the handle removal record', async () => {
    await withDisconnecting(async (subject) => {
      subject.setClock(trustedAt(disconnectedMilliseconds));

      await subject.disconnect();

      const audits = await auditRows(subject);
      expect(audits.map((audit) => audit.event_type)).toEqual([
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
      expect(audits[0]).toEqual({
        scope: workspace,
        event_type: disconnectedEvent,
        actor_id: 'human-1',
        recorded_at: disconnectedAt,
        evidence_json: {
          connectionId: subject.connectionId,
          connectorId,
          rail: 'verification_fixture',
          previousState: 'active',
          stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
        },
      });
      expect(audits[1]?.scope).toBe(workspace);
    });
  });

  it('discloses neither the credential handle nor the key name in any audit record of the disconnection', async () => {
    await withDisconnecting(async (subject) => {
      await subject.disconnect();

      const serialized = JSON.stringify(await auditRows(subject));
      expect(serialized).not.toContain(subject.handle);
      expect(serialized).not.toContain(keyName);
    });
  });
});

describe('disconnection when the handle removal fails after the disconnect commits', () => {
  it('still returns disconnected when custody is unavailable, logs the failure at error level with only the connection, deletion, and error identifiers, and a following startup recovery removes the handle', async () => {
    await withDisconnecting(async (subject) => {
      subject.custodyFaults.deleteUnavailable = true;

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect((await connectionRow(subject))?.state).toBe('disconnected');
      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'intended'],
      ]);
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect(subject.logs).toEqual([
        {
          level: 'error',
          message: 'connections disconnect handle removal failed',
          annotations: {
            connectionId: subject.connectionId,
            secretEffectId: await deletionIntentId(subject),
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoHandleOrKeyNameIn(subject);

      subject.custodyFaults.deleteUnavailable = false;
      expect(await Effect.runPromise(subject.secretEffects.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });

  it('still returns disconnected when a storage fault stops the removal commit after custody deleted the handle, logs the failure at warning level with only the connection, deletion, and error identifiers, and startup recovery marks the deletion removed', async () => {
    await withDisconnecting(async (subject) => {
      await subject.harness.execute(
        "CREATE TRIGGER fail_secret_effect_update BEFORE UPDATE ON stendar_connections_secret_effects BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect((await connectionRow(subject))?.state).toBe('disconnected');
      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'intended'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      expect(subject.logs).toEqual([
        {
          level: 'warn',
          message: 'connections disconnect handle removal failed',
          annotations: {
            connectionId: subject.connectionId,
            secretEffectId: await deletionIntentId(subject),
            error: 'StorageTransactionError',
          },
        },
      ]);
      expectNoHandleOrKeyNameIn(subject);

      await subject.harness.execute('DROP TRIGGER fail_secret_effect_update');
      expect(await Effect.runPromise(subject.secretEffects.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

describe('the runtime sweep of a deletion that the disconnect left for recovery', () => {
  it('removes the handle of a deletion left by a custody outage without a restart, marking it removed with one workspace-scoped removal record and no recovery record', async () => {
    await withDisconnecting(async (subject) => {
      subject.custodyFaults.deleteUnavailable = true;
      await subject.disconnect();
      subject.custodyFaults.deleteUnavailable = false;
      const secretEffectId = await deletionIntentId(subject);
      const auditBefore = (await auditRows(subject)).length;
      subject.logs.splice(0);
      subject.setClock(trustedAt(disconnectedMilliseconds));

      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      expect((await auditRows(subject)).slice(auditBefore)).toEqual([
        {
          scope: workspace,
          event_type: secretEffectRemovedEvent,
          actor_id: null,
          recorded_at: disconnectedAt,
          evidence_json: {
            secretEffectId,
            kind: 'delete',
            state: 'removed',
            stendarAttribution: { actorId: null, subjectCredentialIds: [] },
          },
        },
      ]);
      expect(subject.logs).toEqual([]);
    });
  });

  it('leaves the deletion intended and its handle in custody while custody stays unavailable, logging the sweep failure at error level with only the connection, deletion, and error identifiers, and removes the handle at the next sweep once custody recovers', async () => {
    await withDisconnecting(async (subject) => {
      subject.custodyFaults.deleteUnavailable = true;
      await subject.disconnect();
      const secretEffectId = await deletionIntentId(subject);
      subject.logs.splice(0);

      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'intended'],
      ]);
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect(subject.logs).toEqual([
        {
          level: 'error',
          message: 'connections secret effect sweep removal failed',
          annotations: {
            connectionId: subject.connectionId,
            secretEffectId,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoHandleOrKeyNameIn(subject);

      subject.custodyFaults.deleteUnavailable = false;
      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });

  it('never deletes a handle still referenced by a connection that is not disconnected, even when a deletion record names it, so the connection keeps observing with its key', async () => {
    await withDisconnecting(async (subject) => {
      await subject.harness.write((context) => {
        recordSecretEffectIntent(context, {
          access: subject.harness.access,
          secretEffectId: generateSecretEffectId(),
          workspaceId: workspace,
          kind: 'delete',
          credentialHandle: subject.handle,
          requestId: null,
          connectionId: subject.connectionId,
          recordedAt: startRecordedAt,
        });
      });

      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'intended'],
      ]);
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect(subject.logs).toEqual([]);
      expect(
        await Effect.runPromise(subject.runs.runOnce({ connectionId: subject.connectionId })),
      ).toEqual({ kind: 'published' });
      expect(subject.signedHandles).toEqual([subject.handle]);
    });
  });

  it('keeps the deletion intended when a storage fault stops the sweep commit after custody deleted the handle, logging the failure at warning level with only the connection, deletion, and error identifiers, and marks it removed at the next sweep', async () => {
    await withDisconnecting(async (subject) => {
      subject.custodyFaults.deleteUnavailable = true;
      await subject.disconnect();
      subject.custodyFaults.deleteUnavailable = false;
      const secretEffectId = await deletionIntentId(subject);
      await subject.harness.execute(
        "CREATE TRIGGER fail_secret_effect_update BEFORE UPDATE ON stendar_connections_secret_effects BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      subject.logs.splice(0);

      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'intended'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      expect(subject.logs).toEqual([
        {
          level: 'warn',
          message: 'connections secret effect sweep removal failed',
          annotations: {
            connectionId: subject.connectionId,
            secretEffectId,
            error: 'StorageTransactionError',
          },
        },
      ]);
      expectNoHandleOrKeyNameIn(subject);

      await subject.harness.execute('DROP TRIGGER fail_secret_effect_update');
      await subject.retryRemovals();

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
    });
  });

  it('commits the removal once with one removal record when the sweep runs while the inline removal of the same deletion is still in custody, and logs nothing', async () => {
    await withDisconnecting(async (subject) => {
      let release = (): void => undefined;
      subject.custodyFaults.deleteGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const disconnecting = subject.disconnect();
      await vi.waitFor(() => {
        expect(subject.custodyFaults.deleteCalls).toBe(1);
      }, waitForCustody);
      const sweeping = subject.retryRemovals();
      await vi.waitFor(() => {
        expect(subject.custodyFaults.deleteCalls).toBe(2);
      }, waitForCustody);
      release();

      expect((await disconnecting).kind).toBe('disconnected');
      await sweeping;

      expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
        ['delete', 'removed'],
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      expect((await auditRows(subject)).map((audit) => audit.event_type)).toEqual([
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
      expect(subject.logs).toEqual([]);
    });
  }, 120_000);
});

const injectedDefect = new Error('injected custody defect');
const removalHalts = [
  {
    halt: 'a defect',
    effect: Effect.die(injectedDefect),
    proves: (cause: Cause.Cause<unknown>) => expect(Cause.squash(cause)).toBe(injectedDefect),
  },
  {
    halt: 'an interrupt',
    effect: Effect.interrupt,
    proves: (cause: Cause.Cause<unknown>) => expect(Cause.hasInterruptsOnly(cause)).toBe(true),
  },
];

describe('disconnection when the handle removal halts after the disconnect commits', () => {
  it.each(removalHalts)(
    'propagates $halt in the handle removal without logging it and keeps the committed disconnection and its deletion intent for startup recovery',
    async ({ effect, proves }) => {
      await withDisconnecting(async (subject) => {
        subject.custodyFaults.deleteHalt = effect;

        const exit = await subject.disconnectExit();

        if (!Exit.isFailure(exit)) throw new Error('expected the removal halt to propagate');
        proves(exit.cause);
        expect(subject.logs).toEqual([]);
        expect((await connectionRow(subject))?.state).toBe('disconnected');
        expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
          ['delete', 'intended'],
        ]);
        expect(await subject.listedHandles()).toContain(subject.handle);
      });
    },
  );
});

describe('the runtime sweep when a removal halts', () => {
  it.each(removalHalts)(
    'propagates $halt in a sweep removal without logging it and keeps the deletion intended with its handle in custody',
    async ({ effect, proves }) => {
      await withDisconnecting(async (subject) => {
        subject.custodyFaults.deleteUnavailable = true;
        await subject.disconnect();
        subject.custodyFaults.deleteUnavailable = false;
        subject.custodyFaults.deleteHalt = effect;
        subject.logs.splice(0);

        const exit = await subject.retryRemovalsExit();

        if (!Exit.isFailure(exit)) throw new Error('expected the removal halt to propagate');
        proves(exit.cause);
        expect(subject.logs).toEqual([]);
        expect((await secretEffectRows(subject)).map((row) => [row.kind, row.state])).toEqual([
          ['delete', 'intended'],
        ]);
        expect(await subject.listedHandles()).toContain(subject.handle);
      });
    },
  );
});

const participantFaults = [
  {
    participant: 'disconnectConnection on the connection record',
    trigger:
      "CREATE TRIGGER injected_fault BEFORE UPDATE ON stendar_connections_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
  },
  {
    participant: 'recordSecretEffectIntent',
    trigger:
      "CREATE TRIGGER injected_fault BEFORE INSERT ON stendar_connections_secret_effects BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
  },
  {
    participant: 'insertConnectionsIdempotencyBinding',
    trigger:
      "CREATE TRIGGER injected_fault BEFORE INSERT ON stendar_connections_idempotency_bindings BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
  },
  {
    participant: 'the audit append',
    trigger:
      "CREATE TRIGGER injected_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
  },
] as const;

describe('disconnection atomicity under storage faults', () => {
  it.each(participantFaults)(
    'a storage fault at $participant fails the disconnect, leaves the connection unchanged, writes no deletion record, and keeps the handle in custody',
    async ({ trigger }) => {
      await withDisconnecting(async (subject) => {
        const before = await writtenRows(subject);
        await subject.harness.execute(trigger);

        const exit = await subject.disconnectExit();

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(StorageTransactionError);
        }
        expect(await writtenRows(subject)).toEqual(before);
        expect(before.connection?.state).toBe('active');
        expect(before.secretEffects).toEqual([]);
        expect(await subject.listedHandles()).toContain(subject.handle);
      });
    },
  );
});

describe('books history and provider access after disconnection', () => {
  it('keeps the balance rows and publication audit published before disconnection', async () => {
    await withDisconnecting(async (subject) => {
      expect(
        await Effect.runPromise(subject.runs.runOnce({ connectionId: subject.connectionId })),
      ).toEqual({
        kind: 'published',
      });
      const balancesBefore = await balanceRows(subject);
      const publicationsBefore = (await auditRows(subject)).filter(
        (audit) => audit.event_type === publishedEvent,
      );

      await subject.disconnect();

      expect(balancesBefore).toHaveLength(2);
      expect(await balanceRows(subject)).toEqual(balancesBefore);
      expect(publicationsBefore).toHaveLength(1);
      expect(
        (await auditRows(subject)).filter((audit) => audit.event_type === publishedEvent),
      ).toEqual(publicationsBefore);
    });
  });

  it('makes no provider call for a disconnected connection: an observation run skips without a reader call and a refresh is not active', async () => {
    await withDisconnecting(async (subject) => {
      await subject.disconnect();

      const run = await Effect.runPromise(
        subject.runs.runOnce({ connectionId: subject.connectionId }),
      );
      const refresh = await Effect.runPromise(
        subject.runs.requestRefresh({
          principal: human,
          connectionId: subject.connectionId,
          idempotencyKey: 'refresh-key-1',
          callerRequestId: 'refresh-request-1',
          operationContractDigest: refreshContractDigest,
        }),
      );

      expect(run).toEqual({ kind: 'skipped' });
      expect(refresh).toEqual({ kind: 'rejected', reason: 'not_active' });
      expect(subject.readerCalls).toEqual([]);
      expect(await balanceRows(subject)).toEqual([]);
    });
  });

  it('keeps a connection whose handle removal failed unobservable, unrefreshable, and unused until startup recovery removes the handle', async () => {
    await withDisconnecting(async (subject) => {
      subject.custodyFaults.deleteUnavailable = true;
      await subject.disconnect();
      subject.custodyFaults.deleteUnavailable = false;
      expect(await subject.listedHandles()).toContain(subject.handle);

      const run = await Effect.runPromise(
        subject.runs.runOnce({ connectionId: subject.connectionId }),
      );
      const refresh = await Effect.runPromise(
        subject.runs.requestRefresh({
          principal: human,
          connectionId: subject.connectionId,
          idempotencyKey: 'refresh-key-1',
          callerRequestId: 'refresh-request-1',
          operationContractDigest: refreshContractDigest,
        }),
      );

      expect(run).toEqual({ kind: 'skipped' });
      expect(refresh).toEqual({ kind: 'rejected', reason: 'not_active' });
      expect(subject.readerCalls).toEqual([]);
      expect(subject.signedHandles).toEqual([]);
      expect(await balanceRows(subject)).toEqual([]);

      await Effect.runPromise(subject.secretEffects.recoverAtStartup());
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

describe('an observation run in flight when a disconnect commits', () => {
  it('lands no books publication and no publication audit record and settles as skipped when the disconnect commits between the provider read and publication', async () => {
    await withDisconnecting(async (subject) => {
      const disconnections: DisconnectResult[] = [];
      subject.setReader((input) =>
        Effect.flatMap(input.sign(signedProbe), () =>
          Effect.promise(async () => {
            disconnections.push(await subject.disconnect());
            return snapshotRead(input);
          }),
        ),
      );

      const run = await Effect.runPromise(
        subject.runs.runOnce({ connectionId: subject.connectionId }),
      );

      expect(subject.readerCalls).toEqual([subject.connectionId]);
      expect(disconnections.map((result) => result.kind)).toEqual(['disconnected']);
      expect(run).toEqual({ kind: 'skipped' });
      expect(await balanceRows(subject)).toEqual([]);
      expect((await auditRows(subject)).map((audit) => audit.event_type)).toEqual([
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
      expect((await connectionRow(subject))?.state).toBe('disconnected');
    });
  });
});

const obligationsAgentId = 'agent-obligations';
const otherBinding = `con_${'f'.repeat(32)}`;
const narrowedEvent = 'authority.capability-controls.narrowed';
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const planEnvelope = { side: 'buy', quantity: '10', accountId: booksAccountId };
const planEnvelopeJson = `{"accountId":"${booksAccountId}","quantity":"10","side":"buy"}`;

const obligationsAgent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: obligationsAgentId,
  principalKind: 'agent',
  credentialId: `ncr_${'c'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: workspace,
  scopes: ['actions:propose'],
});

const permittingControls = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '1000' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: 86_400_000 },
  },
  weakRecovery: 'accepted',
});

const disabledControls: CapabilityControlsDocument = {
  ...permittingControls,
  liveExecutionEnabled: false,
  allowLiveTrading: false,
};

const planDraft = (bindingId: string): PlanDraft => ({
  effectType: 'exchange',
  envelope: planEnvelope,
  digest: createHash('sha256').update(planEnvelopeJson, 'utf8').digest('hex'),
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: workspace,
    accountId: booksAccountId,
    instrumentIds: ['BTC-USD'],
    side: 'buy',
    executionPosture: 'live_rail',
    bindingId,
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'none',
    worstCaseNotional: '100',
    count: 1,
  }),
  preview: { summary: 'Buy BTC' },
  executionPosture: 'live_rail',
  validUntil: iso(financialStart + 900_000),
});

const initialStates = {
  scheduled: {
    state: 'scheduled',
    terminalCause: null,
    pendingReason: null,
    coverage: { kind: 'human_approval' } satisfies ActionCoverage,
  },
  awaiting_approval: {
    state: 'awaiting_approval',
    terminalCause: null,
    pendingReason: null,
    coverage: { kind: 'human_approval' } satisfies ActionCoverage,
  },
  denied: {
    state: 'denied',
    terminalCause: 'policy_denied',
    pendingReason: null,
    coverage: { kind: 'pending_selection' } satisfies ActionCoverage,
  },
} as const;

const financialDependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const actionOn = async (
  subject: Disconnecting,
  input: {
    readonly bindingId: string;
    readonly state: keyof typeof initialStates;
    readonly createdAfter: number;
  },
): Promise<ActionRow> => {
  const { harness } = subject;
  const stored = await Effect.runPromise(
    makePlanStorage(financialDependencies(harness))(obligationsAgent, () => ({
      kind: 'plan',
      draft: planDraft(input.bindingId),
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: obligationsAgent,
      callerRequestId: `caller-obligations-${String(input.createdAfter)}`,
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: initialStates[input.state],
      recordedAt: iso(financialStart + input.createdAfter),
    }),
  );
};

const seedControls = (
  subject: Disconnecting,
  input: { readonly document: CapabilityControlsDocument; readonly workspaceId?: string },
) =>
  subject.harness.execute(
    'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
    [
      subject.connectionId,
      input.workspaceId ?? workspace,
      JSON.stringify(input.document),
      1,
      startRecordedAt,
    ],
  );

const connectionAndControlAudits = async (subject: Disconnecting) =>
  (await auditRows(subject)).filter((row) => !String(row.event_type).startsWith('action.'));

const controlsRows = async (subject: Disconnecting) =>
  (
    await subject.harness.query(
      'SELECT binding_id, workspace_id, document_json, version FROM stendar_authority_capability_controls',
    )
  ).map(
    (row): Row => ({ ...row, document_json: JSON.parse(String(row.document_json)) as unknown }),
  );

const narrowedAudits = async (subject: Disconnecting) =>
  (await auditRows(subject)).filter((row) => row.event_type === narrowedEvent);

const actionStates = (subject: Disconnecting) =>
  subject.harness.query('SELECT id, state, version FROM stendar_actions_records ORDER BY id');

const obligationRows = async (subject: Disconnecting) => ({
  ...(await writtenRows(subject)),
  controls: await controlsRows(subject),
  actions: await actionStates(subject),
});

const withObligations = (run: (subject: Disconnecting) => Promise<void>) =>
  withDisconnecting(
    async (subject) => {
      await seedAgentInWorkspace(subject.harness, obligationsAgentId, workspace);
      await run(subject);
    },
    { obligations: true },
  );

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const acknowledgmentFor = (
  actions: ReadonlyArray<{ readonly actionId: string; readonly state: string }>,
): string =>
  sha256Hex(
    `[${[...actions]
      .sort((left, right) => (left.actionId < right.actionId ? -1 : 1))
      .map((action) => `{"actionId":"${action.actionId}","state":"${action.state}"}`)
      .join(',')}]`,
  );

const staleAcknowledgment = '0'.repeat(64);

const acknowledgmentShown = async (subject: Disconnecting): Promise<string> => {
  const shown = await subject.disconnect({ idempotencyKey: 'disconnect-key-shown' });
  if (shown.kind !== 'rejected' || shown.reason !== 'outstanding_obligations') {
    throw new Error(`expected outstanding obligations ${shown.kind}`);
  }
  return shown.acknowledgment;
};

describe('disconnection with outstanding obligations on its binding', () => {
  it('rejects a disconnect without the acknowledgment as outstanding_obligations naming every non-terminal action on the binding, oldest first, and changes nothing', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const awaiting = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'awaiting_approval',
        createdAfter: 1_000,
      });
      const scheduled = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 2_000,
      });
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'denied',
        createdAfter: 3_000,
      });
      await actionOn(subject, { bindingId: otherBinding, state: 'scheduled', createdAfter: 4_000 });
      const before = await obligationRows(subject);

      const result = await subject.disconnect();

      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: [
          { actionId: awaiting.record.id, state: 'awaiting_approval' },
          { actionId: scheduled.record.id, state: 'scheduled' },
        ],
        acknowledgment: acknowledgmentFor([
          { actionId: awaiting.record.id, state: 'awaiting_approval' },
          { actionId: scheduled.record.id, state: 'scheduled' },
        ]),
      } satisfies DisconnectResult);
      expect(await obligationRows(subject)).toEqual(before);
      expect(before.connection?.state).toBe('active');
      expect(before.controls).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: workspace,
          document_json: permittingControls,
          version: 1,
        },
      ]);
      expect(before.bindings).toEqual([]);
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });

  it('with the acknowledgment of the open actions shown, narrows the controls to disabled with their workspace-scoped audit record, then disconnects, removes the handle, and leaves the open actions in their states', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const scheduled = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const acknowledgment = await acknowledgmentShown(subject);

      const result = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });

      expect(result.kind).toBe('disconnected');
      expect(await controlsRows(subject)).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: workspace,
          document_json: disabledControls,
          version: 2,
        },
      ]);
      const audits = await connectionAndControlAudits(subject);
      expect(audits.map((row) => row.event_type)).toEqual([
        narrowedEvent,
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
      expect(audits[0]).toMatchObject({
        scope: workspace,
        actor_id: 'human-1',
        evidence_json: {
          bindingId: subject.connectionId,
          version: 2,
          fields: ['liveExecutionEnabled', 'allowLiveTrading'],
          document: disabledControls,
        },
      });
      expect((await connectionRow(subject))?.state).toBe('disconnected');
      expect(await subject.listedHandles()).not.toContain(subject.handle);
      expect(await actionStates(subject)).toEqual([
        { id: scheduled.record.id, state: 'scheduled', version: 1 },
      ]);
    });
  });

  it('proceeds without the acknowledgment when every action on the binding is terminal or the open actions name another binding, and still narrows the controls first', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'denied',
        createdAfter: 1_000,
      });
      await actionOn(subject, { bindingId: otherBinding, state: 'scheduled', createdAfter: 2_000 });

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect((await controlsRows(subject))[0]?.document_json).toEqual(disabledControls);
      expect((await connectionAndControlAudits(subject)).map((row) => row.event_type)).toEqual([
        narrowedEvent,
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });

  it('writes no controls version and no narrowing record when the binding has no stored controls, because the default controls are already disabled', async () => {
    await withObligations(async (subject) => {
      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect(await controlsRows(subject)).toEqual([]);
      expect(await narrowedAudits(subject)).toEqual([]);
      expect((await connectionAndControlAudits(subject)).map((row) => row.event_type)).toEqual([
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
    });
  });

  it('writes no controls version and no narrowing record when live execution and live trading are already disabled, leaving every other field as stored', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: disabledControls });

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect(await controlsRows(subject)).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: workspace,
          document_json: disabledControls,
          version: 1,
        },
      ]);
      expect(await narrowedAudits(subject)).toEqual([]);
      expect(
        (await connectionAndControlAudits(subject)).map((row) => row.event_type),
      ).not.toContain(narrowedEvent);
    });
  });

  it('narrows only live execution and live trading when one of them is still enabled', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, {
        document: { ...permittingControls, liveExecutionEnabled: false },
      });

      await subject.disconnect();

      expect((await controlsRows(subject))[0]).toMatchObject({
        document_json: disabledControls,
        version: 2,
      });
      expect((await connectionAndControlAudits(subject))[0]).toMatchObject({
        event_type: narrowedEvent,
        evidence_json: { fields: ['allowLiveTrading'] },
      });
    });
  });

  it("leaves a controls row that another workspace claimed for the binding untouched and still disconnects, because the owner's workspace reads that binding's controls as disabled", async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls, workspaceId: 'workspace-other' });

      const result = await subject.disconnect();

      expect(result.kind).toBe('disconnected');
      expect(await controlsRows(subject)).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: 'workspace-other',
          document_json: permittingControls,
          version: 1,
        },
      ]);
      expect(await narrowedAudits(subject)).toEqual([]);
    });
  });
});

describe('disconnection obligations authority', () => {
  it('returns unknown for an agent, a human of another workspace, and a malformed identifier without naming any open action or narrowing the controls', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const before = await obligationRows(subject);

      const results = [
        await subject.disconnect({ principal: agent, acknowledgeOutstanding: staleAcknowledgment }),
        await subject.disconnect({
          principal: { ...human, workspaceId: 'workspace-other' },
          idempotencyKey: 'disconnect-key-foreign',
        }),
        await subject.disconnect({
          principal: { ...human, workspaceId: 'workspace-other' },
          idempotencyKey: 'disconnect-key-foreign-acknowledged',
          acknowledgeOutstanding: staleAcknowledgment,
        }),
        await subject.disconnect({
          connectionId: 'con_not-a-connection',
          idempotencyKey: 'disconnect-key-malformed',
          acknowledgeOutstanding: staleAcknowledgment,
        }),
      ];

      expect(results).toEqual(
        Array.from({ length: 4 }, () => ({ kind: 'rejected', reason: 'unknown' })),
      );
      expect(await obligationRows(subject)).toEqual(before);
    });
  });

  it('rejects a disconnect of an already disconnected connection as already_disconnected without listing actions or writing a controls version', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      await subject.disconnect();
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const before = await obligationRows(subject);

      const second = await subject.disconnect({ idempotencyKey: 'disconnect-key-2' });

      expect(second).toEqual({ kind: 'rejected', reason: 'already_disconnected' });
      expect(await obligationRows(subject)).toEqual(before);
    });
  });
});

const intentDigestRows = (subject: Disconnecting) =>
  subject.harness.query(
    'SELECT idempotency_key, intent_digest FROM stendar_connections_idempotency_bindings ORDER BY idempotency_key',
  );

describe('disconnection idempotency with obligations', () => {
  it('binds the acknowledgment into the intent digest, so the same key replays with the same acknowledgment and conflicts with a different one', async () => {
    await withObligations(async (subject) => {
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const acknowledgment = await acknowledgmentShown(subject);
      const first = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });
      const before = await obligationRows(subject);

      const replay = await subject.disconnect({
        acknowledgeOutstanding: acknowledgment,
        callerRequestId: 'request-2',
      });
      const conflict = await subject.disconnect({ callerRequestId: 'request-3' });

      expect(first.kind).toBe('disconnected');
      if (first.kind !== 'disconnected') return;
      expect(replay).toEqual({
        kind: 'replayed',
        connection: first.connection,
        providerRevocation: 'required_by_human',
      });
      expect(conflict).toEqual({ kind: 'rejected', reason: 'idempotency_conflict' });
      expect(await obligationRows(subject)).toEqual(before);
      expect(await intentDigestRows(subject)).toEqual([
        {
          idempotency_key: 'disconnect-key-1',
          intent_digest: sha256Hex(
            `{"acknowledgeOutstanding":"${acknowledgment}","connectionId":"${subject.connectionId}"}`,
          ),
        },
      ]);
    });
  });
});

describe('a disconnect without an acknowledgment keeps the M4 intent digest', () => {
  it('binds the intent digest of the connection ID alone, so a key an M4 daemon stored replays', async () => {
    await withDisconnecting(async (subject) => {
      const first = await subject.disconnect();

      const replay = await subject.disconnect({ callerRequestId: 'request-2' });

      expect(first.kind).toBe('disconnected');
      expect(replay.kind).toBe('replayed');
      expect(await intentDigestRows(subject)).toEqual([
        {
          idempotency_key: 'disconnect-key-1',
          intent_digest: sha256Hex(`{"connectionId":"${subject.connectionId}"}`),
        },
      ]);
    });
  });
});

describe('disconnection obligations under storage faults', () => {
  it('a storage fault at the narrowing audit append fails the disconnect and leaves the controls, the connection, and custody unchanged', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const before = await obligationRows(subject);
      await subject.harness.write((context) =>
        subject.harness.resource
          .writeTransaction(context)
          .execute(
            `CREATE TRIGGER injected_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = '${narrowedEvent}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
          ),
      );

      const exit = await subject.disconnectExit();

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toBeInstanceOf(StorageTransactionError);
      }
      expect(await obligationRows(subject)).toEqual(before);
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });

  it('keeps the committed narrowing when a storage fault stops the disconnection after it, and a retry with the same key disconnects without a second narrowing', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      await subject.harness.execute(
        "CREATE TRIGGER injected_fault BEFORE UPDATE ON stendar_connections_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const exit = await subject.disconnectExit();

      expect(Exit.isFailure(exit)).toBe(true);
      expect((await controlsRows(subject))[0]).toMatchObject({
        document_json: disabledControls,
        version: 2,
      });
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect((await connectionAndControlAudits(subject)).map((row) => row.event_type)).toEqual([
        narrowedEvent,
      ]);

      await subject.harness.execute('DROP TRIGGER injected_fault');
      const retried = await subject.disconnect();

      expect(retried.kind).toBe('disconnected');
      expect((await connectionAndControlAudits(subject)).map((row) => row.event_type)).toEqual([
        narrowedEvent,
        disconnectedEvent,
        secretEffectRemovedEvent,
      ]);
    });
  });
});

const workerInstance = 'worker-instance-obligations';

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

const liveControlsFor = (bindingId: string) => ({
  factsFor: (plan: StoredPlan): LiveControlFacts | null =>
    plan.effectFacts.bindingId === bindingId
      ? {
          bindingId,
          bindingWorkspaceId: workspace,
          connectorId,
          orderType: 'market',
          instrumentId: 'BTC-USD',
          quoteAsset: 'USD',
          feeAsset: 'USDC',
          worstCaseNotional: DecimalSchema.parse(plan.effectFacts.worstCaseNotional),
          requiredRecoveryStrength: 'none',
          valuation: {
            quote: { kind: 'control_currency' },
            fee: { kind: 'stablecoin_parity', asset: 'USDC', connectorId, rate: '1' },
          },
        }
      : null,
});

const startedOn = async (subject: Disconnecting, action: ActionRow): Promise<ActionClaim> => {
  const { harness } = subject;
  const fence = await harness.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(harness),
      instanceId: workerInstance,
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  }));
  const started = await Effect.runPromise(
    makeExecutionStart({
      ...financialDependencies(harness),
      liveControls: liveControlsFor(subject.connectionId),
      materialBuilders: {
        exchange: (source) => ({
          revision: 'decision-material.v1',
          effectType: source.effectType,
          title: 'Buy BTC',
          lines: [],
          consequences: 'Debits the portfolio',
          feeExplanation: 'No fee',
          expiresAt: source.validUntil,
        }),
      },
      runtimeInstanceId: 'runtime-obligations',
    }).startExecution({
      actionId: action.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (started.kind !== 'reserved') throw new Error(`expected a reserved start ${started.kind}`);
  return started.claim;
};

const startActionAfterFirstRead = (
  subject: Disconnecting,
  createdAfter: number,
): ReadonlyArray<ActionRow> => {
  const started: ActionRow[] = [];
  subject.afterFirstOpenActionsRead(async () => {
    const action = await actionOn(subject, {
      bindingId: subject.connectionId,
      state: 'scheduled',
      createdAfter,
    });
    await startedOn(subject, action);
    started.push(action);
  });
  return started;
};

describe('an action started on the binding between the open-action read and the narrowing', () => {
  it('rejects a disconnect without the acknowledgment as outstanding_obligations naming the started action, keeps the connection active and its handle in custody, and leaves the controls narrowed', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const started = startActionAfterFirstRead(subject, 1_000);

      const result = await subject.disconnect();

      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: started.map((action) => ({ actionId: action.record.id, state: 'scheduled' })),
        acknowledgment: acknowledgmentFor(
          started.map((action) => ({ actionId: action.record.id, state: 'scheduled' })),
        ),
      } satisfies DisconnectResult);
      expect(started).toHaveLength(1);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await bindingRows(subject)).toEqual([]);
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect(await controlsRows(subject)).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: workspace,
          document_json: disabledControls,
          version: 2,
        },
      ]);
    });
  });

  it('rejects a disconnect with the acknowledgment as outstanding_obligations when the started action was not in the listed set, naming every open action, and keeps the connection active', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const listed = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'awaiting_approval',
        createdAfter: 1_000,
      });
      const acknowledgment = await acknowledgmentShown(subject);
      const started = startActionAfterFirstRead(subject, 2_000);

      const result = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });

      const open = [
        { actionId: listed.record.id, state: 'awaiting_approval' as const },
        ...started.map((action) => ({ actionId: action.record.id, state: 'scheduled' as const })),
      ];
      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: open,
        acknowledgment: acknowledgmentFor(open),
      } satisfies DisconnectResult);
      expect(started).toHaveLength(1);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect((await controlsRows(subject))[0]?.document_json).toEqual(disabledControls);
    });
  });

  it('disconnects on a retry with the acknowledgment once the started action is in the listed set, without a second narrowing', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      startActionAfterFirstRead(subject, 1_000);
      const acknowledgment = await acknowledgmentShown(subject);

      const retried = await subject.disconnect({
        acknowledgeOutstanding: acknowledgment,
        idempotencyKey: 'disconnect-key-2',
      });

      expect(retried.kind).toBe('disconnected');
      expect(await narrowedAudits(subject)).toMatchObject([
        { actor_id: 'human-1', evidence_json: { bindingId: subject.connectionId, version: 2 } },
      ]);
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

describe('the disconnection acknowledgment binds the open actions the human was shown', () => {
  it('refuses the acknowledgment when an agent starts another action on the binding between the rejection the human saw and the confirm, naming the new action with a new acknowledgment, and leaves the connection active and the live controls untouched', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const shownAction = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'awaiting_approval',
        createdAfter: 1_000,
      });
      const acknowledgment = await acknowledgmentShown(subject);
      const unseen = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 2_000,
      });
      await startedOn(subject, unseen);

      const result = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });

      const open = [
        { actionId: shownAction.record.id, state: 'awaiting_approval' as const },
        { actionId: unseen.record.id, state: 'scheduled' as const },
      ];
      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: open,
        acknowledgment: acknowledgmentFor(open),
      } satisfies DisconnectResult);
      expect(acknowledgmentFor(open)).not.toBe(acknowledgment);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await bindingRows(subject)).toEqual([]);
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect(await controlsRows(subject)).toEqual([
        {
          binding_id: subject.connectionId,
          workspace_id: workspace,
          document_json: permittingControls,
          version: 1,
        },
      ]);
      expect(await narrowedAudits(subject)).toEqual([]);
    });
  });

  it('refuses an acknowledgment of the same action in another state without narrowing the controls, because the action changed after the human saw it', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const action = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'awaiting_approval',
        createdAfter: 1_000,
      });

      const result = await subject.disconnect({
        acknowledgeOutstanding: acknowledgmentFor([
          { actionId: action.record.id, state: 'scheduled' },
        ]),
      });

      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: [{ actionId: action.record.id, state: 'awaiting_approval' }],
        acknowledgment: acknowledgmentFor([
          { actionId: action.record.id, state: 'awaiting_approval' },
        ]),
      } satisfies DisconnectResult);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await narrowedAudits(subject)).toEqual([]);
    });
  });

  it('refuses an acknowledgment that names fewer actions than are open without narrowing the controls, so a human who declines leaves live trading untouched', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const first = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 2_000,
      });

      const result = await subject.disconnect({
        acknowledgeOutstanding: acknowledgmentFor([
          { actionId: first.record.id, state: 'scheduled' },
        ]),
      });

      expect(result.kind).toBe('rejected');
      expect((await connectionRow(subject))?.state).toBe('active');
      expect((await controlsRows(subject))[0]?.document_json).toEqual(permittingControls);
      expect(await narrowedAudits(subject)).toEqual([]);
    });
  });

  it('disconnects with any well-formed acknowledgment once no action is open on the binding, because no order is left to cut off', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });

      const result = await subject.disconnect({ acknowledgeOutstanding: staleAcknowledgment });

      expect(result.kind).toBe('disconnected');
      expect(await subject.listedHandles()).not.toContain(subject.handle);
    });
  });
});

describe('an action that opens on the binding after the narrowing and before the disconnect commits', () => {
  it('refuses the disconnect as outstanding_obligations naming that action, because the commit reads the open actions again in its own transaction', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const opened: ActionRow[] = [];
      subject.afterNarrowing(async () => {
        opened.push(
          await actionOn(subject, {
            bindingId: subject.connectionId,
            state: 'scheduled',
            createdAfter: 1_000,
          }),
        );
      });

      const result = await subject.disconnect();

      const actions = opened.map((action) => ({ actionId: action.record.id, state: 'scheduled' }));
      expect(opened).toHaveLength(1);
      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions,
        acknowledgment: acknowledgmentFor(actions),
      } satisfies DisconnectResult);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await bindingRows(subject)).toEqual([]);
      expect(await subject.listedHandles()).toContain(subject.handle);
    });
  });
});

describe('an acknowledged action that changes state between the open-action read and the narrowing', () => {
  it('refuses the disconnect naming the action in its new state with a new acknowledgment, keeps the connection active, and leaves the controls narrowed', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const action = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const claim = await startedOn(subject, action);
      const acknowledgment = await acknowledgmentShown(subject);
      subject.afterFirstOpenActionsRead(async () => {
        const committed = await Effect.runPromise(
          makeCommitment({
            ...financialDependencies(subject.harness),
            liveControls: liveControlsFor(subject.connectionId),
          }).commitAttempt({ actionId: action.record.id, claim, bindingId: subject.connectionId }),
        );
        if (committed.kind !== 'committed')
          throw new Error(`expected a commitment ${committed.kind}`);
      });

      const result = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });

      const open = [{ actionId: action.record.id, state: 'executing' as const }];
      expect(result).toEqual({
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: open,
        acknowledgment: acknowledgmentFor(open),
      } satisfies DisconnectResult);
      expect((await connectionRow(subject))?.state).toBe('active');
      expect(await subject.listedHandles()).toContain(subject.handle);
      expect((await controlsRows(subject))[0]?.document_json).toEqual(disabledControls);
    });
  });
});

describe('a commitment on the binding after the disconnection narrowing', () => {
  it('is blocked with CAPABILITY_CONTROL_WITHDRAWN by the kernel commitment program and records no submission attempt', async () => {
    await withObligations(async (subject) => {
      await seedControls(subject, { document: permittingControls });
      const action = await actionOn(subject, {
        bindingId: subject.connectionId,
        state: 'scheduled',
        createdAfter: 1_000,
      });
      const claim = await startedOn(subject, action);
      const acknowledgment = await acknowledgmentShown(subject);

      const disconnected = await subject.disconnect({ acknowledgeOutstanding: acknowledgment });
      const committed = await Effect.runPromise(
        makeCommitment({
          ...financialDependencies(subject.harness),
          liveControls: liveControlsFor(subject.connectionId),
        }).commitAttempt({ actionId: action.record.id, claim, bindingId: subject.connectionId }),
      );

      expect(disconnected.kind).toBe('disconnected');
      expect(committed).toMatchObject({
        kind: 'blocked',
        action: { record: { id: action.record.id, state: 'scheduled' } },
      });
      const blocker = (
        await subject.harness.query(
          'SELECT blocker_json FROM stendar_actions_records WHERE id = ?',
          [action.record.id],
        )
      )[0]?.blocker_json;
      expect(JSON.parse(String(blocker))).toMatchObject({ code: 'CAPABILITY_CONTROL_WITHDRAWN' });
      expect(await subject.harness.query('SELECT * FROM stendar_actions_attempts')).toEqual([]);
    });
  });
});
