import { ownerGrant } from '../../../../control/tests/support/owner-decision.js';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
  AGENT_CARD_APPROVALS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/approval-settings/assembly';
import {
  MessagingChannelIdSchema,
  PairedPhoneNameSchema,
} from '@stendar/control/authority/messaging';
import { ACTIONS_APPROVE_ON_CARD_SCOPE } from '@stendar/control/authority/proposals';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import type { ObservationBatch } from '@stendar/control/books';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import { parseDecimal } from '@stendar/control/contracts';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import { makeDoctorReadOperation } from '@stendar/control/doctor/assembly';
import {
  ReadSnapshot,
  ResourceUnavailable,
  Unchanged,
  monotonicEpoch,
  type ProtectedSecretHandleCustody,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import type {
  ConnectionId,
  ConnectionObservationReader,
  ConnectionsTrustedNow,
  EnrollmentRequestId,
  ObservationRead,
} from '@stendar/connections';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createConnection,
  createEnrollmentRequest,
  declineEnrollmentRequest,
  disconnectConnection,
  generateConnectionId,
  generateCredentialHandle,
  generateEnrollmentRequestId,
  initializeObservationStatus,
  makeConnectionReads,
  makeEnrollmentRequests,
  makeObservationRuns,
} from '@stendar/connections/assembly';
import { makeDoctorPartSources } from '../../src/composition/daemon.js';
import {
  BUILT_IN_CONNECTOR_DEFINITIONS,
  connectionLineageRails,
} from '../../src/connections/assembly.js';
import { recordOf } from './composition-harness.js';
import {
  enrolledHuman,
  financialEpoch,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { matching } from '../../../../tests/matchers.js';

const noOpenActions = (context: TransactionContext): Unchanged<'connection_open_actions'> => {
  const confirmed = Unchanged.confirm(
    context,
    ReadSnapshot.take(context, {
      subject: 'connection_open_actions',
      read: () => [],
      holds: () => true,
    }),
  );
  if (confirmed.kind !== 'unchanged') throw new Error('expected no open actions');
  return confirmed.proof;
};

afterEach(() => removeFinancialDatabases());

const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const workspace = 'default';
const otherWorkspace = 'workspace-elsewhere';
const connectorId = 'coinbase-advanced-trade';
const venueAndRail = 'coinbase-advanced-trade verification_fixture';
const seededLabel = 'wombat-connection-label-5521';
const seededKeyName = 'organizations/org-quokka/apiKeys/key-quokka-9931';
const portfolioUuid = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const otherPortfolioUuid = '6b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e';
const elsewherePortfolioUuid = '7c3d4e5f-6a7b-4c8d-8e9f-1a2b3c4d5e6f';
const seededBalance = '73191.4471';
const posture = 'verification_fixture';

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-08T12:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: workspace,
  scopes: [],
});

const agentPrincipal = (scopes: readonly string[]) =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent_01',
    principalKind: 'agent',
    credentialId: 'credential_01',
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: workspace,
    scopes,
  });

type ReaderScript = (
  input: Parameters<ConnectionObservationReader['read']>[0],
) => ReturnType<ConnectionObservationReader['read']>;

const balanceBatch = (connectionId: string, observedAt: string): ObservationBatch => {
  const provenance = { bindingId: connectionId, sourceSequence: null, observedAt };
  const accountId = `coinbase:fixture:${portfolioUuid}`;
  return {
    accounts: [],
    instruments: [],
    cash: [],
    holdings: [],
    balances: [
      {
        accountId,
        asset: 'USDC',
        available: parseDecimal(seededBalance),
        held: parseDecimal('0'),
        executionPosture: posture,
        provenance,
      },
    ],
    completeBalanceSnapshots: [{ accountId, executionPosture: posture, provenance }],
  };
};

const snapshot =
  (
    options: {
      readonly canTrade?: boolean;
      readonly canTransfer?: boolean | null;
      readonly providerAccountRef?: string;
    } = {},
  ): ReaderScript =>
  (input) =>
    Effect.succeed<ObservationRead>({
      kind: 'snapshot',
      providerAccountRef: options.providerAccountRef ?? portfolioUuid,
      permissions: {
        canView: true,
        canTrade: options.canTrade ?? true,
        canTransfer: options.canTransfer === undefined ? false : options.canTransfer,
      },
      batch: balanceBatch(input.connection.connectionId, input.observedAt),
    });

