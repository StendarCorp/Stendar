import { randomUUID } from 'node:crypto';
import { Cause, Effect, Exit, Fiber, Logger, References } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import type { ObservationBatch } from '@stendar/control/books';
import {
  BOOKS_BALANCE_PERSISTENCE_DEFINITIONS,
  BOOKS_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/books/assembly';
import type { ConnectorDefinition } from '@stendar/control/connectors';
import { parseDecimal } from '@stendar/control/contracts';
import { makeConnectionObservationPublication } from '@stendar/control/coordination/connection-observation';
import {
  ReadSnapshot,
  Unchanged,
  ResourceUnavailable,
  type ProtectedSecretHandleCustody,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  blockConnection,
  createConnection,
  disconnectConnection,
  generateConnectionId,
  generateCredentialHandle,
  generateSecretEffectId,
  initializeObservationStatus,
  listDueObservations,
  makeConnectionsFiber,
  makeEnrollmentClaims,
  makeEnrollmentRequests,
  makeObservationRuns,
  makeSecretEffects,
  recordObservationStatus,
  recordSecretEffectIntent,
  type EnrollmentClaims,
  type EnrollmentRequests,
  type ObservationRuns,
  type SecretEffects,
} from '@stendar/connections/assembly';
import {
  CONNECTIONS_AUDIT_EVENTS,
  CredentialHandleSchema,
  OBSERVATION_CLOCK_RETRY_MILLISECONDS,
  type ConnectionId,
  type ConnectionObservationReader,
  type ConnectionsPrincipal,
  type ConnectionsTrustedNow,
  type ObservationRead,
  type ObservationStatus,
} from '@stendar/connections';
import {
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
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

type Row = Readonly<Record<string, unknown>>;
type ReaderInput = Parameters<ConnectionObservationReader['read']>[0];
type ReaderScript = (input: ReaderInput) => ReturnType<ConnectionObservationReader['read']>;
type TrustedReading = Extract<ConnectionsTrustedNow, { readonly kind: 'trusted' }>;

interface LogEntry {
  readonly level: string;
  readonly message: string;
  readonly annotations: Readonly<Record<string, unknown>>;
}

interface SweepCustody {
  readonly listed: Set<string>;
  readonly deleteCalls: string[];
  unavailable: boolean;
  listUnavailable: boolean;
  deleteDefect: Error | null;
}

interface Fixture {
  readonly harness: FinancialHarness;
  readonly runs: ObservationRuns;
  readonly secretEffects: SecretEffects;
  readonly sweepCustody: SweepCustody;
  readonly requests: EnrollmentRequests;
  readonly claims: EnrollmentClaims;
  readonly readerCalls: string[];
  readonly logs: LogEntry[];
  readonly fiberReadings: () => number;
  readonly setReader: (connectionId: ConnectionId, script: ReaderScript) => void;
  readonly setClock: (now: ConnectionsTrustedNow) => void;
  readonly trustedAfter: (milliseconds: number) => TrustedReading;
  readonly connect: (options?: { readonly connectorId?: string }) => Promise<ConnectionId>;
  readonly startFiber: (options?: {
    readonly secretEffectSweepMilliseconds?: number;
  }) => Fiber.Fiber<never>;
}

const workspace = 'workspace-fiber';
const connectorId = 'coinbase-advanced-trade';
const exampleConnectorId = 'example-exchange';
const posture = 'verification_fixture';
const refreshContractDigest = 'e'.repeat(64);
const createContractDigest = 'a'.repeat(64);
const claimContractDigest = 'd'.repeat(64);
const idlePollMilliseconds = 5;
const tenMinutes = 600_000;
const fifteenMinutes = 900_000;
const startRecordedAt = new Date(financialStart).toISOString();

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

const exampleDefinition: ConnectorDefinition = {
  connectorId: exampleConnectorId,
  revision: 1,
  displayName: 'Example exchange',
  rails: [
    {
      rail: 'live_rail',
      hosts: [
        { host: 'api.example.test', pathPrefix: '/v1', role: 'brokerage', credentials: 'allowed' },
      ],
      credentialSlots: [{ slot: 'api_key', kind: 'ecdsa_p256_signing_key' }],
    },
  ],
  enrollmentVerification: { procedureId: 'key_permissions' },
  observationCapabilities: ['balance_snapshot'],
  liveCapabilityEvidence: [],
};

const trustedAt = (milliseconds: number): TrustedReading => ({
  kind: 'trusted',
  nowMilliseconds: milliseconds,
  recordedAt: new Date(milliseconds).toISOString(),
});

const uncertainAt = (milliseconds: number): ConnectionsTrustedNow => ({
  kind: 'clock_uncertain',
  recordedAt: new Date(milliseconds).toISOString(),
});

const unusedCustody: ProtectedSecretHandleCustody = {
  importBearer: () => Effect.die(new Error('the fiber tests import no bearer')),
  importSigningKey: () => Effect.die(new Error('the fiber tests import no key')),
  signWithHandle: () => Effect.die(new Error('the fiber tests sign nothing')),
  deleteHandle: () => Effect.die(new Error('the fiber tests delete no handle')),
  listHandles: () => Effect.die(new Error('the fiber tests list no handle')),
};

afterEach(() => {
  removeFinancialDatabases();
});

const booksAccountOf = (connection: ReaderInput['connection']): string =>
  connection.accountBinding.booksAccountId;

const snapshotBatch = (
  input: ReaderInput,
  balances: readonly (readonly [string, string])[],
): ObservationBatch => {
  const provenance = {
    bindingId: input.connection.connectionId,
    sourceSequence: null,
    observedAt: input.observedAt,
  };
  return {
    accounts: [],
    instruments: [],
    cash: [],
    holdings: [],
    balances: balances.map(([asset, available]) => ({
      accountId: booksAccountOf(input.connection),
      asset,
      available: parseDecimal(available),
      held: parseDecimal('0'),
      executionPosture: posture,
      provenance,
    })),
    completeBalanceSnapshots: [
      { accountId: booksAccountOf(input.connection), executionPosture: posture, provenance },
    ],
  };
};

const snapshotOf =
  (balances: readonly (readonly [string, string])[] = [['USDC', '100']]): ReaderScript =>
  (input) =>
    Effect.succeed({
      kind: 'snapshot',
      providerAccountRef: input.connection.accountBinding.providerAccountRef,
      permissions: { canView: true, canTrade: true, canTransfer: false },
      batch: snapshotBatch(input, balances),
    } satisfies ObservationRead);

const readerFailure =
  (reason: Extract<ObservationRead, { kind: 'failed' }>['reason']): ReaderScript =>
  () =>
    Effect.succeed({ kind: 'failed', reason });

const withFixture = (run: (fixture: Fixture) => Promise<void>) =>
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
    let now: ConnectionsTrustedNow = trustedAt(financialStart);
    let readings = 0;
    const scripts = new Map<string, ReaderScript>();
    const readerCalls: string[] = [];
    const logs: LogEntry[] = [];
    const reader: ConnectionObservationReader = {
      connectorId,
      read: (input) => {
        readerCalls.push(input.connection.connectionId);
        return (scripts.get(input.connection.connectionId) ?? snapshotOf())(input);
      },
    };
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
    const runs = makeObservationRuns({
      ...ports,
      custody: unusedCustody,
      readers: [reader],
      publish: makeConnectionObservationPublication({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      }),
    });
    const requests = makeEnrollmentRequests({
      ...ports,
      lineageRails: ['live_rail'],
      definitions: [exampleDefinition],
    });
    const claims = makeEnrollmentClaims({ ...ports, admissionEpoch: 1 });
    const sweepCustody: SweepCustody = {
      listed: new Set(),
      deleteCalls: [],
      unavailable: false,
      listUnavailable: false,
      deleteDefect: null,
    };
    const custodyOutage = () =>
      new ResourceUnavailable({
        resource: 'protected-secret-custody',
        cause: new Error('injected custody outage'),
      });
    const secretEffects = makeSecretEffects({
      ...ports,
      custody: {
        ...unusedCustody,
        listHandles: () =>
          Effect.suspend(() =>
            sweepCustody.listUnavailable
              ? Effect.fail(custodyOutage())
              : Effect.succeed([...sweepCustody.listed]),
          ),
        deleteHandle: ({ handle }) =>
          Effect.suspend(() => {
            sweepCustody.deleteCalls.push(handle);
            if (sweepCustody.deleteDefect !== null) return Effect.die(sweepCustody.deleteDefect);
            if (sweepCustody.unavailable) return Effect.fail(custodyOutage());
            return Effect.succeed({ deleted: sweepCustody.listed.delete(handle) });
          }),
      },
    });
    const recorder = Logger.make(({ logLevel, message, fiber }) => {
      logs.push({
        level: String(logLevel).toLowerCase(),
        message: (Array.isArray(message) ? message : [message]).map(String).join(' '),
        annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
      });
    });
    const running: Fiber.Fiber<never>[] = [];
    try {
      await run({
        harness,
        runs,
        secretEffects,
        sweepCustody,
        requests,
        claims,
        readerCalls,
        logs,
        fiberReadings: () => readings,
        setReader: (connectionId, script) => {
          scripts.set(connectionId, script);
        },
        setClock: (next) => {
          now = next;
        },
        trustedAfter: (milliseconds) => {
          harness.readings.wallClockMilliseconds = financialStart + milliseconds;
          harness.readings.monotonicMilliseconds = financialStart + milliseconds;
          const reading = trustedAt(financialStart + milliseconds);
          now = reading;
          return reading;
        },
        connect: async (options = {}) => {
          const connectionId = generateConnectionId();
          const portfolio = randomUUID();
          await harness.write((context) => {
            createConnection(context, {
              access: harness.access,
              connection: {
                connectionId,
                workspaceId: workspace,
                connectorId: options.connectorId ?? connectorId,
                connectorRevision: 1,
                rail: 'verification_fixture',
                label: null,
                accountBinding: {
                  providerAccountRef: portfolio,
                  accountKind: 'DEFAULT',
                  booksAccountId: `coinbase:fixture:${portfolio}`,
                },
                settlementAsset: 'USDC',
                credential: {
                  handle: generateCredentialHandle(),
                  keyName: 'organizations/org-7/apiKeys/key-7',
                  fingerprint: 'f'.repeat(64),
                  algorithm: 'ecdsa-p256',
                },
                permissions: {
                  canView: true,
                  canTrade: true,
                  canTransfer: false,
                  observedAt: startRecordedAt,
                },
                warnings: [],
                transferOverride: false,
              },
              recordedAt: startRecordedAt,
            });
            initializeObservationStatus(context, {
              access: harness.access,
              connectionId,
              nowMilliseconds: Date.parse(startRecordedAt),
              recordedAt: startRecordedAt,
            });
          });
          return connectionId;
        },
        startFiber: (options = {}) => {
          const fiber = Effect.runFork(
            makeConnectionsFiber({
              ...ports,
              trustedTime: () =>
                Effect.sync(() => {
                  readings += 1;
                  return now;
                }),
              runs,
              requests,
              claims,
              secretEffects,
              idlePollMilliseconds,
              ...options,
            }).pipe(Effect.provide(Logger.layer([recorder]))),
          );
          running.push(fiber);
          return fiber;
        },
      });
    } finally {
      for (const fiber of running) await Effect.runPromise(Fiber.interrupt(fiber));
    }
  });