const failure =
  (reason: Extract<ObservationRead, { kind: 'failed' }>['reason']): ReaderScript =>
  () =>
    Effect.succeed<ObservationRead>({ kind: 'failed', reason });

const unusedCustody: ProtectedSecretHandleCustody = {
  importBearer: () => Effect.die(new Error('custody is not used by the reader double')),
  importSigningKey: () => Effect.die(new Error('custody is not used by the reader double')),
  signWithHandle: () => Effect.die(new Error('custody is not used by the reader double')),
  deleteHandle: () => Effect.die(new Error('custody is not used by the reader double')),
  listHandles: () => Effect.die(new Error('custody is not used by the reader double')),
};

interface ConnectionOwner {
  readonly countWaiting: ReturnType<typeof makeEnrollmentRequests>['countWaiting'];
  readonly harness: FinancialHarness;
  readonly connect: (options?: {
    readonly workspaceId?: string;
    readonly providerAccountRef?: string;
    readonly transferOverride?: boolean;
  }) => Promise<ConnectionId>;
  readonly observe: (connectionId: ConnectionId, script: ReaderScript) => Promise<unknown>;
  readonly observeWithUncertainClock: (connectionId: ConnectionId) => Promise<unknown>;
  readonly disconnect: (connectionId: ConnectionId) => Promise<void>;
  readonly request: (options: {
    readonly workspaceId?: string;
    readonly requester: { readonly kind: 'human' | 'agent'; readonly id: string };
    readonly expiresInMilliseconds: number;
  }) => Promise<EnrollmentRequestId>;
  readonly decline: (requestId: EnrollmentRequestId) => Promise<void>;
  readonly advance: (milliseconds: number) => void;
  readonly doctor: (
    principal: VerifiedPrincipalContext,
    options?: { readonly clock?: 'trusted' | 'uncertain' },
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

const withConnectionOwner = (run: (owner: ConnectionOwner) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...BOOKS_PERSISTENCE_DEFINITIONS,
        ...BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
        ...CONNECTIONS_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    const nowOf = (): ConnectionsTrustedNow => ({
      kind: 'trusted',
      nowMilliseconds: harness.readings.wallClockMilliseconds,
      recordedAt: new Date(harness.readings.wallClockMilliseconds).toISOString(),
    });
    let uncertain = false;
    const trustedTime = () =>
      Effect.sync(
        (): ConnectionsTrustedNow =>
          uncertain
            ? {
                kind: 'clock_uncertain',
                recordedAt: new Date(harness.readings.wallClockMilliseconds).toISOString(),
              }
            : nowOf(),
      );
    const persistence = makeAuditPersistence({
      resource: harness.resource,
      access: harness.access,
    });
    const appendAudit = (
      context: TransactionContext,
      record: Parameters<typeof appendAuditRecord>[1]['record'],
    ) => {
      appendAuditRecord(context, { persistence, record });
    };
    let script: ReaderScript = snapshot();
    const runs = makeObservationRuns({
      resource: harness.resource,
      access: harness.access,
      trustedTime,
      appendAudit,
      custody: unusedCustody,
      readers: [{ connectorId, read: (input) => script(input) }],
      publish: makeConnectionObservationPublication({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      }),
    });
    const reads = makeConnectionReads({ resource: harness.resource, access: harness.access });
    const requests = makeEnrollmentRequests({
      resource: harness.resource,
      access: harness.access,
      trustedTime,
      appendAudit,
      lineageRails: connectionLineageRails('verification_fixture'),
      definitions: BUILT_IN_CONNECTOR_DEFINITIONS,
    });
    const doctorClock = (mode: 'trusted' | 'uncertain'): TrustedClockResource => {
      const epoch = monotonicEpoch('doctor-connections-epoch');
      return {
        monotonicEpoch: () => Effect.succeed(epoch),
        monotonicNow: () => Effect.sync(() => harness.readings.monotonicMilliseconds),
        wallClockNow: () => Effect.sync(() => harness.readings.wallClockMilliseconds),
        withCheckpoint(observe) {
          return observe(() => this.readCheckpoint());
        },
        readCheckpoint: () =>
          mode === 'uncertain'
            ? Effect.fail(
                new ResourceUnavailable({
                  resource: 'trusted-clock-checkpoint',
                  cause: new Error('the clock checkpoint cannot be read'),
                }),
              )
            : Effect.sync(() => ({
                wallClockMilliseconds: harness.readings.wallClockMilliseconds,
                monotonicMilliseconds: harness.readings.monotonicMilliseconds,
                monotonicEpoch: epoch,
                status: 'trusted' as const,
                lastTrustedWallClockMilliseconds: harness.readings.wallClockMilliseconds,
              })),
      };
    };
    const recordedAt = () => new Date(harness.readings.wallClockMilliseconds).toISOString();
    await run({
      harness,
      countWaiting: requests.countWaiting,
      connect: async (options = {}) => {
        const connectionId = generateConnectionId();
        await harness.write((context) => {
          createConnection(context, {
            access: harness.access,
            connection: {
              connectionId,
              workspaceId: options.workspaceId ?? workspace,
              connectorId,
              connectorRevision: 1,
              rail: 'verification_fixture',
              label: seededLabel,
              accountBinding: {
                providerAccountRef: options.providerAccountRef ?? portfolioUuid,
                accountKind: 'DEFAULT',
                booksAccountId: `coinbase:fixture:${options.providerAccountRef ?? portfolioUuid}`,
              },
              settlementAsset: 'USDC',
              credential: {
                handle: generateCredentialHandle(),
                keyName: seededKeyName,
                fingerprint: 'f'.repeat(64),
                algorithm: 'ecdsa-p256',
              },
              permissions: {
                canView: true,
                canTrade: true,
                canTransfer: true,
                observedAt: recordedAt(),
              },
              warnings: ['key_can_transfer', 'shared_key_risk'],
              transferOverride: options.transferOverride ?? false,
            },
            recordedAt: recordedAt(),
          });
          initializeObservationStatus(context, {
            access: harness.access,
            connectionId,
            nowMilliseconds: harness.readings.wallClockMilliseconds,
            recordedAt: recordedAt(),
          });
        });
        return connectionId;
      },
      observe: (connectionId, next) => {
        script = next;
        return Effect.runPromise(runs.runOnce({ connectionId }));
      },
      observeWithUncertainClock: async (connectionId) => {
        uncertain = true;
        try {
          return await Effect.runPromise(runs.runOnce({ connectionId }));
        } finally {
          uncertain = false;
        }
      },
      disconnect: (connectionId) =>
        harness.write((context) => {
          disconnectConnection(context, {
            access: harness.access,
            connectionId,
            openActions: noOpenActions(context),
            recordedAt: recordedAt(),
          });
        }),
      request: async (options) => {
        const requestId = generateEnrollmentRequestId();
        await harness.write((context) => {
          createEnrollmentRequest(context, {
            access: harness.access,
            appendAudit,
            requestId,
            workspaceId: options.workspaceId ?? workspace,
            kind: 'new_connection',
            connectorId,
            rail: 'verification_fixture',
            label: seededLabel,
            targetConnectionId: null,
            requester: options.requester,
            recordedAt: recordedAt(),
            expiresAtMilliseconds:
              harness.readings.wallClockMilliseconds + options.expiresInMilliseconds,
          });
        });
        return requestId;
      },
      decline: (requestId) =>
        harness.write((context) => {
          declineEnrollmentRequest(context, {
            access: harness.access,
            appendAudit,
            requestId,
            actor: { kind: 'human', id: 'human-1' },
            recordedAt: recordedAt(),
          });
        }),
      advance: (milliseconds) => {
        harness.readings.wallClockMilliseconds += milliseconds;
        harness.readings.monotonicMilliseconds += milliseconds;
      },
      doctor: async (principal, options = {}) => {
        const registry = makeOperationRegistry([
          makeDoctorReadOperation({
            clock: doctorClock(options.clock ?? 'trusted'),
            sources: makeDoctorPartSources({
              systemInstall: false,
              readAgentCardApprovals: () => Effect.succeed({ kind: 'listed' as const, agents: [] }),
              readEnrollmentState: () =>
                Effect.die(new Error('the connection parts read no enrollment')),
              readOwnership: () => Effect.succeed({ kind: 'not-enrolled' as const }),
              activations: [],
              readCurrentConnections: reads.listCurrent,
              countWaitingConnectionRequests: requests.countWaiting,
              readMessagingChannels: () =>
                Effect.die(new Error('the connection parts read no messaging channel')),
              readRelayStatus: () => Effect.die(new Error('the connection parts read no relay')),
              readEmergencyStops: () =>
                Effect.die(new Error('the connection parts read no emergency stop')),
              countAwaitingReconciliation: () =>
                Effect.die(new Error('unexpected read of actions')),
              countWaitingForHuman: () =>
                Effect.die(new Error('unexpected read of control changes')),
              readRoutes: () => Effect.die(new Error('unexpected read of approval routes')),
              readRestartHold: () =>
                Effect.die(new Error('the connection parts read no restart hold')),
            }).filter((source) => source.rows.some((row) => row.partKind === 'connection')),
          }),
        ] as readonly OperationDefinition[]);
        const operation = registry.snapshot.operations[0];
        if (operation === undefined) throw new Error('doctor.read is not registered');
        const result = await Effect.runPromise(
          makeOperationDispatcher({
            disclosureProfiles: { 'doctor.read.view': (output) => output },
            registry,
          }).dispatch({
            input: {},
            operation: OperationReferenceSchema.parse({
              contractDigest: operation.contractDigest,
              contractVersion: operation.contractVersion,
              inputDigest: operation.inputDigest,
              kind: 'operation-reference',
              operationId: operation.operationId,
              outputDigest: operation.outputDigest,
              revision: 'operation-reference.v1',
            }),
            principal,
            trace: TraceCorrelationSchema.parse({
              kind: 'trace-correlation',
              requestId: 'request_doctor_connections',
              revision: 'trace-correlation.v1',
              traceId: 'trace_doctor_connections',
            }),
          }),
        );
        expect(result).toMatchObject({ kind: 'normalized-result' });
        const parts = recordOf(recordOf(result)?.output)?.parts;
        if (!Array.isArray(parts))
          throw new Error(`doctor.read returned ${JSON.stringify(result)}`);
        return parts.map((part) => recordOf(part) ?? {});
      },
    });
  });

const connectionParts = (parts: readonly Readonly<Record<string, unknown>>[]) =>
  parts.filter((part) => part.kind === 'connection');

describe('doctor connection parts from the connections owner', () => {
  it('reports a new active connection as connection_unobserved with the refresh step and the secret text, labelled only by its venue and rail', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'connection_unobserved',
          needsAction: false,
          step: `Run \`stendar connections refresh ${connectionId}\`, then run \`stendar doctor\` again. ${secretText}`,
        },
      ]);
    });
  });

  it('reports a connection whose latest observation succeeded as connection_healthy with no step and the age of that success in seconds', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot());
      owner.advance(90_000);

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'connection_healthy',
          needsAction: false,
          ageSeconds: 90,
        },
      ]);
    });
  });

  it('reports provider_unreachable as needing action with the network and refresh step, keeping the age of the last success', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot());
      owner.advance(30_000);
      await owner.observe(connectionId, failure('provider_unreachable'));
      owner.advance(15_000);

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'provider_unreachable',
          needsAction: true,
          ageSeconds: 45,
          step: `Check this machine's network, then run \`stendar connections refresh ${connectionId}\`, then run \`stendar doctor\` again. ${secretText}`,
        },
      ]);
    });
  });

  it('reports snapshot_too_large as needing action with the support step and no secret text', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, failure('snapshot_too_large'));

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'snapshot_too_large',
          needsAction: true,
          step: 'Send this report to support.',
        },
      ]);
    });
  });

  it.each([
    { cause: 'credential_rejected', script: failure('credential_rejected') },
    {
      cause: 'account_binding_mismatch',
      script: snapshot({ providerAccountRef: otherPortfolioUuid }),
    },
  ])(
    'reports a connection the observation blocked for $cause as blocked and needing action, with the disconnect and reconnect step naming its own connection ID',
    async ({ cause, script }) => {
      await withConnectionOwner(async (owner) => {
        const connectionId = await owner.connect();
        await owner.observe(connectionId, script);

        expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
          {
            kind: 'connection',
            subjectId: connectionId,
            subjectLabel: venueAndRail,
            state: 'blocked',
            cause,
            needsAction: true,
            step: `Run \`stendar connections disconnect ${connectionId}\`, then \`stendar connections add coinbase\` with a new key. ${secretText}`,
          },
        ]);
      });
    },
  );

  it('reports a healthy connection whose observed key lost trade permission as provider_permission_missing with the new-key step, without needing action', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot({ canTrade: false }));

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'provider_permission_missing',
          needsAction: false,
          ageSeconds: 0,
          step: `Create a key with trade permission, then disconnect and run \`stendar connections add coinbase\` with it. ${secretText}`,
        },
      ]);
    });
  });

  it('reports observation_clock_uncertain with the clock-part step when the latest observation attempt stopped on an uncertain clock after a success', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot());
      owner.advance(20_000);
      await owner.observeWithUncertainClock(connectionId);

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'connection',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'observation_clock_uncertain',
          needsAction: false,
          ageSeconds: 20,
          step: 'The clock part gives the step.',
        },
      ]);
    });
  });

  it('reports connection_healthy again once a later observation succeeds after a failure', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, failure('provider_unreachable'));
      owner.advance(5_000);
      await owner.observe(connectionId, snapshot());

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        matching.objectContaining({ cause: 'connection_healthy', needsAction: false }),
      ]);
    });
  });

  it('leaves disconnected connections and connections in another workspace out of the report', async () => {
    await withConnectionOwner(async (owner) => {
      const kept = await owner.connect();
      const disconnected = await owner.connect({ providerAccountRef: otherPortfolioUuid });
      await owner.disconnect(disconnected);
      await owner.connect({
        workspaceId: otherWorkspace,
        providerAccountRef: elsewherePortfolioUuid,
      });

      expect(
        connectionParts(await owner.doctor(humanPrincipal)).map((part) => part.subjectId),
      ).toEqual([kept]);
      expect(
        connectionParts(await owner.doctor(agentPrincipal(['connections:read']))).map(
          (part) => part.subjectId,
        ),
      ).toEqual([kept]);
    });
  });

  it('shows the age of the last success as unknown while the clock is uncertain', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot());
      owner.advance(90_000);

      const [part] = connectionParts(await owner.doctor(humanPrincipal, { clock: 'uncertain' }));
      expect(part).toMatchObject({ subjectId: connectionId, cause: 'connection_healthy' });
      expect(Object.hasOwn(part ?? {}, 'ageSeconds')).toBe(false);
    });
  });
});