const statusOf = async (fixture: Fixture, connectionId: ConnectionId): Promise<Row | undefined> =>
  (
    await fixture.harness.query(
      'SELECT health, last_attempt_at, last_failure_at, last_failure_reason, consecutive_failures, next_run_at_milliseconds, refresh_requested_at_milliseconds FROM stendar_connections_observation_status WHERE connection_id = ?',
      [connectionId],
    )
  )[0];

const setStatus = (
  fixture: Fixture,
  connectionId: ConnectionId,
  status: Omit<ObservationStatus, 'connectionId' | 'updatedAt'>,
) =>
  fixture.harness.write((context) => {
    recordObservationStatus(context, {
      access: fixture.harness.access,
      status: { ...status, connectionId, updatedAt: startRecordedAt },
    });
  });

const observedStatus = {
  health: 'healthy',
  lastAttemptAt: startRecordedAt,
  lastSuccessAt: startRecordedAt,
  lastFailureAt: null,
  lastFailureReason: null,
  consecutiveFailures: 0,
  nextRunAtMilliseconds: null,
  refreshRequestedAtMilliseconds: null,
} as const satisfies Omit<ObservationStatus, 'connectionId' | 'updatedAt'>;

const dueAt = (fixture: Fixture, nowMilliseconds: number) =>
  Effect.runPromise(
    fixture.harness.resource.read((context) =>
      Effect.sync(() =>
        listDueObservations(context, { access: fixture.harness.access, nowMilliseconds }),
      ),
    ),
  );

describe('due observations', () => {
  it('a requested refresh is due at once whatever its stamp, even one earlier than the last attempt, and a connection without a request or a next run is not due', async () => {
    await withFixture(async (fixture) => {
      const earlierStamp = await fixture.connect();
      const observedOnly = await fixture.connect();
      await setStatus(fixture, earlierStamp, {
        ...observedStatus,
        refreshRequestedAtMilliseconds: financialStart - 10_000,
      });
      await setStatus(fixture, observedOnly, observedStatus);

      expect(await dueAt(fixture, financialStart)).toEqual([earlierStamp]);
    });
  });

  it('a connection that is not active is never due, even with a requested refresh and a passed next run', async () => {
    await withFixture(async (fixture) => {
      const blocked = await fixture.connect();
      await setStatus(fixture, blocked, {
        ...observedStatus,
        nextRunAtMilliseconds: financialStart,
        refreshRequestedAtMilliseconds: financialStart,
      });
      await fixture.harness.write((context) => {
        blockConnection(context, {
          access: fixture.harness.access,
          connectionId: blocked,
          reason: 'credential_rejected',
          recordedAt: startRecordedAt,
        });
      });

      expect(await dueAt(fixture, financialStart)).toEqual([]);
    });
  });

  it('a refresh requested after an attempt that recorded clock_uncertain waits for the clock retry and is due once next_run_at_milliseconds arrives', async () => {
    await withFixture(async (fixture) => {
      const waiting = await fixture.connect();
      const retryAt = financialStart + OBSERVATION_CLOCK_RETRY_MILLISECONDS;
      await setStatus(fixture, waiting, {
        ...observedStatus,
        lastFailureAt: startRecordedAt,
        lastFailureReason: 'clock_uncertain',
        nextRunAtMilliseconds: retryAt,
        refreshRequestedAtMilliseconds: financialStart,
      });

      expect(await dueAt(fixture, retryAt - 1)).toEqual([]);
      expect(await dueAt(fixture, retryAt)).toEqual([waiting]);
    });
  });

  it('a refresh requested after a clock_uncertain failure that a later attempt superseded is due at once', async () => {
    await withFixture(async (fixture) => {
      const superseded = await fixture.connect();
      await setStatus(fixture, superseded, {
        ...observedStatus,
        lastAttemptAt: new Date(financialStart + 1_000).toISOString(),
        lastFailureAt: startRecordedAt,
        lastFailureReason: 'clock_uncertain',
        refreshRequestedAtMilliseconds: financialStart + 2_000,
      });

      expect(await dueAt(fixture, financialStart)).toEqual([superseded]);
    });
  });
});

const eventually = (assertion: () => Promise<void> | void) =>
  vi.waitFor(assertion, { timeout: 10_000, interval: 2 });

const afterIterations = async (fixture: Fixture, iterations: number) => {
  const target = fixture.fiberReadings() + iterations;
  await eventually(() => {
    expect(fixture.fiberReadings()).toBeGreaterThanOrEqual(target);
  });
};

const readsOf = (fixture: Fixture, connectionId: ConnectionId): number =>
  fixture.readerCalls.filter((entry) => entry === connectionId).length;

let keySequence = 0;
const nextKey = (): string => {
  keySequence += 1;
  return `fiber-key-${String(keySequence)}`;
};

const requestRefresh = async (fixture: Fixture, connectionId: ConnectionId) => {
  const result = await Effect.runPromise(
    fixture.runs.requestRefresh({
      principal: human,
      connectionId,
      idempotencyKey: nextKey(),
      callerRequestId: 'caller-request-refresh',
      operationContractDigest: refreshContractDigest,
    }),
  );
  expect(result.kind).toBe('requested');
};

describe('connections fiber observation runs', () => {
  it('runs every active connection exactly once on its first iteration, with or without a requested refresh, and never reads a blocked connection', async () => {
    await withFixture(async (fixture) => {
      const enrolled = await fixture.connect();
      const observedBefore = await fixture.connect();
      const blocked = await fixture.connect();
      await setStatus(fixture, observedBefore, observedStatus);
      await fixture.harness.write((context) => {
        blockConnection(context, {
          access: fixture.harness.access,
          connectionId: blocked,
          reason: 'credential_rejected',
          recordedAt: startRecordedAt,
        });
      });

      fixture.startFiber();
      await afterIterations(fixture, 5);

      expect([...fixture.readerCalls].sort()).toEqual([enrolled, observedBefore].sort());
      expect((await statusOf(fixture, enrolled))?.health).toBe('healthy');
      expect((await statusOf(fixture, observedBefore))?.health).toBe('healthy');
      expect(readsOf(fixture, blocked)).toBe(0);
    });
  });

  it('after its first iteration observes a connection again only after enrollment or a human refresh, never after a success or a provider failure however much time passes', async () => {
    await withFixture(async (fixture) => {
      const succeeding = await fixture.connect();
      const failing = await fixture.connect();
      fixture.setReader(failing, readerFailure('provider_unreachable'));

      fixture.startFiber();
      await eventually(async () => {
        expect((await statusOf(fixture, failing))?.health).toBe('failing');
      });
      fixture.trustedAfter(7 * 24 * 3_600_000);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, succeeding)).toBe(1);
      expect(readsOf(fixture, failing)).toBe(1);
      expect(await statusOf(fixture, failing)).toMatchObject({
        next_run_at_milliseconds: null,
        refresh_requested_at_milliseconds: null,
      });

      const enrolled = await fixture.connect();
      await eventually(() => {
        expect(readsOf(fixture, enrolled)).toBe(1);
      });
      await requestRefresh(fixture, failing);
      await eventually(() => {
        expect(readsOf(fixture, failing)).toBe(2);
      });
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, succeeding)).toBe(1);
      expect(readsOf(fixture, failing)).toBe(2);
      expect(readsOf(fixture, enrolled)).toBe(1);
    });
  });
});