describe('doctor transfer override parts', () => {
  const overrideParts = (parts: readonly Readonly<Record<string, unknown>>[]) =>
    parts.filter((part) => part.cause === 'key_connected_with_transfer_override');

  it('marks a key connected with the transfer override for the human beside its health part, without needing action, with the replace-the-key step and the secret text', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect({ transferOverride: true });
      await owner.observe(connectionId, snapshot());

      expect(connectionParts(await owner.doctor(humanPrincipal))).toEqual([
        matching.objectContaining({ subjectId: connectionId, cause: 'connection_healthy' }),
      ]);
      expect(overrideParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'transfer_override',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'active',
          cause: 'key_connected_with_transfer_override',
          needsAction: false,
          step: replaceKeyStep('Replace the key: ', connectionId),
        },
      ]);
    });
  });

  it('marks no key connected without the transfer override, even when the key can transfer funds', async () => {
    await withConnectionOwner(async (owner) => {
      await owner.connect({ transferOverride: false });

      expect(overrideParts(await owner.doctor(humanPrincipal))).toEqual([]);
    });
  });

  it('stops marking a key connected with the transfer override once its connection is disconnected', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect({ transferOverride: true });
      await owner.disconnect(connectionId);

      expect(overrideParts(await owner.doctor(humanPrincipal))).toEqual([]);
    });
  });

  it('never shows an agent that a key was connected with the transfer override, even with every connections scope', async () => {
    await withConnectionOwner(async (owner) => {
      await owner.connect({ transferOverride: true });

      const parts = await owner.doctor(agentPrincipal(['connections:request', 'connections:read']));
      expect(overrideParts(parts)).toEqual([]);
    });
  });
});