describe('connections fiber under clock uncertainty', () => {
  it('retries a refresh requested while trusted time is uncertain once per OBSERVATION_CLOCK_RETRY_MILLISECONDS, not on every iteration, and observes it once time is trusted', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      const requestedAt = financialStart + 1_000;
      const firstRetryAt = financialStart + OBSERVATION_CLOCK_RETRY_MILLISECONDS;
      const secondRetryAt = firstRetryAt + OBSERVATION_CLOCK_RETRY_MILLISECONDS;
      fixture.setClock(uncertainAt(financialStart));

      fixture.startFiber();
      await eventually(async () => {
        expect(await statusOf(fixture, connectionId)).toMatchObject({
          last_attempt_at: startRecordedAt,
          last_failure_reason: 'clock_uncertain',
          next_run_at_milliseconds: firstRetryAt,
          refresh_requested_at_milliseconds: null,
        });
      });
      fixture.setClock(uncertainAt(requestedAt));
      await requestRefresh(fixture, connectionId);
      await afterIterations(fixture, 5);

      expect((await statusOf(fixture, connectionId))?.last_attempt_at).toBe(startRecordedAt);

      fixture.setClock(uncertainAt(firstRetryAt - 1));
      await afterIterations(fixture, 5);

      expect((await statusOf(fixture, connectionId))?.last_attempt_at).toBe(startRecordedAt);

      fixture.setClock(uncertainAt(firstRetryAt));
      await eventually(async () => {
        expect(await statusOf(fixture, connectionId)).toMatchObject({
          last_attempt_at: new Date(firstRetryAt).toISOString(),
          next_run_at_milliseconds: secondRetryAt,
          refresh_requested_at_milliseconds: requestedAt,
        });
      });
      await afterIterations(fixture, 5);

      expect((await statusOf(fixture, connectionId))?.last_attempt_at).toBe(
        new Date(firstRetryAt).toISOString(),
      );
      expect(readsOf(fixture, connectionId)).toBe(0);

      fixture.trustedAfter(2 * OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(async () => {
        expect(await statusOf(fixture, connectionId)).toMatchObject({
          health: 'healthy',
          last_attempt_at: new Date(secondRetryAt).toISOString(),
          next_run_at_milliseconds: null,
          refresh_requested_at_milliseconds: null,
        });
      });
      expect(readsOf(fixture, connectionId)).toBe(1);
    });
  });
});

const auditEvents = async (fixture: Fixture) =>
  (
    await fixture.harness.query(
      'SELECT scope, event_type, evidence_json FROM stendar_audit_records ORDER BY ordinal',
    )
  ).map((row) => ({
    scope: row.scope,
    eventType: row.event_type,
    evidence: JSON.parse(String(row.evidence_json)) as Readonly<Record<string, unknown>>,
  }));

const createRequest = async (fixture: Fixture, validityMilliseconds?: number) => {
  const result = await Effect.runPromise(
    fixture.requests.create({
      principal: agent,
      idempotencyKey: nextKey(),
      callerRequestId: 'caller-request-create',
      operationContractDigest: createContractDigest,
      connectorId: exampleConnectorId,
      rail: 'live_rail',
      kind: 'new_connection',
      targetConnectionId: null,
      ...(validityMilliseconds === undefined ? {} : { validityMilliseconds }),
    }),
  );
  if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`);
  return result.request;
};

const claimRequest = async (fixture: Fixture, requestId: string) => {
  const result = await Effect.runPromise(
    fixture.claims.claim({
      principal: human,
      requestId,
      idempotencyKey: nextKey(),
      callerRequestId: 'caller-request-claim',
      operationContractDigest: claimContractDigest,
    }),
  );
  if (result.kind !== 'claimed') throw new Error(`expected claimed, got ${result.kind}`);
  return result.claim;
};

const enrollmentStates = async (fixture: Fixture, requestId: string, claimId: string) => ({
  request: (
    await fixture.harness.query(
      'SELECT state FROM stendar_connections_enrollment_requests WHERE request_id = ?',
      [requestId],
    )
  )[0]?.state,
  claim: (
    await fixture.harness.query(
      'SELECT state FROM stendar_connections_enrollment_claims WHERE claim_id = ?',
      [claimId],
    )
  )[0]?.state,
});

describe('connections fiber enrollment-expiry sweep', () => {
  it('expires an overdue request and an overdue claim, each with its workspace-scoped audit record, only once trusted time has passed their expiry', async () => {
    await withFixture(async (fixture) => {
      const shortLived = await createRequest(fixture, 60_000);
      const claimed = await createRequest(fixture);
      const claim = await claimRequest(fixture, claimed.requestId);
      const auditBefore = (await auditEvents(fixture)).length;
      fixture.setClock(uncertainAt(financialStart + tenMinutes + 1_000));

      fixture.startFiber();
      await afterIterations(fixture, 5);

      expect(await enrollmentStates(fixture, shortLived.requestId, claim.claimId)).toEqual({
        request: 'pending',
        claim: 'active',
      });
      expect((await auditEvents(fixture)).slice(auditBefore)).toEqual([]);

      fixture.trustedAfter(tenMinutes + 1_000);
      await eventually(async () => {
        expect(await enrollmentStates(fixture, shortLived.requestId, claim.claimId)).toEqual({
          request: 'expired',
          claim: 'expired',
        });
      });

      const swept = (await auditEvents(fixture)).slice(auditBefore);
      expect(swept).toHaveLength(2);
      expect(swept).toEqual(
        matching.arrayContaining([
          {
            scope: workspace,
            eventType: CONNECTIONS_AUDIT_EVENTS.requestExpired,
            evidence: matching.objectContaining({ requestId: shortLived.requestId }),
          },
          {
            scope: workspace,
            eventType: CONNECTIONS_AUDIT_EVENTS.claimReleased,
            evidence: matching.objectContaining({ claimId: claim.claimId, state: 'expired' }),
          },
        ]),
      );
      expect(await enrollmentStates(fixture, claimed.requestId, claim.claimId)).toEqual({
        request: 'pending',
        claim: 'expired',
      });
    });
  });
});

const blockingReader = () => {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const script: ReaderScript = (input) =>
    Effect.promise(() => gate).pipe(Effect.andThen(snapshotOf()(input)));
  return { script, release: () => release() };
};

const pause = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });

const balanceRows = (fixture: Fixture) =>
  fixture.harness.query(
    'SELECT asset, provenance_binding_id FROM stendar_books_balance_observations',
  );

describe('connections fiber concurrency and interruption', () => {
  it('never runs one connection twice at the same time: while its run waits on the reader, the fiber starts no other iteration and a concurrent run of that connection settles already_running', async () => {
    await withFixture(async (fixture) => {
      const blocked = await fixture.connect();
      const other = await fixture.connect();
      const reader = blockingReader();
      fixture.setReader(blocked, reader.script);

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, blocked)).toBe(1);
      });
      const readingsWhileBlocked = fixture.fiberReadings();
      await pause(20 * idlePollMilliseconds);

      expect(fixture.fiberReadings()).toBe(readingsWhileBlocked);
      expect(await Effect.runPromise(fixture.runs.runOnce({ connectionId: blocked }))).toEqual({
        kind: 'already_running',
      });
      expect(readsOf(fixture, blocked)).toBe(1);

      reader.release();
      await eventually(async () => {
        expect((await statusOf(fixture, blocked))?.health).toBe('healthy');
        expect((await statusOf(fixture, other))?.health).toBe('healthy');
      });
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, blocked)).toBe(1);
      expect(readsOf(fixture, other)).toBe(1);
    });
  });

  it('interrupting the fiber while a reader call is blocked ends it before the reader returns, and that run writes no status, balance or audit record afterwards', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      const reader = blockingReader();
      fixture.setReader(connectionId, reader.script);
      const fiber = fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(1);
      });
      const statusBefore = await statusOf(fixture, connectionId);
      const auditBefore = await auditEvents(fixture);

      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      reader.release();
      await pause(20 * idlePollMilliseconds);

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(await statusOf(fixture, connectionId)).toEqual(statusBefore);
      expect(await balanceRows(fixture)).toEqual([]);
      expect(await auditEvents(fixture)).toEqual(auditBefore);
    });
  });
});

const runFailureMessage = 'connections fiber observation run failed';

const runFailureLog = (level: string, connectionId: ConnectionId, error: string): LogEntry => ({
  level,
  message: runFailureMessage,
  annotations: { connectionId, error },
});

const injectStorageFault = (
  fixture: Fixture,
  fault: { readonly trigger: string; readonly table: string; readonly when: string },
) =>
  fixture.harness.execute(
    `CREATE TRIGGER ${fault.trigger} BEFORE UPDATE ON ${fault.table} WHEN ${fault.when} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
  );