const replaceKeyStep = (lead: string, connectionId: string): string =>
  `${lead}create a key with only view and trade permission, on a dedicated portfolio. Then run \`stendar connections disconnect ${connectionId}\` and \`stendar connections add coinbase\` with the new key. ${secretText}`;

describe('doctor key permission parts', () => {
  const keyParts = (parts: readonly Readonly<Record<string, unknown>>[]) =>
    parts.filter((part) => part.kind === 'key_permissions');

  it('counts the keys with view and trade but no transfer permission in one part by their permissions, with no step', async () => {
    await withConnectionOwner(async (owner) => {
      for (const providerAccountRef of [portfolioUuid, otherPortfolioUuid]) {
        const connectionId = await owner.connect({ providerAccountRef });
        await owner.observe(connectionId, snapshot({ canTransfer: false, providerAccountRef }));
      }

      expect(keyParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'key_permissions',
          state: 'view-trade-no_transfer',
          cause: 'key_without_transfer',
          needsAction: false,
          count: 2,
        },
      ]);
    });
  });

  it('warns about a key that can transfer with the replace-the-key step and the secret text, without needing action', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot({ canTransfer: true }));

      expect(keyParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'key_permissions',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'view-trade-transfer',
          cause: 'key_with_transfer',
          needsAction: false,
          step: replaceKeyStep('Replace the key: ', connectionId),
        },
      ]);
    });
  });

  it('reports a key whose transfer permission the venue does not report as unreported, with the check-at-the-venue step and the secret text', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot({ canTrade: false, canTransfer: null }));

      expect(keyParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'key_permissions',
          subjectId: connectionId,
          subjectLabel: venueAndRail,
          state: 'view-no_trade-transfer_unreported',
          cause: 'key_transfer_unreported',
          needsAction: false,
          step: replaceKeyStep(
            "Check the key's permissions at the venue. If it can transfer, ",
            connectionId,
          ),
        },
      ]);
    });
  });

  it('gives the key that was kept with the transfer override the same replace-the-key step in both of its parts', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect({ transferOverride: true });
      await owner.observe(connectionId, snapshot({ canTransfer: true }));

      const steps = (await owner.doctor(humanPrincipal))
        .filter((part) => part.kind === 'key_permissions' || part.kind === 'transfer_override')
        .map((part) => part.step);
      expect(steps).toEqual([
        replaceKeyStep('Replace the key: ', connectionId),
        replaceKeyStep('Replace the key: ', connectionId),
      ]);
    });
  });

  it('never shows an agent the key permissions, even with every connections scope', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot({ canTransfer: true }));

      expect(keyParts(await owner.doctor(humanPrincipal))).toHaveLength(1);
      expect(
        keyParts(await owner.doctor(agentPrincipal(['connections:read', 'connections:request']))),
      ).toEqual([]);
    });
  });

  it('never shows the key name or fingerprint in the human report', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot({ canTransfer: true }));

      const text = JSON.stringify(await owner.doctor(humanPrincipal));
      for (const excluded of [seededKeyName, 'f'.repeat(64)]) {
        expect(text).not.toContain(excluded);
      }
    });
  });
});