describe('connections fiber failures', () => {
  it('holds a connection whose run failed with BooksPublicationInputError back for OBSERVATION_CLOCK_RETRY_MILLISECONDS with its refresh request still set, then retries it, logging each failure at error level with only the connection id and the error', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      fixture.setReader(
        connectionId,
        snapshotOf([
          ['USDC', '1'],
          ['USDC', '2'],
        ]),
      );
      const unchangedStatus = {
        health: 'unobserved',
        last_attempt_at: null,
        refresh_requested_at_milliseconds: financialStart,
      };

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(1);
      });
      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, connectionId)).toBe(1);
      expect(await statusOf(fixture, connectionId)).toMatchObject(unchangedStatus);

      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(2);
      });
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, connectionId)).toBe(2);
      expect(await statusOf(fixture, connectionId)).toMatchObject(unchangedStatus);
      expect(await balanceRows(fixture)).toEqual([]);
      expect(fixture.logs).toEqual([
        runFailureLog('error', connectionId, 'BooksPublicationInputError'),
        runFailureLog('error', connectionId, 'BooksPublicationInputError'),
      ]);
    });
  });

  it('logs a defect in one connection run at error level, still observes the other connection, and holds the failing connection back for OBSERVATION_CLOCK_RETRY_MILLISECONDS with its refresh request still set', async () => {
    await withFixture(async (fixture) => {
      const unread = await fixture.connect({ connectorId: 'unread-exchange' });
      const read = await fixture.connect();
      const defectLogs = () =>
        fixture.logs.filter((entry) => entry.annotations.connectionId === unread);

      fixture.startFiber();
      await eventually(async () => {
        expect((await statusOf(fixture, read))?.health).toBe('healthy');
        expect(defectLogs()).toHaveLength(1);
      });
      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(defectLogs()).toHaveLength(1);

      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(() => {
        expect(defectLogs()).toHaveLength(2);
      });

      expect(fixture.logs).toEqual([
        runFailureLog('error', unread, 'TypeError'),
        runFailureLog('error', unread, 'TypeError'),
      ]);
      expect((await statusOf(fixture, unread))?.refresh_requested_at_milliseconds).toBe(
        financialStart,
      );
      expect(readsOf(fixture, read)).toBe(1);
    });
  });

  it('retries a connection whose run failed with a storage error at the next poll without holding it back, logging each failure at warning level, and observes it once storage recovers', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      await injectStorageFault(fixture, {
        trigger: 'fiber_status_fault',
        table: 'stendar_connections_observation_status',
        when: `NEW.connection_id = '${connectionId}'`,
      });

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBeGreaterThanOrEqual(3);
      });

      expect((await statusOf(fixture, connectionId))?.refresh_requested_at_milliseconds).toBe(
        financialStart,
      );
      expect(new Set(fixture.logs.map((entry) => JSON.stringify(entry)))).toEqual(
        new Set([JSON.stringify(runFailureLog('warn', connectionId, 'StorageTransactionError'))]),
      );

      await fixture.harness.execute('DROP TRIGGER fiber_status_fault');
      await eventually(async () => {
        expect(await statusOf(fixture, connectionId)).toMatchObject({
          health: 'healthy',
          refresh_requested_at_milliseconds: null,
        });
      });
    });
  });

  it('retries a startup run that failed with a storage error at the next poll although the connection has no requested refresh, until it completes', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      await injectStorageFault(fixture, {
        trigger: 'fiber_startup_status_fault',
        table: 'stendar_connections_observation_status',
        when: `NEW.connection_id = '${connectionId}'`,
      });
      const completedAt = fixture.trustedAfter(1_000).recordedAt;

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBeGreaterThanOrEqual(3);
      });
      await fixture.harness.execute('DROP TRIGGER fiber_startup_status_fault');
      await eventually(async () => {
        expect((await statusOf(fixture, connectionId))?.last_attempt_at).toBe(completedAt);
      });
      const readsWhenCompleted = readsOf(fixture, connectionId);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, connectionId)).toBe(readsWhenCompleted);
    });
  });

  it('holds back a startup run that failed with a defect for OBSERVATION_CLOCK_RETRY_MILLISECONDS and then retries it although the connection has no requested refresh', async () => {
    await withFixture(async (fixture) => {
      const unread = await fixture.connect({ connectorId: 'unread-exchange' });
      await setStatus(fixture, unread, observedStatus);

      fixture.startFiber();
      await eventually(() => {
        expect(fixture.logs).toHaveLength(1);
      });
      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(fixture.logs).toHaveLength(1);

      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(() => {
        expect(fixture.logs).toEqual([
          runFailureLog('error', unread, 'TypeError'),
          runFailureLog('error', unread, 'TypeError'),
        ]);
      });
    });
  });

  it('logs a failed expiry sweep at warning level while the other sweep and the due observations still run', async () => {
    await withFixture(async (fixture) => {
      const shortLived = await createRequest(fixture, 60_000);
      const claimed = await createRequest(fixture);
      const claim = await claimRequest(fixture, claimed.requestId);
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      await injectStorageFault(fixture, {
        trigger: 'fiber_request_fault',
        table: 'stendar_connections_enrollment_requests',
        when: `NEW.request_id = '${shortLived.requestId}'`,
      });
      fixture.startFiber();
      await afterIterations(fixture, 2);

      fixture.trustedAfter(tenMinutes + 1_000);
      await requestRefresh(fixture, connectionId);
      await eventually(async () => {
        expect(readsOf(fixture, connectionId)).toBe(2);
        expect(await enrollmentStates(fixture, shortLived.requestId, claim.claimId)).toEqual({
          request: 'pending',
          claim: 'expired',
        });
      });

      expect(fixture.logs).toContainEqual({
        level: 'warn',
        message: 'connections fiber expiry sweep failed',
        annotations: { sweep: 'enrollment_requests', error: 'StorageTransactionError' },
      });
    });
  });

  it('logs a failed startup listing at warning level and lists every active connection again on the next iteration', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      await fixture.harness.execute(
        'ALTER TABLE stendar_connections_records RENAME TO stendar_connections_records_unavailable',
      );

      fixture.startFiber();
      await afterIterations(fixture, 3);

      expect(readsOf(fixture, connectionId)).toBe(0);
      expect(fixture.logs[0]).toEqual({
        level: 'warn',
        message: 'connections fiber iteration failed',
        annotations: { error: 'StorageTransactionError' },
      });

      await fixture.harness.execute(
        'ALTER TABLE stendar_connections_records_unavailable RENAME TO stendar_connections_records',
      );
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(1);
      });
    });
  });
});

const duplicateBalances = snapshotOf([
  ['USDC', '1'],
  ['USDC', '2'],
]);

const sortedConnections = async (
  fixture: Fixture,
): Promise<readonly [ConnectionId, ConnectionId]> => {
  const [first, second] = [await fixture.connect(), await fixture.connect()].sort();
  if (first === undefined || second === undefined) throw new Error('expected two connections');
  return [first, second];
};

const startOwnFiber = (fixture: Fixture, reading: () => Effect.Effect<ConnectionsTrustedNow>) => {
  const logs: LogEntry[] = [];
  let readings = 0;
  const recorder = Logger.make(({ logLevel, message, fiber }) => {
    logs.push({
      level: String(logLevel).toLowerCase(),
      message: (Array.isArray(message) ? message : [message]).map(String).join(' '),
      annotations: { ...fiber.getRef(References.CurrentLogAnnotations) },
    });
  });
  const fiber = Effect.runFork(
    makeConnectionsFiber({
      resource: fixture.harness.resource,
      access: fixture.harness.access,
      trustedTime: () =>
        Effect.suspend(() => {
          readings += 1;
          return reading();
        }),
      runs: fixture.runs,
      requests: fixture.requests,
      claims: fixture.claims,
      secretEffects: fixture.secretEffects,
      idlePollMilliseconds,
    }).pipe(Effect.provide(Logger.layer([recorder]))),
  );
  const afterOwnIterations = async (iterations: number) => {
    const target = readings + iterations;
    await eventually(() => {
      expect(readings).toBeGreaterThanOrEqual(target);
    });
  };
  return { logs, afterOwnIterations, stop: () => Effect.runPromise(Fiber.interrupt(fiber)) };
};