describe('doctor connection parts in the agent view', () => {
  it('shows an agent holding connections:read the same connection part as the human, with health and step, and no part to an agent without it', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, failure('provider_unreachable'));
      const human = connectionParts(await owner.doctor(humanPrincipal));

      expect(human).toEqual([
        matching.objectContaining({ subjectId: connectionId, cause: 'provider_unreachable' }),
      ]);
      expect(connectionParts(await owner.doctor(agentPrincipal(['connections:read'])))).toEqual(
        human,
      );
      expect(
        connectionParts(await owner.doctor(agentPrincipal(['connections:request', 'audit:read']))),
      ).toEqual([]);
    });
  });

  it('never shows an agent the connection label, the key name, a warning, the portfolio, or a balance, in either view', async () => {
    await withConnectionOwner(async (owner) => {
      const connectionId = await owner.connect();
      await owner.observe(connectionId, snapshot());

      for (const principal of [humanPrincipal, agentPrincipal(['connections:read'])]) {
        const text = JSON.stringify(await owner.doctor(principal));
        expect(text).toContain(connectionId);
        for (const excluded of [
          seededLabel,
          seededKeyName,
          'key_can_transfer',
          'shared_key_risk',
          portfolioUuid,
          seededBalance,
          'USDC',
        ]) {
          expect(text, `${principal.kind}: ${excluded}`).not.toContain(excluded);
        }
      }
    });
  });
});