describe('connections fiber hold clock', () => {
  it('pauses a hold that started on trusted time while time is uncertain, so a wall clock behind trusted time records clock_uncertain without a provider read, and applies it again on trusted time until OBSERVATION_CLOCK_RETRY_MILLISECONDS after the failure', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      fixture.setReader(connectionId, duplicateBalances);
      const lagging = uncertainAt(
        financialStart + OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1 - tenMinutes,
      );

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(1);
      });
      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, connectionId)).toBe(1);

      fixture.setClock(lagging);
      await eventually(async () => {
        expect(await statusOf(fixture, connectionId)).toMatchObject({
          last_attempt_at: lagging.recordedAt,
          last_failure_reason: 'clock_uncertain',
          refresh_requested_at_milliseconds: financialStart,
        });
      });
      expect(readsOf(fixture, connectionId)).toBe(1);

      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, connectionId)).toBe(1);

      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(2);
      });
    });
  });

  it('holds a connection whose hold started on wall time for OBSERVATION_CLOCK_RETRY_MILLISECONDS of wall time, retries it then, and ends its next wall-time hold as soon as trusted time returns', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      fixture.setReader(connectionId, duplicateBalances);
      let fiberNow: ConnectionsTrustedNow = uncertainAt(financialStart);
      const own = startOwnFiber(fixture, () => Effect.sync(() => fiberNow));
      try {
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(1);
        });
        fiberNow = uncertainAt(financialStart + OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(1);

        fiberNow = uncertainAt(financialStart + OBSERVATION_CLOCK_RETRY_MILLISECONDS);
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(2);
        });
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(2);

        fiberNow = trustedAt(financialStart + 1);
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(3);
        });
      } finally {
        await own.stop();
      }
    });
  });

  it('starts the hold from the trusted iteration reading when the time read at the failure is uncertain, so the connection stays held on trusted time until OBSERVATION_CLOCK_RETRY_MILLISECONDS after the iteration reading', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      let fiberNow: ConnectionsTrustedNow = trustedAt(financialStart);
      let nextReading: ConnectionsTrustedNow | null = null;
      fixture.setReader(connectionId, (input) => {
        nextReading = uncertainAt(financialStart - tenMinutes);
        return duplicateBalances(input);
      });
      const own = startOwnFiber(fixture, () =>
        Effect.sync(() => {
          const reading = nextReading ?? fiberNow;
          nextReading = null;
          return reading;
        }),
      );
      const advance = (milliseconds: number) => {
        fiberNow = fixture.trustedAfter(milliseconds);
      };
      try {
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(1);
        });
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(2);
        });
      } finally {
        await own.stop();
      }
    });
  });

  it('starts the hold from the trusted time read at the failure when the iteration reading was uncertain, so the hold does not end when trusted time is seen again', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      let fiberNow: ConnectionsTrustedNow = uncertainAt(financialStart);
      fixture.setReader(connectionId, (input) => {
        fiberNow = trustedAt(financialStart);
        return duplicateBalances(input);
      });
      const own = startOwnFiber(fixture, () => Effect.sync(() => fiberNow));
      const advance = (milliseconds: number) => {
        fiberNow = fixture.trustedAfter(milliseconds);
      };
      try {
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(1);
        });
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, connectionId)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
        await eventually(() => {
          expect(readsOf(fixture, connectionId)).toBe(2);
        });
      } finally {
        await own.stop();
      }
    });
  });

  it('times a hold from the failure, not from the start of the iteration, when an earlier run in the same iteration took trusted time forward', async () => {
    await withFixture(async (fixture) => {
      const [slow, failing] = await sortedConnections(fixture);
      const failedAt = OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1;
      fixture.setReader(slow, (input) => {
        fixture.setClock(trustedAt(financialStart + failedAt));
        return snapshotOf()(input);
      });
      fixture.setReader(failing, duplicateBalances);

      fixture.startFiber();
      await eventually(() => {
        expect(readsOf(fixture, failing)).toBe(1);
      });
      fixture.trustedAfter(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, failing)).toBe(1);

      fixture.trustedAfter(failedAt + OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
      await afterIterations(fixture, 5);

      expect(readsOf(fixture, failing)).toBe(1);

      fixture.trustedAfter(failedAt + OBSERVATION_CLOCK_RETRY_MILLISECONDS);
      await eventually(() => {
        expect(readsOf(fixture, failing)).toBe(2);
      });
      expect(readsOf(fixture, slow)).toBe(1);
    });
  });

  it('when the time read at a failure dies, holds the connection from the iteration reading, logs the failed read at error level and still runs the next connection in that iteration', async () => {
    await withFixture(async (fixture) => {
      const [failing, next] = await sortedConnections(fixture);
      let fiberNow: ConnectionsTrustedNow = trustedAt(financialStart);
      let dyingReadings = 0;
      fixture.setReader(failing, (input) => {
        if (readsOf(fixture, failing) === 1) dyingReadings = 1;
        return duplicateBalances(input);
      });
      const own = startOwnFiber(fixture, () => {
        if (dyingReadings === 0) return Effect.sync(() => fiberNow);
        dyingReadings -= 1;
        return Effect.die(new RangeError('the clock double died'));
      });
      const advance = (milliseconds: number) => {
        fiberNow = fixture.trustedAfter(milliseconds);
      };
      try {
        await eventually(async () => {
          expect((await statusOf(fixture, next))?.health).toBe('healthy');
          expect(own.logs).toHaveLength(2);
        });

        expect(own.logs).toEqual([
          runFailureLog('error', failing, 'BooksPublicationInputError'),
          {
            level: 'error',
            message: 'connections fiber hold time read failed',
            annotations: { connectionId: failing, error: 'RangeError' },
          },
        ]);
        expect(readsOf(fixture, next)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS - 1);
        await own.afterOwnIterations(5);

        expect(readsOf(fixture, failing)).toBe(1);

        advance(OBSERVATION_CLOCK_RETRY_MILLISECONDS);
        await eventually(() => {
          expect(readsOf(fixture, failing)).toBe(2);
        });
        expect(own.logs).toHaveLength(3);
      } finally {
        await own.stop();
      }
    });
  });
});