describe('doctor connection requests that wait on the human', () => {
  const waitingParts = (parts: readonly Readonly<Record<string, unknown>>[]) =>
    parts.filter((part) => part.cause === 'connection_requests_waiting');

  it('uses one clock observation for waiting connections, messaging, paired phones, card settings and off-host guidance, and a later write reads the clock again', async () => {
    await withConnectionOwner(async ({ harness, request, countWaiting }) => {
      const { access, resource } = harness;
      const start = harness.readings.wallClockMilliseconds;
      const duration = 60_000;
      const expiry = start + duration;
      await request({
        requester: { kind: 'human', id: enrolledHuman },
        expiresInMilliseconds: duration,
      });
      const credentialId = await harness.write((context) => {
        for (const definition of [
          ...AGENT_CARD_APPROVALS_PERSISTENCE_DEFINITIONS,
          ...AGENT_CARD_APPROVALS_SETTER_ASSOCIATION_PERSISTENCE_DEFINITIONS,
        ]) {
          for (const statement of definition.statements) access.execute(context, statement);
        }
        const scopes = [ACTIONS_APPROVE_ON_CARD_SCOPE];
        const issued = createCredentialOwner({ access, scopes }).issueCredential(context, {
          kind: 'agent',
          displayName: 'Card agent',
          decidingHumanId: enrolledHuman,
          decisionReference: decisionReference('doctor-card'),
          scopes,
          issuedAt: new Date(start).toISOString(),
        });
        if (issued.kind !== 'issued') throw new Error('expected an issued credential');
        return issued.credential.id;
      });
      await recordTrustedCheckpoint(harness);
      const authority = makeFinancialAuthorityPrograms({ resource, access, clock: harness.clock });
      const setting = await Effect.runPromise(
        authority.setAgentCardApprovals({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: enrolledHuman,
          credentialId,
          expectedVersion: 0,
          request: {
            kind: 'on',
            cap: { kind: 'none' },
            duration: { kind: 'milliseconds', milliseconds: duration },
          },
        }),
      );
      expect(setting.kind).toBe('set');
      let observations = 0;
      let wallClockMilliseconds = expiry;
      const clock: TrustedClockResource = {
        ...harness.clock,
        readCheckpoint: () =>
          Effect.succeed({
            status: 'trusted',
            wallClockMilliseconds: start,
            monotonicMilliseconds: start,
            lastTrustedWallClockMilliseconds: start,
            monotonicEpoch: monotonicEpoch(financialEpoch),
          }),
        wallClockNow: () => Effect.sync(() => wallClockMilliseconds),
        monotonicNow: () => Effect.sync(() => (++observations === 1 ? start + 1_000 : expiry)),
      };
      harness.readings.wallClockMilliseconds = expiry;
      harness.readings.monotonicMilliseconds = expiry;
      const cards = makeFinancialAuthorityPrograms({ resource, access, clock });
      const doctor = makeDoctorReadOperation({
        clock,
        sources: makeDoctorPartSources({
          systemInstall: true,
          readAgentCardApprovals: cards.listAgentCardApprovalsAt,
          readEnrollmentState: () => Effect.succeed({ kind: 'initialized' }),
          readOwnership: () => Effect.succeed({ kind: 'not-enrolled' as const }),
          activations: [],
          readCurrentConnections: () => Effect.succeed([]),
          countWaitingConnectionRequests: countWaiting,
          readMessagingChannels: () =>
            Effect.succeed([
              {
                channelId: MessagingChannelIdSchema.parse(`mch_${'b'.repeat(32)}`),
                channelKind: 'telegram',
                version: 1,
                lastSuccessfulPollAt: new Date(start - 30_000).toISOString(),
                decisionSettings: null,
                pendingAccount: null,
                state: 'active',
                conflict: { kind: 'none' },
                credentialReplaceRequestId: null,
              } as const,
            ]),
          readRelayStatus: () =>
            Effect.succeed({
              kind: 'status',
              relay: { state: 'disabled' },
              phones: [
                {
                  channelId: MessagingChannelIdSchema.parse(`mch_${'c'.repeat(32)}`),
                  name: PairedPhoneNameSchema.parse('Pocket phone'),
                  lastContactAt: new Date(start - 10_000).toISOString(),
                  connected: false,
                },
              ],
            }),
          readEmergencyStops: () => Effect.succeed({ restrictions: [] }),
          countAwaitingReconciliation: () => Effect.succeed(0),
          countWaitingForHuman: () => Effect.succeed(0),
          readRoutes: () => Effect.succeed([]),
          readRestartHold: () => Effect.succeed({ held: false }),
        }),
      });
      const snapshot = async () => ({
        requests: await harness.query('SELECT * FROM stendar_connections_enrollment_requests'),
        cards: await harness.query('SELECT * FROM stendar_authority_agent_card_approvals'),
        audits: await harness.query('SELECT * FROM stendar_audit_records ORDER BY ordinal'),
      });
      const report = async () => {
        const { parts } = await doctor.handler({}, humanPrincipal);
        return {
          clock: parts.find((part) => part.kind === 'clock')?.state,
          waiting: parts.find((part) => part.cause === 'connection_requests_waiting')?.count,
          card: parts.find((part) => part.kind === 'agent_card_approvals')?.state,
          noRoute: parts.some((part) => part.cause === 'no_off_host_approval_route'),
          messaging: parts
            .filter((part) => part.kind === 'messaging_channel')
            .map(({ cause, ageSeconds }) => ({ cause, ageSeconds })),
          phone: parts
            .filter((part) => part.kind === 'paired_phone')
            .map(({ cause, ageSeconds }) => ({ cause, ageSeconds })),
        };
      };
      const before = await snapshot();
      expect(await report()).toEqual({
        clock: 'clock_uncertain',
        waiting: 1,
        card: 'unknown',
        noRoute: false,
        messaging: [{ cause: 'messaging_clock_uncertain', ageSeconds: undefined }],
        phone: [{ cause: 'phone_contacted', ageSeconds: undefined }],
      });
      expect(observations).toBe(1);
      expect(await report()).toEqual({
        clock: 'trusted',
        waiting: undefined,
        card: 'ended',
        noRoute: true,
        messaging: [{ cause: 'messaging_active', ageSeconds: 90 }],
        phone: [{ cause: 'phone_contacted', ageSeconds: 70 }],
      });
      expect(observations).toBe(2);
      expect(await snapshot()).toEqual(before);

      wallClockMilliseconds = expiry - 3_600_000;
      expect(
        await Effect.runPromise(
          cards.setAgentCardApprovals({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: enrolledHuman,
            credentialId,
            expectedVersion: 1,
            request: {
              kind: 'on',
              cap: { kind: 'none' },
              duration: { kind: 'milliseconds', milliseconds: duration },
            },
          }),
        ),
      ).toMatchObject({ kind: 'clock_uncertain', clock: { state: 'behind-last-trusted' } });
      expect(observations).toBe(3);
      expect((await snapshot()).cards).toEqual(before.cards);
    });
  });

  it('counts the pending connection requests of every requester in the workspace for the human, leaving out declined, lapsed, and other-workspace requests, with the requests step and no action needed', async () => {
    await withConnectionOwner(async (owner) => {
      const hour = 3_600_000;
      await owner.request({
        requester: { kind: 'agent', id: 'agent_01' },
        expiresInMilliseconds: hour,
      });
      await owner.request({
        requester: { kind: 'agent', id: 'agent_02' },
        expiresInMilliseconds: hour,
      });
      await owner.request({
        requester: { kind: 'human', id: 'human-1' },
        expiresInMilliseconds: hour,
      });
      const declined = await owner.request({
        requester: { kind: 'agent', id: 'agent_01' },
        expiresInMilliseconds: hour,
      });
      await owner.decline(declined);
      await owner.request({
        requester: { kind: 'agent', id: 'agent_01' },
        expiresInMilliseconds: 60_000,
      });
      await owner.request({
        workspaceId: otherWorkspace,
        requester: { kind: 'agent', id: 'agent_09' },
        expiresInMilliseconds: hour,
      });
      owner.advance(120_000);

      expect(waitingParts(await owner.doctor(humanPrincipal))).toEqual([
        {
          kind: 'pending_requests',
          state: 'waiting',
          cause: 'connection_requests_waiting',
          needsAction: false,
          count: 3,
          step: 'Run `stendar connections requests`.',
        },
      ]);
    });
  });

  it('reports no connection request part when no request waits', async () => {
    await withConnectionOwner(async (owner) => {
      const declined = await owner.request({
        requester: { kind: 'agent', id: 'agent_01' },
        expiresInMilliseconds: 3_600_000,
      });
      await owner.decline(declined);

      expect(waitingParts(await owner.doctor(humanPrincipal))).toEqual([]);
    });
  });

  it('never shows an agent the waiting connection requests, even with every connections scope', async () => {
    await withConnectionOwner(async (owner) => {
      await owner.request({
        requester: { kind: 'agent', id: 'agent_01' },
        expiresInMilliseconds: 3_600_000,
      });

      expect(waitingParts(await owner.doctor(humanPrincipal))).toHaveLength(1);
      expect(
        waitingParts(
          await owner.doctor(agentPrincipal(['connections:read', 'connections:request'])),
        ),
      ).toEqual([]);
    });
  });
});