const stuckDeletion = async (fixture: Fixture) => {
  const connectionId = await fixture.connect();
  const [record] = await fixture.harness.query(
    'SELECT credential_handle FROM stendar_connections_records WHERE connection_id = ?',
    [connectionId],
  );
  const handle = CredentialHandleSchema.parse(record?.credential_handle);
  const secretEffectId = generateSecretEffectId();
  await fixture.harness.write((context) => {
    disconnectConnection(context, {
      access: fixture.harness.access,
      connectionId,
      openActions: noOpenActions(context),
      recordedAt: startRecordedAt,
    });
    recordSecretEffectIntent(context, {
      access: fixture.harness.access,
      secretEffectId,
      workspaceId: workspace,
      kind: 'delete',
      credentialHandle: handle,
      requestId: null,
      connectionId,
      recordedAt: startRecordedAt,
    });
  });
  fixture.sweepCustody.listed.add(handle);
  return { connectionId, handle, secretEffectId };
};

const secretEffectStateOf = async (fixture: Fixture, secretEffectId: string) =>
  (
    await fixture.harness.query(
      'SELECT state FROM stendar_connections_secret_effects WHERE secret_effect_id = ?',
      [secretEffectId],
    )
  )[0]?.state;

describe('connections fiber secret-effect sweep', () => {
  it('sweeps a deletion that custody keeps refusing once per fifteen minutes of fiber time, never on its first iteration, whether or not time is trusted', async () => {
    await withFixture(async (fixture) => {
      const stuck = await stuckDeletion(fixture);
      fixture.sweepCustody.unavailable = true;

      fixture.startFiber();
      await afterIterations(fixture, 5);

      expect(fixture.sweepCustody.deleteCalls).toEqual([]);

      fixture.setClock(uncertainAt(financialStart + fifteenMinutes - 1));
      await afterIterations(fixture, 5);

      expect(fixture.sweepCustody.deleteCalls).toEqual([]);

      fixture.setClock(uncertainAt(financialStart + fifteenMinutes));
      await eventually(() => {
        expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle]);
      });
      await afterIterations(fixture, 5);

      expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle]);

      fixture.trustedAfter(2 * fifteenMinutes - 1);
      await afterIterations(fixture, 5);

      expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle]);

      fixture.trustedAfter(2 * fifteenMinutes);
      await eventually(() => {
        expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle, stuck.handle]);
      });
    });
  });

  it('restarts the fifteen minutes from a wall clock that stepped back, so the next sweep comes fifteen minutes after the step and not once the clock regains its earlier reading', async () => {
    await withFixture(async (fixture) => {
      const stuck = await stuckDeletion(fixture);
      fixture.sweepCustody.unavailable = true;
      const steppedBack = financialStart - 60 * 60_000;

      fixture.startFiber();
      await afterIterations(fixture, 5);
      fixture.setClock(uncertainAt(steppedBack));
      await afterIterations(fixture, 5);
      fixture.setClock(uncertainAt(steppedBack + fifteenMinutes - 1));
      await afterIterations(fixture, 5);

      expect(fixture.sweepCustody.deleteCalls).toEqual([]);

      fixture.setClock(uncertainAt(steppedBack + fifteenMinutes));
      await eventually(() => {
        expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle]);
      });
    });
  });

  it('logs a failed sweep at warning level without failing the iteration, so the due observations still run, and waits fifteen minutes before sweeping again', async () => {
    await withFixture(async (fixture) => {
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      fixture.startFiber();
      await afterIterations(fixture, 2);
      await fixture.harness.execute(
        'ALTER TABLE stendar_connections_secret_effects RENAME TO stendar_connections_secret_effects_unavailable',
      );

      fixture.trustedAfter(fifteenMinutes);
      await requestRefresh(fixture, connectionId);
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(2);
      });
      await afterIterations(fixture, 5);

      const sweepFailure = {
        level: 'warn',
        message: 'connections fiber secret effect sweep failed',
        annotations: { sweep: 'secret_effects', error: 'StorageTransactionError' },
      };
      expect(fixture.logs).toEqual([sweepFailure]);

      fixture.trustedAfter(2 * fifteenMinutes - 1);
      await afterIterations(fixture, 5);

      expect(fixture.logs).toEqual([sweepFailure]);

      fixture.trustedAfter(2 * fifteenMinutes);
      await eventually(() => {
        expect(fixture.logs).toEqual([sweepFailure, sweepFailure]);
      });
    });
  });

  it('logs a defect in a sweep removal at error level with only the sweep and error identifiers and keeps running, so the due observations still run', async () => {
    await withFixture(async (fixture) => {
      const stuck = await stuckDeletion(fixture);
      const connectionId = await fixture.connect();
      await setStatus(fixture, connectionId, observedStatus);
      fixture.sweepCustody.deleteDefect = new TypeError('injected custody defect');
      fixture.startFiber();
      await afterIterations(fixture, 2);

      fixture.trustedAfter(fifteenMinutes);
      await requestRefresh(fixture, connectionId);
      await eventually(() => {
        expect(readsOf(fixture, connectionId)).toBe(2);
      });

      expect(fixture.sweepCustody.deleteCalls).toEqual([stuck.handle]);
      expect(fixture.logs).toEqual([
        {
          level: 'error',
          message: 'connections fiber secret effect sweep failed',
          annotations: { sweep: 'secret_effects', error: 'TypeError' },
        },
      ]);
      expect(await secretEffectStateOf(fixture, stuck.secretEffectId)).toBe('intended');
    });
  });

  it('logs a sweep whose custody listing fails at error level with only the sweep and error identifiers, deletes nothing, and keeps the deletion intended for the next sweep', async () => {
    await withFixture(async (fixture) => {
      const stuck = await stuckDeletion(fixture);
      fixture.sweepCustody.listUnavailable = true;
      fixture.startFiber({ secretEffectSweepMilliseconds: 60_000 });
      await afterIterations(fixture, 2);

      fixture.trustedAfter(60_000);
      await eventually(() => {
        expect(fixture.logs).toHaveLength(1);
      });

      expect(fixture.logs).toEqual([
        {
          level: 'error',
          message: 'connections fiber secret effect sweep failed',
          annotations: { sweep: 'secret_effects', error: 'ResourceUnavailable' },
        },
      ]);
      expect(fixture.sweepCustody.deleteCalls).toEqual([]);
      expect(await secretEffectStateOf(fixture, stuck.secretEffectId)).toBe('intended');
    });
  });
});
