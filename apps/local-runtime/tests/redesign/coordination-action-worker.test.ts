import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonLogs } from './daemon-logs.js';
import { matching } from '../../../../tests/matchers.js';
import {
  ExecutionUncertain,
  type ActionCoverage,
  type ActionScopedAccess,
  type EffectExecutionPort,
  type ExecutionPortCatalog,
  type ExecutionPortResolution,
  type LookupResult,
  type PreparationResult,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  createActionRecord,
  readEvidenceForAction,
  recordCancellationRequest,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import type { LiveControlFactsReader } from '@stendar/control/authority/capability-controls';
import { capacityTotals } from '@stendar/control/authority/reservations/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
  type StandingAuthorizationDocument,
} from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { parseDecimal } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  ACTION_WORKER_IDLE_POLL_MILLISECONDS,
  makeActionWorker,
  type ActionWorkerInput,
} from '@stendar/control/coordination/action-worker';
import { makeCancellationAttempt } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import {
  ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
  makeInFlightPortCalls,
  makeOutcomeRecording,
  type InFlightPortCalls,
} from '@stendar/control/coordination/outcome-recording';
import { makeRestartHoldPrograms } from '@stendar/control/coordination/owner-programs';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import { makeRestartClassification } from '@stendar/control/coordination/restart-classification';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import { runtimeInstanceId, type TransactionContext } from '@stendar/control/resources';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
} from '@stendar/feature-exchange';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { holdWaitingWork } from '../../../../control/tests/support/emergency-stop-fixtures.js';
import {
  damageStopFacts,
  moveAfterStopCheck,
  restrictionsTable,
} from '../../../../control/tests/support/stop-check.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const bindingId = 'verification-venue';
const posture = 'verification_fixture';

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'a'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose', 'actions:cancel'],
});

const tenAtOne = ExchangeEnvelopeV2Schema.parse({
  schemaVersion: 2,
  workspaceId: 'default',
  accountId: 'venue-account-1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.04',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: {
    bindingId,
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: null,
  },
  executionPosture: posture,
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: iso(financialStart + 900_000),
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
});

const dependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

type Fence = Omit<ActionWorkerInput, 'activatedAt'>;

const prepareWorld = async (harness: FinancialHarness): Promise<Fence> => {
  await harness.write((context) => {
    for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, definition.createStatement);
    }
  });
  return activate(harness, workerInstance);
};

const activate = (harness: FinancialHarness, instanceId: string): Promise<Fence> =>
  harness.write((context) => ({
    instanceId,
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(harness),
      instanceId,
      recordedAt: iso(harness.readings.wallClockMilliseconds),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(instanceId),
      recordedAt: iso(harness.readings.wallClockMilliseconds),
    }),
  }));

const createGrant = async (
  harness: FinancialHarness,
  uncertainty: StandingAuthorizationDocument['uncertainty'] = { kind: 'none' },
  limits = { notional: '100', count: 10 },
): Promise<string> => {
  const requestId = controlChangeRequestId(`ccr_${'1'.repeat(32)}`);
  await harness.write((context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: requestId,
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'financial_authority',
        proposal: {
          kind: 'create_standing_authorization',
          document: StandingAuthorizationDocumentSchema.parse({
            subject: { principalKind: 'agent', principalId: 'agent-1' },
            workspaceId: 'default',
            effectType: 'exchange',
            accounts: { kind: 'list', values: ['venue-account-1'] },
            instruments: { kind: 'list', values: ['VTK-USD'] },
            sides: { kind: 'any' },
            executionPostures: { kind: 'list', values: [posture] },
            executionBindings: { kind: 'any' },
            perActionNotional: { kind: 'bounded', amount: '20' },
            rollingNotional: { kind: 'bounded', amount: limits.notional, windowMilliseconds: day },
            rollingCount: { kind: 'bounded', count: limits.count, windowMilliseconds: day },
            expiry: { kind: 'no_expiry' },
            composition: { kind: 'standalone_only' },
            uncertainty,
          }),
        },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-grant-1',
        assignment: null,
      },
    }),
  );
  const rows = await harness.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [requestId],
  );
  return String(rows[0]?.id);
};

const grantCoverage = (id: string): ActionCoverage => ({
  kind: 'standing_authorization',
  standingAuthorizationId: id,
  standingAuthorizationVersion: 1,
});

interface ScheduledAction {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
}

const createExchange = async (
  harness: FinancialHarness,
  input: {
    readonly caller: string;
    readonly createdAt?: number;
    readonly initial: Parameters<typeof createActionRecord>[1]['initial'];
  },
): Promise<ScheduledAction> => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope: tenAtOne,
        digest: exchangePlanDigestV2(tenAtOne),
        effectFacts: exchangeEffectFactsV2(tenAtOne),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: tenAtOne.validUntil,
      },
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const action = await harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: input.caller,
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: input.initial,
      recordedAt: iso(input.createdAt ?? financialStart),
    }),
  );
  return { action, plan: stored.plan };
};

const scheduleExchange = (
  harness: FinancialHarness,
  input: { readonly grant: string; readonly caller: string; readonly createdAt?: number },
): Promise<ScheduledAction> =>
  createExchange(harness, {
    caller: input.caller,
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
    initial: {
      state: 'scheduled',
      terminalCause: null,
      pendingReason: null,
      coverage: grantCoverage(input.grant),
    },
  });

const exchangeAwaitingApproval = (harness: FinancialHarness, caller: string) =>
  createExchange(harness, {
    caller,
    initial: {
      state: 'awaiting_approval',
      terminalCause: null,
      pendingReason: null,
      coverage: { kind: 'human_approval' },
    },
  });

const approveExchange = async (
  harness: FinancialHarness,
  input: { readonly caller: string; readonly approvalValidity: ActionRow['approvalValidity'] },
) => {
  const { action } = await exchangeAwaitingApproval(harness, input.caller);
  return harness.write((context) =>
    moveAfterStopCheck(context, {
      access: harness.access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        approvalValidity: input.approvalValidity,
      },
      recordedAt: iso(financialStart),
    }),
  );
};

const eraseApprovalValidity = (harness: FinancialHarness, actionId: string) =>
  harness.execute(
    'UPDATE stendar_actions_records SET approval_valid_until = NULL, approval_no_expiry = 0 WHERE id = ?',
    [actionId],
  );

const item = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  sourceSequence: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: iso(financialStart + sourceSequence * 1_000),
    executionPosture: posture,
  });

const orderRef = (actionId: string) => `order-${actionId}`;

const rejected = (actionId: string) => [
  item('submission_rejected', 1, { correlationId: actionId, reason: 'insufficient_balance' }),
];

const fullFill = (actionId: string) => [
  item('submission_accepted', 1, { orderRef: orderRef(actionId), correlationId: actionId }),
  item('fill', 2, {
    orderRef: orderRef(actionId),
    fillRef: `${orderRef(actionId)}-f1`,
    quantity: '10',
    price: '1',
    fee: '0.01',
    feeAsset: 'USD',
  }),
  item('order_status', 3, {
    orderRef: orderRef(actionId),
    status: 'filled',
    filledQuantity: '10',
    remainingQuantity: '0',
  }),
];

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

interface PortScript {
  readonly prepare?: (plan: StoredPlan) => Effect.Effect<PreparationResult>;
  readonly submit?: (access: ActionScopedAccess) => Submission;
  readonly lookup?: LookupResult;
}

type ScopedCall = Pick<ActionScopedAccess, 'actionId' | 'bindingId' | 'correlationId'>;

interface RecordingPort {
  readonly port: EffectExecutionPort;
  readonly prepares: { readonly planId: string; readonly bindingId: string }[];
  readonly submits: ScopedCall[];
  readonly cancels: ScopedCall[];
}

const scopedCall = (access: ActionScopedAccess): ScopedCall => ({
  actionId: access.actionId,
  bindingId: access.bindingId,
  correlationId: access.correlationId,
});

const recordingPort = (script: PortScript = {}): RecordingPort => {
  const prepares: RecordingPort['prepares'] = [];
  const submits: RecordingPort['submits'] = [];
  const cancels: RecordingPort['cancels'] = [];
  return {
    prepares,
    submits,
    cancels,
    port: {
      effectType: 'exchange',
      bindingId,
      prepare: (plan: StoredPlan, access: ReadOnlyAccess) =>
        Effect.suspend(() => {
          prepares.push({ planId: plan.id, bindingId: access.bindingId });
          return script.prepare?.(plan) ?? Effect.succeed<PreparationResult>({ kind: 'ready' });
        }),
      submit: (_plan, access) =>
        Effect.suspend(() => {
          submits.push(scopedCall(access));
          return script.submit?.(access) ?? Effect.succeed(fullFill(access.actionId));
        }),
      cancel: (_plan, access) =>
        Effect.sync(() => {
          cancels.push(scopedCall(access));
          return [item('cancellation_pending', 4, {})];
        }),
      lookup: () =>
        script.lookup === undefined
          ? Effect.die(new Error('the action worker never looks up'))
          : Effect.succeed(script.lookup),
      observe: () => Effect.die(new Error('the action worker never observes')),
      interpret: (plan, evidence) =>
        interpretExchangeEvidence({
          plan,
          envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
          evidence,
          facts: { ordering: 'source_sequence', maximumFillsPerOrder: 10 },
        }),
    },
  };
};

const actionWorker = (
  harness: FinancialHarness,
  port: EffectExecutionPort,
  inFlight: InFlightPortCalls = makeInFlightPortCalls(),
  portCatalog?: ExecutionPortCatalog,
  liveControls?: { readonly factsFor: LiveControlFactsReader },
) => {
  const base = dependencies(harness);
  const controls = liveControls === undefined ? {} : { liveControls };
  const execution = {
    ...base,
    ports: [port],
    ...(portCatalog === undefined ? {} : { portCatalog }),
  };
  const { commitOutcome } = makeOutcomeRecording(execution);
  return makeActionWorker({
    ...execution,
    inFlight,
    executionStart: makeExecutionStart({
      ...base,
      ...controls,
      materialBuilders: {},
      runtimeInstanceId: 'runtime-action-worker',
    }),
    commitment: makeCommitment({ ...base, ...controls }),
    commitOutcome,
    cancellationAttempt: makeCancellationAttempt({ ...execution, inFlight, commitOutcome }),
  });
};

const workerInput = (fence: Fence, activatedAt = financialStart): ActionWorkerInput => ({
  ...fence,
  activatedAt: iso(activatedAt),
});

const reconcileOnce = (
  harness: FinancialHarness,
  port: EffectExecutionPort,
  fence: Fence,
  inFlight: InFlightPortCalls = makeInFlightPortCalls(),
  portCatalog?: ExecutionPortCatalog,
) => {
  const base = {
    ...dependencies(harness),
    ports: [port],
    ...(portCatalog === undefined ? {} : { portCatalog }),
  };
  return Effect.runPromise(
    makeReconciliation({
      ...base,
      inFlight,
      commitOutcome: makeOutcomeRecording(base).commitOutcome,
    }).reconcileOnce({ executionGeneration: fence.executionGeneration }),
  );
};

const runPass = (harness: FinancialHarness, port: EffectExecutionPort, fence: Fence) =>
  Effect.runPromise(actionWorker(harness, port).runActionWorkerPass(workerInput(fence)));

const executingWithOpenCancellation = async (
  harness: FinancialHarness,
  input: { readonly fence: Fence; readonly grant: string; readonly port: EffectExecutionPort },
): Promise<string> => {
  const base = dependencies(harness);
  const { action } = await scheduleExchange(harness, {
    grant: input.grant,
    caller: 'caller-executing',
    createdAt: financialStart - 90_000,
  });
  const actionId = action.record.id;
  const start = await Effect.runPromise(
    makeExecutionStart({
      ...base,
      materialBuilders: {},
      runtimeInstanceId: 'runtime-action-worker',
    }).startExecution({ ...workerInput(input.fence), actionId }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  const committed = await Effect.runPromise(
    makeCommitment(base).commitAttempt({ actionId, claim: start.claim, bindingId }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  const working = await Effect.runPromise(
    makeOutcomeRecording({ ...base, ports: [input.port] }).commitOutcome({
      actionId,
      attemptId: committed.attempt.id,
      evidence: [
        item('submission_accepted', 1, { orderRef: orderRef(actionId), correlationId: actionId }),
      ],
      uncertain: false,
      executionGeneration: input.fence.executionGeneration,
    }),
  );
  if (working.kind !== 'recorded') throw new Error(`expected a working outcome ${working.kind}`);
  const requested = await harness.write((context) =>
    recordCancellationRequest(context, {
      access: harness.access,
      actionId,
      requester: agent,
      callerRequestId: 'caller-cancel-1',
      recordedAt: iso(financialStart),
    }),
  );
  if (requested.kind !== 'after_attempt') throw new Error(`expected a request ${requested.kind}`);
  return actionId;
};

const holdUnstartedWork = async (harness: FinancialHarness) => {
  const held = await Effect.runPromise(
    makeRestartHoldPrograms(dependencies(harness)).set({
      humanId: enrolledHuman,
      held: true,
      expectedVersion: 0,
    }),
  );
  if (held.kind !== 'set') throw new Error(`expected the restart hold to be set ${held.kind}`);
};

const trustCurrentTime = (harness: FinancialHarness) =>
  harness.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
  );

const setClockBehindLastTrusted = (harness: FinancialHarness) => {
  harness.readings.wallClockMilliseconds = financialStart - 600_000;
  harness.readings.monotonicMilliseconds = financialStart + 1_000;
};

const setClockTrusted = (harness: FinancialHarness) => {
  harness.readings.wallClockMilliseconds = financialStart;
  harness.readings.monotonicMilliseconds = financialStart;
};

const loseOutcomeToStorage = (harness: FinancialHarness): Submission =>
  Effect.promise(() =>
    harness.execute(
      "CREATE TRIGGER inject_outcome_fault BEFORE UPDATE ON stendar_actions_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    ),
  ).pipe(Effect.andThen(Effect.fail(new ExecutionUncertain({ reason: 'lost' }))));

const inconclusive = { kind: 'not_found', acceptanceClosed: false } satisfies LookupResult;

const absentFromVenue = { kind: 'not_found', acceptanceClosed: true } satisfies LookupResult;

const settle = Effect.gen(function* () {
  for (let round = 0; round < 5; round += 1) {
    yield* Effect.promise(
      () =>
        new Promise((resolve) => {
          setImmediate(resolve);
        }),
    );
  }
});

const withTestClock = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(program, TestClock.layer()));

interface LoggedWarning {
  readonly message: string;
  readonly actionId: unknown;
  readonly error: unknown;
  readonly errorCause: unknown;
}

const capturingWarnings = async <A, E>(program: Effect.Effect<A, E>) => {
  const logs = daemonLogs();
  const value = await Effect.runPromise(program.pipe(Effect.provide(logs.layer)));
  const warnings: LoggedWarning[] = logs.entries
    .filter((entry) => entry.level === 'warn')
    .map(({ message, context }) => ({
      message,
      actionId: context.actionId,
      error: context.error,
      errorCause: context.errorCause,
    }));
  return { value, warnings };
};

const signalled = <A, E>(
  signal: Deferred.Deferred<void>,
  then: Effect.Effect<A, E>,
): Effect.Effect<A, E> => Effect.andThen(Deferred.succeed(signal, undefined), then);

const actionState = async (harness: FinancialHarness, actionId: string) =>
  (await harness.query('SELECT state FROM stendar_actions_records WHERE id = ?', [actionId]))[0]
    ?.state;

const reservationStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
      [actionId],
    )
  ).map((row) => row.status);

const actionTerminalCause = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT terminal_cause FROM stendar_actions_records WHERE id = ?', [
      actionId,
    ])
  )[0]?.terminal_cause;

const claimStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT status FROM stendar_actions_claims WHERE action_id = ?', [actionId])
  ).map((row) => row.status);

const attemptCount = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT COUNT(*) AS count FROM stendar_actions_attempts WHERE action_id = ?',
      [actionId],
    )
  )[0]?.count;

const usageRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_kind, capacity_ref, notional, count, above_limit, source FROM stendar_authority_usage WHERE action_id = ? ORDER BY sequence',
    [actionId],
  );

const audits = async (harness: FinancialHarness, eventType: string) =>
  (
    await harness.query(
      'SELECT evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map((row) => JSON.parse(String(row.evidence_json)) as unknown);

const recordedEvidence = (harness: FinancialHarness, action: ActionRow) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        readEvidenceForAction(context, { access: harness.access, actionId: action.record.id }),
      ),
    ),
  );

const reservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT id, capacity_kind, capacity_ref, notional, count, status, allowance_applied FROM stendar_authority_reservations WHERE action_id = ?',
    [actionId],
  );

const attempts = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT id, kind, correlation_id, status, execution_generation FROM stendar_actions_attempts WHERE action_id = ?',
    [actionId],
  );

const originalSubmission = async (
  harness: FinancialHarness,
  actionId: string,
  grant: string,
  fence: Fence,
) => {
  const held = await reservations(harness, actionId);
  expect(held).toEqual([
    {
      id: matching.any(String),
      capacity_kind: 'standing_authorization',
      capacity_ref: grant,
      notional: '10.04',
      count: 1,
      status: 'active',
      allowance_applied: 0,
    },
  ]);
  const opened = await attempts(harness, actionId);
  expect(opened).toEqual([
    {
      id: matching.any(String),
      kind: 'submission',
      correlation_id: actionId,
      status: 'open',
      execution_generation: fence.executionGeneration,
    },
  ]);
  return { reservation: held[0], attempt: opened[0] };
};

const grantTotals = (harness: FinancialHarness, grant: string) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        capacityTotals(context, {
          access: harness.access,
          capacity: { kind: 'standing_authorization', ref: standingAuthorizationId(grant) },
          windowMilliseconds: day,
          now: harness.readings.wallClockMilliseconds,
        }),
      ),
    ),
  );

const checkAdditionalRequest = async (
  harness: FinancialHarness,
  fence: Fence,
  grant: string,
  caller: string,
  expected: 'reserved' | 'rerouted',
) => {
  const { action } = await scheduleExchange(harness, { grant, caller });
  const actionId = action.record.id;
  const start = makeExecutionStart({
    ...dependencies(harness),
    materialBuilders: {},
    runtimeInstanceId: 'runtime-action-worker',
  });
  const result = await Effect.runPromise(start.startExecution({ ...workerInput(fence), actionId }));
  expect(result.kind).toBe(expected);
  if (expected === 'reserved') {
    expect(await reservations(harness, actionId)).toMatchObject([
      { capacity_ref: grant, status: 'active', notional: '10.04', count: 1 },
    ]);
    expect(await Effect.runPromise(start.releaseExecutionStart({ actionId }))).toEqual({
      kind: 'released',
    });
  } else {
    expect(await actionState(harness, actionId)).toBe('awaiting_approval');
  }
  expect(await attemptCount(harness, actionId)).toBe(0);
  expect(await claimStatuses(harness, actionId)).toEqual(['released']);
  expect(await reservationStatuses(harness, actionId)).not.toContain('active');
};

const holdReturnedAnswer = (
  harness: FinancialHarness,
  input: {
    readonly fence: Fence;
    readonly actionId: string;
    readonly grant: string;
    readonly evidence: readonly ProviderEvidence[];
    readonly waitForClock?: boolean;
    readonly catalogFor?: (port: EffectExecutionPort) => ExecutionPortCatalog;
  },
) =>
  Effect.gen(function* () {
    const { fence, actionId, grant, evidence, waitForClock, catalogFor } = input;
    const inFlight = makeInFlightPortCalls();
    const submitted = yield* Deferred.make<void>();
    const venue = recordingPort({
      submit: () => {
        if (waitForClock) setClockBehindLastTrusted(harness);
        return signalled(submitted, Effect.succeed(evidence));
      },
      lookup: inconclusive,
    });
    yield* Effect.promise(() =>
      harness.execute(
        "CREATE TRIGGER inject_outcome_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.outcome.recorded' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      ),
    );
    const catalog = catalogFor?.(venue.port);
    const pass = yield* Effect.forkChild(
      actionWorker(harness, venue.port, inFlight, catalog).runActionWorkerPass(workerInput(fence)),
    );
    yield* Deferred.await(submitted);
    yield* settle;
    if (waitForClock) {
      setClockTrusted(harness);
      yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
      yield* settle;
    }
    const original = yield* Effect.promise(() =>
      originalSubmission(harness, actionId, grant, fence),
    );
    return { pass, inFlight, venue, catalog, ...original };
  });

afterEach(() => {
  removeFinancialDatabases();
});

describe('kernel action worker', () => {
  it('a scheduled action covered by a standing authorization runs in one pass to succeeded with one prepare and one submit, usage equal to its actual cost, and no active reservation', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action, plan } = await scheduleExchange(harness, { grant, caller: 'caller-covered' });
      const actionId = action.record.id;
      const venue = recordingPort();

      const pass = await runPass(harness, venue.port, fence);

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.prepares).toEqual([{ planId: plan.id, bindingId }]);
      expect(venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
      expect(await usageRows(harness, actionId)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          capacity_ref: grant,
          notional: '10.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
    });
  });

  it('an action awaiting approval whose stored record no longer parses does not stop the pass from running a scheduled action to succeeded', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action: pending } = await exchangeAwaitingApproval(harness, 'caller-pending');
      await harness.execute(
        "UPDATE stendar_actions_records SET created_at = 'unreadable' WHERE id = ?",
        [pending.record.id],
      );
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-covered' });

      const pass = await runPass(harness, recordingPort().port, fence);

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, action.record.id)).toBe('succeeded');
    });
  });

  it('a submit that sleeps past the port timeout leaves the action reconciliation_required with its reservation active, and a second pass makes no second submit', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-timeout' });
      const actionId = action.record.id;
      const submitted = Effect.runSync(Deferred.make<void>());
      const venue = recordingPort({
        submit: () =>
          signalled(
            submitted,
            Effect.as(Effect.sleep(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS * 2), []),
          ),
      });

      const first = await withTestClock(
        Effect.gen(function* () {
          const pass = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
          );
          yield* Deferred.await(submitted);
          yield* TestClock.adjust(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS);
          return yield* Fiber.join(pass);
        }),
      );
      const second = await runPass(harness, venue.port, fence);

      expect(first).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(second).toEqual({ advanced: 0, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(await usageRows(harness, actionId)).toEqual([]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a submit that fails with ExecutionUncertain leaves the action reconciliation_required, never failed, with its reservation active', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-uncertain' });
      const actionId = action.record.id;
      const venue = recordingPort({
        submit: () => Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' })),
      });

      await runPass(harness, venue.port, fence);

      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a preparation that reports stale ends the action plan_stale with plan_out_of_envelope and never submits', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-stale' });
      const actionId = action.record.id;
      const venue = recordingPort({
        prepare: () => Effect.succeed({ kind: 'stale', cause: 'plan_out_of_envelope' }),
      });

      await runPass(harness, venue.port, fence);

      expect(await actionState(harness, actionId)).toBe('plan_stale');
      expect(await actionTerminalCause(harness, actionId)).toBe('plan_out_of_envelope');
      expect(venue.prepares).toHaveLength(1);
      expect(venue.submits).toEqual([]);
      expect(await reservationStatuses(harness, actionId)).not.toContain('active');
      expect(await attemptCount(harness, actionId)).toBe(0);
    });
  });

  it.each([
    {
      cause: 'reports unavailable',
      prepare: () => Effect.succeed<PreparationResult>({ kind: 'unavailable' }),
      timesOut: false,
    },
    {
      cause: 'dies with a defect',
      prepare: () => Effect.die(new Error('venue quote handler crashed')),
      timesOut: false,
    },
    {
      cause: 'sleeps past the port timeout',
      prepare: () =>
        Effect.as(Effect.sleep(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS * 2), {
          kind: 'ready',
        } satisfies PreparationResult),
      timesOut: true,
    },
  ])(
    'a preparation that $cause leaves the action scheduled with no active claim, no active reservation, no attempt, and no submit',
    async ({ prepare, timesOut }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness);
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-unavailable' });
        const actionId = action.record.id;
        const prepared = Effect.runSync(Deferred.make<void>());
        const venue = recordingPort({
          prepare: () => Effect.andThen(Deferred.succeed(prepared, undefined), prepare()),
        });

        await withTestClock(
          Effect.gen(function* () {
            const pass = yield* Effect.forkChild(
              actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
            );
            yield* Deferred.await(prepared);
            if (timesOut) yield* TestClock.adjust(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS);
            return yield* Fiber.join(pass);
          }),
        );

        expect(await actionState(harness, actionId)).toBe('scheduled');
        expect(await claimStatuses(harness, actionId)).not.toContain('active');
        expect(await reservationStatuses(harness, actionId)).not.toContain('active');
        expect(await attemptCount(harness, actionId)).toBe(0);
        expect(venue.submits).toEqual([]);
      });
    },
  );

  it.each([
    { left: 'its validity is gone', erased: true, elapsed: 0 },
    { left: 'its validity is gone and its deadline has passed', erased: true, elapsed: 60_000 },
    { left: 'its deadline has passed', erased: false, elapsed: 60_000 },
  ])(
    'never submits an approved order when, after preparation, $left',
    async ({ erased, elapsed }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const approved = await approveExchange(harness, {
          caller: 'caller-approval-lost',
          approvalValidity: { kind: 'expires', validUntil: iso(financialStart + 60_000) },
        });
        const actionId = approved.record.id;
        const venue = recordingPort({
          prepare: () =>
            Effect.promise(async (): Promise<PreparationResult> => {
              if (erased) await eraseApprovalValidity(harness, actionId);
              harness.readings.wallClockMilliseconds += elapsed;
              harness.readings.monotonicMilliseconds += elapsed;
              return { kind: 'ready' };
            }),
        });

        await runPass(harness, venue.port, fence);
        await runPass(harness, venue.port, fence);

        expect(venue.submits).toEqual([]);
        expect(await attemptCount(harness, actionId)).toBe(0);
        expect(await actionState(harness, actionId)).toBe('cancelled');
        expect(await actionTerminalCause(harness, actionId)).toBe('approval_expired');
        expect(await claimStatuses(harness, actionId)).toEqual(['released']);
        expect(venue.prepares).toHaveLength(1);
      });
    },
  );

  it.each([
    {
      approval: 'an approval inside its deadline',
      approvalValidity: { kind: 'expires', validUntil: iso(financialStart + 60_000) },
    },
    { approval: 'an approval without expiry', approvalValidity: { kind: 'no_expiry' } },
  ] as const)('submits an order once under $approval', async ({ approvalValidity }) => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const approved = await approveExchange(harness, {
        caller: 'caller-approval-kept',
        approvalValidity,
      });
      const actionId = approved.record.id;
      const venue = recordingPort();

      await runPass(harness, venue.port, fence);

      expect(venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
      expect(await actionState(harness, actionId)).toBe('succeeded');
    });
  });

  it('while the restart hold is set, a scheduled action created before activation is not started, one created after is, and an awaiting cancellation request still runs', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const venue = recordingPort();
      const executingId = await executingWithOpenCancellation(harness, {
        fence,
        grant,
        port: venue.port,
      });
      const before = await scheduleExchange(harness, {
        grant,
        caller: 'caller-before-activation',
        createdAt: financialStart - 60_000,
      });
      const after = await scheduleExchange(harness, {
        grant,
        caller: 'caller-after-activation',
        createdAt: financialStart,
      });
      await holdUnstartedWork(harness);

      const pass = await Effect.runPromise(
        actionWorker(harness, venue.port).runActionWorkerPass(
          workerInput(fence, financialStart - 30_000),
        ),
      );

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 1 });
      expect(await actionState(harness, before.action.record.id)).toBe('scheduled');
      expect(await claimStatuses(harness, before.action.record.id)).toEqual([]);
      expect(await actionState(harness, after.action.record.id)).toBe('succeeded');
      expect(venue.prepares).toEqual([{ planId: after.plan.id, bindingId }]);
      expect(venue.cancels).toEqual([
        { actionId: executingId, bindingId, correlationId: `${executingId}:1` },
      ]);
    });
  });

  it('starts nothing that a stop takes during a pass with many actions left, ends none of it, gives back what the start it interrupted had taken, and runs new work and a cancellation request', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const calls = { reachedVenue: 0 };
      const venue = recordingPort({
        prepare: () =>
          Effect.promise(async (): Promise<PreparationResult> => {
            calls.reachedVenue += 1;
            if (calls.reachedVenue === 1) await holdWaitingWork(harness);
            return { kind: 'ready' };
          }),
      });
      const executingId = await executingWithOpenCancellation(harness, {
        fence,
        grant,
        port: venue.port,
      });
      const waiting: ActionRow[] = [];
      for (let index = 0; index <= 100; index += 1) {
        waiting.push(
          (await scheduleExchange(harness, { grant, caller: `held-${String(index)}` })).action,
        );
      }
      const worker = actionWorker(harness, venue.port);

      expect(await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)))).toEqual({
        advanced: 1,
        cancellationsRun: 1,
      });
      expect(calls.reachedVenue).toBe(1);
      expect(venue.submits).toEqual([]);
      expect(venue.cancels.map(({ actionId }) => actionId)).toEqual([executingId]);
      expect(
        await harness.query(
          'SELECT state, version, count(*) AS actions FROM stendar_actions_records WHERE id <> ? GROUP BY state, version',
          [executingId],
        ),
      ).toEqual([{ state: 'scheduled', version: 1, actions: waiting.length }]);
      const kept: unknown[] = [];
      for (const { record } of waiting) {
        const claims = await claimStatuses(harness, record.id);
        const reservations = await reservationStatuses(harness, record.id);
        if (claims.length + reservations.length > 0) kept.push({ claims, reservations });
      }
      expect(kept).toEqual([{ claims: ['released'], reservations: ['released'] }]);

      const { action: fresh } = await scheduleExchange(harness, { grant, caller: 'caller-new' });
      expect(await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)))).toEqual({
        advanced: 1,
        cancellationsRun: 0,
      });
      expect(venue.submits.map(({ actionId }) => actionId)).toEqual([fresh.record.id]);
    });
  }, 60_000);

  it('starts nothing while a stop cannot be read, and still runs a cancellation request', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const venue = recordingPort({ prepare: () => Effect.succeed({ kind: 'ready' }) });
      const executingId = await executingWithOpenCancellation(harness, {
        fence,
        grant,
        port: venue.port,
      });
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-waiting' });
      await holdWaitingWork(harness);
      await damageStopFacts(harness, `UPDATE ${restrictionsTable} SET event = ?`, ['x']);

      expect(
        await Effect.runPromise(
          actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
        ),
      ).toEqual({ advanced: 0, cancellationsRun: 1 });
      expect(venue.submits).toEqual([]);
      expect(venue.cancels.map(({ actionId }) => actionId)).toEqual([executingId]);
      expect(await actionState(harness, action.record.id)).toBe('scheduled');
    });
  });

  it('while the restart hold is set, an activation time that does not parse holds every scheduled action', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-unparsed' });
      await holdUnstartedWork(harness);
      const venue = recordingPort();

      const pass = await Effect.runPromise(
        actionWorker(harness, venue.port).runActionWorkerPass({
          ...workerInput(fence),
          activatedAt: 'not-a-time',
        }),
      );

      expect(pass).toEqual({ advanced: 0, cancellationsRun: 0 });
      expect(await actionState(harness, action.record.id)).toBe('scheduled');
      expect(venue.prepares).toEqual([]);
    });
  });

  it('while the worker submits for an action, a runExclusive call for that action from outside returns in_flight', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-exclusive' });
      const actionId = action.record.id;
      const inFlight = makeInFlightPortCalls();
      const submitted = Effect.runSync(Deferred.make<void>());
      const venue = recordingPort({
        submit: (access) =>
          signalled(submitted, Effect.as(Effect.sleep(1_000), fullFill(access.actionId))),
      });

      const outside = await withTestClock(
        Effect.gen(function* () {
          const pass = yield* Effect.forkChild(
            actionWorker(harness, venue.port, inFlight).runActionWorkerPass(workerInput(fence)),
          );
          yield* Deferred.await(submitted);
          const concurrent = yield* inFlight.runExclusive(actionId, Effect.void);
          yield* TestClock.adjust(1_000);
          yield* Fiber.join(pass);
          return concurrent;
        }),
      );

      expect(outside).toEqual({ kind: 'in_flight' });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a scheduled action held by another runExclusive caller is skipped without a prepare or a claim, and the first pass after release advances it', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-held' });
      const actionId = action.record.id;
      const inFlight = makeInFlightPortCalls();
      const venue = recordingPort();
      const worker = actionWorker(harness, venue.port, inFlight);

      const { whileHeld, afterRelease } = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            inFlight.runExclusive(actionId, Deferred.await(gate)),
          );
          yield* Effect.yieldNow;
          const held = yield* worker.runActionWorkerPass(workerInput(fence));
          const preparesWhileHeld = venue.prepares.length;
          const claimsWhileHeld = yield* Effect.promise(() => claimStatuses(harness, actionId));
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(holder);
          const released = yield* worker.runActionWorkerPass(workerInput(fence));
          return {
            whileHeld: { pass: held, prepares: preparesWhileHeld, claims: claimsWhileHeld },
            afterRelease: released,
          };
        }),
      );

      expect(whileHeld).toEqual({
        pass: { advanced: 0, cancellationsRun: 0 },
        prepares: 0,
        claims: [],
      });
      expect(afterRelease).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.prepares).toHaveLength(1);
    });
  });

  it('a storage fault while starting one action holds only that action: the pass still runs the next action to succeeded, logs the fault with the held action id, and the next pass advances the held action', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const faulted = await scheduleExchange(harness, {
        grant,
        caller: 'caller-fault',
        createdAt: financialStart - 2_000,
      });
      const healthy = await scheduleExchange(harness, {
        grant,
        caller: 'caller-healthy',
        createdAt: financialStart - 1_000,
      });
      const faultedId = faulted.action.record.id;
      const healthyId = healthy.action.record.id;
      const venue = recordingPort();
      const worker = actionWorker(harness, venue.port);
      await harness.execute(
        `CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_actions_claims WHEN NEW.action_id = '${faultedId}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );

      const pass = await capturingWarnings(worker.runActionWorkerPass(workerInput(fence)));
      const afterFault = {
        state: await actionState(harness, faultedId),
        claims: await claimStatuses(harness, faultedId),
        reservations: await reservationStatuses(harness, faultedId),
        healthy: await actionState(harness, healthyId),
        submits: venue.submits.map((call) => call.actionId),
      };
      await harness.execute('DROP TRIGGER inject_storage_fault');
      const next = await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(pass.value).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]).toMatchObject({ actionId: faultedId });
      expect(pass.warnings[0]?.error).toBe('StorageTransactionError');
      expect(afterFault).toEqual({
        state: 'scheduled',
        claims: [],
        reservations: [],
        healthy: 'succeeded',
        submits: [healthyId],
      });
      expect(next).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, faultedId)).toBe('succeeded');
    });
  });

  it('a live-control facts reader that throws for one plan holds only that action with nothing written, logs the storage failure and its cause class with its action id, and the pass still runs the next action to succeeded', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const unreadable = await scheduleExchange(harness, {
        grant,
        caller: 'caller-unreadable-facts',
        createdAt: financialStart - 2_000,
      });
      const readable = await scheduleExchange(harness, {
        grant,
        caller: 'caller-readable-facts',
        createdAt: financialStart - 1_000,
      });
      const unreadableId = unreadable.action.record.id;
      const venue = recordingPort();
      const factsFor: LiveControlFactsReader = (plan) => {
        if (plan.id === unreadable.action.record.planId) {
          throw new TypeError('live-control facts unreadable for this plan');
        }
        return null;
      };

      const pass = await capturingWarnings(
        actionWorker(harness, venue.port, makeInFlightPortCalls(), undefined, {
          factsFor,
        }).runActionWorkerPass(workerInput(fence)),
      );

      expect(pass.value).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]).toMatchObject({ actionId: unreadableId });
      expect(pass.warnings[0]).toMatchObject({
        error: 'StorageTransactionError',
        errorCause: 'TypeError',
      });
      expect(venue.submits.map((call) => call.actionId)).toEqual([readable.action.record.id]);
      expect(await actionState(harness, unreadableId)).toBe('scheduled');
      expect(await claimStatuses(harness, unreadableId)).toEqual([]);
      expect(await reservationStatuses(harness, unreadableId)).toEqual([]);
      expect(await actionState(harness, readable.action.record.id)).toBe('succeeded');
    });
  });

  it('a submit that writes through the same storage resource completes, proving the worker holds no transaction across port calls', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-reentrant' });
      const actionId = action.record.id;
      await harness.execute('CREATE TABLE venue_side_effects (action_id TEXT NOT NULL)');
      const venue = recordingPort({
        submit: (access) =>
          Effect.as(
            Effect.orDie(
              harness.resource.write((context) =>
                Effect.sync(() =>
                  harness.resource
                    .writeTransaction(context)
                    .execute('INSERT INTO venue_side_effects (action_id) VALUES (?)', [
                      access.actionId,
                    ]),
                ),
              ),
            ),
            fullFill(access.actionId),
          ),
      });

      await runPass(harness, venue.port, fence);

      expect(await harness.query('SELECT action_id FROM venue_side_effects')).toEqual([
        { action_id: actionId },
      ]);
      expect(await actionState(harness, actionId)).toBe('succeeded');
    });
  });

  it('a pass advances its scheduled actions one at a time and never runs two port calls at once', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const first = await scheduleExchange(harness, {
        grant,
        caller: 'caller-first',
        createdAt: financialStart - 2_000,
      });
      const second = await scheduleExchange(harness, {
        grant,
        caller: 'caller-second',
        createdAt: financialStart - 1_000,
      });
      let running = 0;
      let mostConcurrent = 0;
      const occupied = <A, E>(call: Effect.Effect<A, E>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            running += 1;
            mostConcurrent = Math.max(mostConcurrent, running);
          }),
          () => Effect.andThen(Effect.sleep(1_000), call),
          () =>
            Effect.sync(() => {
              running -= 1;
            }),
        );
      const venue = recordingPort({
        prepare: () => occupied(Effect.succeed<PreparationResult>({ kind: 'ready' })),
        submit: (access) => occupied(Effect.succeed(fullFill(access.actionId))),
      });

      const pass = await withTestClock(
        Effect.gen(function* () {
          const worker = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
          );
          for (let step = 0; step < 4; step += 1) {
            yield* Effect.promise(
              () =>
                new Promise((resolve) => {
                  setImmediate(resolve);
                }),
            );
            yield* TestClock.adjust(1_000);
          }
          return yield* Fiber.join(worker);
        }),
      );

      expect(pass).toEqual({ advanced: 2, cancellationsRun: 0 });
      expect(mostConcurrent).toBe(1);
      expect(venue.submits.map((call) => call.actionId)).toEqual([
        first.action.record.id,
        second.action.record.id,
      ]);
      expect(await actionState(harness, first.action.record.id)).toBe('succeeded');
      expect(await actionState(harness, second.action.record.id)).toBe('succeeded');
    });
  });

  it('a connection that becomes unavailable while an earlier action in the same pass submits gives the later action no port, so it is never submitted and stays scheduled with BINDING_UNAVAILABLE', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const first = await scheduleExchange(harness, {
        grant,
        caller: 'caller-first',
        createdAt: financialStart - 2_000,
      });
      const second = await scheduleExchange(harness, {
        grant,
        caller: 'caller-second',
        createdAt: financialStart - 1_000,
      });
      const connection = { available: true };
      const venue = recordingPort({
        submit: (access) =>
          Effect.sync(() => {
            connection.available = false;
            return fullFill(access.actionId);
          }),
      });
      let snapshot: ExecutionPortResolution = { kind: 'port', port: venue.port };
      const catalog: ExecutionPortCatalog = {
        refresh: () =>
          Effect.sync(() => {
            snapshot = connection.available
              ? { kind: 'port', port: venue.port }
              : { kind: 'unavailable', blocker: 'BINDING_UNAVAILABLE' };
          }),
        portFor: () => snapshot,
      };

      await Effect.runPromise(
        actionWorker(harness, venue.port, makeInFlightPortCalls(), catalog).runActionWorkerPass(
          workerInput(fence),
        ),
      );

      expect(venue.submits.map((call) => call.actionId)).toEqual([first.action.record.id]);
      expect(await actionState(harness, first.action.record.id)).toBe('succeeded');
      expect(await actionState(harness, second.action.record.id)).toBe('scheduled');
      expect(
        (
          await harness.query('SELECT blocker_json FROM stendar_actions_records WHERE id = ?', [
            second.action.record.id,
          ])
        ).map((row) => JSON.parse(String(row.blocker_json)) as unknown),
      ).toMatchObject([{ code: 'BINDING_UNAVAILABLE' }]);
      expect(await claimStatuses(harness, second.action.record.id)).not.toContain('active');
    });
  });

  it('interrupting the worker while its submit is outstanding leaves the attempt recorded and the action executing', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-interrupt' });
      const actionId = action.record.id;
      const submitted = Effect.runSync(Deferred.make<void>());
      const venue = recordingPort({ submit: () => signalled(submitted, Effect.never) });

      await withTestClock(
        Effect.gen(function* () {
          const worker = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorker(workerInput(fence)),
          );
          yield* Deferred.await(submitted);
          yield* Fiber.interrupt(worker);
        }),
      );

      expect(await attemptCount(harness, actionId)).toBe(1);
      expect(await actionState(harness, actionId)).toBe('executing');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('the worker loop survives a storage fault and advances the action on the pass after the idle poll', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-loop-fault' });
      const actionId = action.record.id;
      const venue = recordingPort();
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_actions_claims BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const states = await withTestClock(
        Effect.gen(function* () {
          const worker = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorker(workerInput(fence)),
          );
          yield* settle;
          yield* Effect.promise(() => harness.execute('DROP TRIGGER inject_storage_fault'));
          yield* settle;
          const idle = yield* Effect.promise(() => actionState(harness, actionId));
          yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
          yield* settle;
          const polled = yield* Effect.promise(() => actionState(harness, actionId));
          yield* Fiber.interrupt(worker);
          return { idle, polled };
        }),
      );

      expect(states).toEqual({ idle: 'scheduled', polled: 'succeeded' });
      expect(venue.prepares).toHaveLength(1);
    });
  });

  it('a commitment refused because time became untrusted during preparation releases the start, so the action stays scheduled with no active claim, reservation, or attempt and advances once time is trusted again', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-clock-commit' });
      const actionId = action.record.id;
      await trustCurrentTime(harness);
      const disturbed = recordingPort({
        prepare: () =>
          Effect.sync((): PreparationResult => {
            setClockBehindLastTrusted(harness);
            return { kind: 'ready' };
          }),
      });

      await runPass(harness, disturbed.port, fence);
      const refused = {
        state: await actionState(harness, actionId),
        claims: await claimStatuses(harness, actionId),
        reservations: await reservationStatuses(harness, actionId),
        attempts: await attemptCount(harness, actionId),
        submits: disturbed.submits.length,
      };
      setClockTrusted(harness);
      const venue = recordingPort();
      const retried = await runPass(harness, venue.port, fence);

      expect(refused.state).toBe('scheduled');
      expect(refused.claims).not.toContain('active');
      expect(refused.reservations).not.toContain('active');
      expect(refused).toMatchObject({ attempts: 0, submits: 0 });
      expect(retried).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.submits).toHaveLength(1);
    });
  });

  it.each([
    {
      report: 'a full fill',
      answer: (actionId: string): Submission => Effect.succeed(fullFill(actionId)),
      recorded: 'succeeded',
      reservations: ['consumed'],
      usage: [{ notional: '10.01', count: 1 }],
    },
    {
      report: 'no answer',
      answer: (): Submission => Effect.fail(new ExecutionUncertain({ reason: 'no_answer' })),
      recorded: 'reconciliation_required',
      reservations: ['active'],
      usage: [],
    },
  ])(
    'a submit that reports $report while time is untrusted keeps its budget reserved until time is trusted again, then the same worker records it as $recorded with no second submit',
    async ({ answer, recorded, reservations, usage }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness);
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-clock' });
        const actionId = action.record.id;
        await trustCurrentTime(harness);
        const submitted = Effect.runSync(Deferred.make<void>());
        const venue = recordingPort({
          submit: (access) =>
            Effect.suspend(() => {
              setClockBehindLastTrusted(harness);
              return signalled(submitted, answer(access.actionId));
            }),
        });
        const observe = Effect.promise(async () => ({
          state: await actionState(harness, actionId),
          reservations: await reservationStatuses(harness, actionId),
        }));

        const observed = await withTestClock(
          Effect.gen(function* () {
            const worker = yield* Effect.forkChild(
              actionWorker(harness, venue.port).runActionWorker(workerInput(fence)),
            );
            yield* Deferred.await(submitted);
            yield* settle;
            yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
            yield* settle;
            const untrusted = yield* observe;
            setClockTrusted(harness);
            yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
            yield* settle;
            const trusted = yield* observe;
            yield* Fiber.interrupt(worker);
            return { untrusted, trusted };
          }),
        );

        expect(observed).toEqual({
          untrusted: { state: 'executing', reservations: ['active'] },
          trusted: { state: recorded, reservations },
        });
        expect(await usageRows(harness, actionId)).toMatchObject(usage);
        expect(await usageRows(harness, actionId)).toHaveLength(usage.length);
        expect(await attemptCount(harness, actionId)).toBe(1);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it('an order that got no answer while time was untrusted and never reached the venue is closed by reconciliation without a restart, which releases its budget and never submits again', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-clock-absent' });
      const actionId = action.record.id;
      await trustCurrentTime(harness);
      const submitted = Effect.runSync(Deferred.make<void>());
      const venue = recordingPort({
        submit: () =>
          Effect.suspend(() => {
            setClockBehindLastTrusted(harness);
            return signalled(submitted, Effect.fail(new ExecutionUncertain({ reason: 'lost' })));
          }),
        lookup: absentFromVenue,
      });

      await withTestClock(
        Effect.gen(function* () {
          const worker = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorker(workerInput(fence)),
          );
          yield* Deferred.await(submitted);
          yield* settle;
          setClockTrusted(harness);
          yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
          yield* settle;
          yield* Fiber.interrupt(worker);
        }),
      );
      await reconcileOnce(harness, venue.port, fence);

      expect(await actionState(harness, actionId)).toBe('failed');
      expect(await reservationStatuses(harness, actionId)).toEqual(['released']);
      expect(await claimStatuses(harness, actionId)).toEqual(['released']);
      expect(await usageRows(harness, actionId)).toEqual([]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it.each([
    { timing: 'on return', waitForClock: false },
    { timing: 'after a clock hold', waitForClock: true },
  ])(
    'keeps a rejection when the outcome write fails $timing and lookup cannot prove absence',
    async ({ waitForClock }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness);
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-rejected' });
        const actionId = action.record.id;
        await trustCurrentTime(harness);
        const rejection = rejected(actionId);
        const { venue, concurrent, reservation, attempt } = await withTestClock(
          Effect.gen(function* () {
            const { pass, inFlight, venue, reservation, attempt } = yield* holdReturnedAnswer(
              harness,
              { fence, actionId, grant, evidence: rejection, waitForClock },
            );
            yield* Effect.promise(() => harness.execute('DROP TRIGGER inject_outcome_fault'));
            const concurrent = yield* Effect.promise(() =>
              reconcileOnce(harness, venue.port, fence, inFlight),
            );
            yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
            yield* Fiber.join(pass);
            return { venue, concurrent, reservation, attempt };
          }),
        );
        await runPass(harness, venue.port, fence);
        expect(await actionState(harness, actionId)).toBe('failed');
        expect(await actionTerminalCause(harness, actionId)).toBe('provider_rejected');
        expect(concurrent).toMatchObject({ skipped: 1, lookups: 0 });
        expect(venue.submits).toHaveLength(1);
        expect(await attemptCount(harness, actionId)).toBe(1);
        const evidence = await recordedEvidence(harness, action);
        expect(evidence).toMatchObject([{ attemptId: attempt?.id, evidence: rejection[0] }]);
        expect(await audits(harness, 'action.outcome.recorded')).toMatchObject([
          { actionId, attemptId: evidence[0]?.attemptId, state: 'failed', appendedEvidence: 1 },
        ]);
        expect(await reservations(harness, actionId)).toEqual([
          { ...reservation, status: 'released' },
        ]);
        expect(await attempts(harness, actionId)).toEqual([{ ...attempt, status: 'resolved' }]);
        expect(await claimStatuses(harness, actionId)).toEqual(['released']);
        expect(await usageRows(harness, actionId)).toEqual([]);
      });
    },
  );

  it('resolves a stored rejection after the original binding returns and lookup cannot prove absence', async () => {
    await withFinancialDatabase(async (harness) => {
      const stale = await prepareWorld(harness);
      const fence = await activate(harness, 'worker-instance-2');
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-binding' });
      const actionId = action.record.id;
      const rejection = rejected(actionId);
      let revision: number | null = 1;
      let snapshot: number | null = null;
      const catalogFor = (port: EffectExecutionPort): ExecutionPortCatalog => ({
        refresh: () =>
          Effect.sync(() => {
            snapshot = revision;
          }),
        portFor: (plan, stage) => {
          if (snapshot === null) return { kind: 'unavailable', blocker: 'BINDING_UNAVAILABLE' };
          if (stage === 'after_attempt' && snapshot !== plan.effectFacts.bindingRevision) {
            return { kind: 'unavailable', blocker: 'CONNECTOR_REVISION_UNAVAILABLE' };
          }
          return { kind: 'port', port };
        },
      });
      const { venue, inFlight, catalog, reservation, attempt } = await withTestClock(
        Effect.gen(function* () {
          const held = yield* holdReturnedAnswer(harness, {
            fence,
            actionId,
            grant,
            evidence: rejection,
            catalogFor,
          });
          expect(yield* Effect.promise(() => recordedEvidence(harness, action))).toEqual([]);
          yield* Effect.promise(() => harness.execute('DROP TRIGGER inject_outcome_fault'));
          revision = null;
          const concurrent = yield* Effect.promise(() =>
            reconcileOnce(harness, held.venue.port, fence, held.inFlight, held.catalog),
          );
          expect(concurrent).toMatchObject({ skipped: 1, lookups: 0 });
          yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
          yield* Fiber.join(held.pass);
          return held;
        }),
      );
      const attemptId = attempt?.id;
      expect(await recordedEvidence(harness, action)).toMatchObject([
        { attemptId, evidence: rejection[0] },
      ]);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      const first = {
        actionId,
        attemptId,
        previousState: 'executing',
        state: 'reconciliation_required',
        appendedEvidence: 1,
        duplicateEvidence: 0,
      };
      expect(await audits(harness, 'action.outcome.recorded')).toMatchObject([first]);
      revision = 1;
      expect(await reconcileOnce(harness, venue.port, stale, inFlight, catalog)).toMatchObject({
        lookups: 1,
        recorded: 0,
      });
      expect(await audits(harness, 'action.outcome.recorded')).toMatchObject([first]);

      revision = 2;
      expect(await reconcileOnce(harness, venue.port, fence, inFlight, catalog)).toMatchObject({
        lookups: 0,
        recorded: 0,
      });
      expect(await attempts(harness, actionId)).toEqual([attempt]);
      expect(await reservations(harness, actionId)).toEqual([reservation]);
      expect(await claimStatuses(harness, actionId)).toEqual(['active']);
      expect(await usageRows(harness, actionId)).toEqual([]);

      revision = 1;
      const result = await reconcileOnce(harness, venue.port, fence, inFlight, catalog);
      expect(await actionState(harness, actionId)).toBe('failed');
      expect(result).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(await actionTerminalCause(harness, actionId)).toBe('provider_rejected');
      await runPass(harness, venue.port, fence);
      expect(await reconcileOnce(harness, venue.port, fence, inFlight, catalog)).toMatchObject({
        lookups: 0,
        recorded: 0,
      });
      expect(await recordedEvidence(harness, action)).toMatchObject([
        { attemptId, evidence: rejection[0] },
      ]);
      expect(await audits(harness, 'action.outcome.recorded')).toMatchObject([
        first,
        {
          actionId,
          attemptId,
          previousState: 'reconciliation_required',
          state: 'failed',
          appendedEvidence: 0,
          duplicateEvidence: 0,
        },
      ]);
      expect(await attempts(harness, actionId)).toEqual([{ ...attempt, status: 'resolved' }]);
      expect(await reservations(harness, actionId)).toEqual([
        { ...reservation, status: 'released' },
      ]);
      expect(await claimStatuses(harness, actionId)).toEqual(['released']);
      expect(await usageRows(harness, actionId)).toEqual([]);
      expect(await grantTotals(harness, grant)).toEqual({ notional: '0', count: 0 });
      expect(venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
    });
  });

  it.each(['correlation', 'digest'] as const)(
    'keeps the reservation when a stored rejection has a mismatched %s even if lookup reports absence',
    async (mismatch) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness);
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-mismatch' });
        const actionId = action.record.id;
        const evidence =
          mismatch === 'correlation'
            ? rejected('another-order')
            : rejected(actionId).map((record) => ({ ...record, digest: '0'.repeat(64) }));
        const venue = recordingPort({
          submit: () => Effect.succeed(evidence),
          lookup: absentFromVenue,
        });
        const inFlight = makeInFlightPortCalls();
        const worker = actionWorker(harness, venue.port, inFlight, {
          refresh: () => Effect.void,
          portFor: (_plan, stage) =>
            stage === 'before_attempt'
              ? { kind: 'port', port: venue.port }
              : { kind: 'unavailable', blocker: 'BINDING_UNAVAILABLE' },
        });
        await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));
        const { reservation, attempt } = await originalSubmission(harness, actionId, grant, fence);
        expect(await recordedEvidence(harness, action)).toMatchObject([
          { attemptId: attempt?.id, evidence: evidence[0] },
        ]);
        expect(await reconcileOnce(harness, venue.port, fence, inFlight)).toMatchObject({
          lookups: 1,
          recorded: 0,
        });
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await reservations(harness, actionId)).toEqual([reservation]);
        expect(await attempts(harness, actionId)).toEqual([attempt]);
        expect(await claimStatuses(harness, actionId)).toEqual(['active']);
        expect(await usageRows(harness, actionId)).toEqual([]);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it.each([
    { answer: 'fill', evidence: fullFill },
    { answer: 'rejection', evidence: rejected },
  ])(
    'releases the guard after bounded write retries for a $answer and keeps the order reserved on an inconclusive lookup',
    async ({ evidence }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness);
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-persistent' });
        const actionId = action.record.id;
        const { value, warnings } = await capturingWarnings(
          Effect.gen(function* () {
            const { pass, inFlight, venue, reservation, attempt } = yield* holdReturnedAnswer(
              harness,
              { fence, actionId, grant, evidence: evidence(actionId) },
            );
            yield* TestClock.adjust(1_749);
            const held = inFlight.isInFlight(actionId);
            yield* TestClock.adjust(1);
            yield* Fiber.join(pass);
            return { held, inFlight, venue, reservation, attempt };
          }).pipe(Effect.provide(TestClock.layer())),
        );
        expect(value.held).toBe(true);
        expect(warnings).toMatchObject([{ actionId, error: 'StorageTransactionError' }]);
        expect(value.inFlight.isInFlight(actionId)).toBe(false);
        expect(await audits(harness, 'action.outcome.recorded')).toEqual([]);
        await harness.execute('DROP TRIGGER inject_outcome_fault');
        await runPass(harness, value.venue.port, fence);
        expect(await reconcileOnce(harness, value.venue.port, fence, value.inFlight)).toMatchObject(
          {
            lookups: 1,
            recorded: 1,
          },
        );
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await recordedEvidence(harness, action)).toEqual([]);
        expect(await actionTerminalCause(harness, actionId)).toBeNull();
        expect(await audits(harness, 'action.outcome.recorded')).toMatchObject([
          {
            actionId,
            attemptId: value.attempt?.id,
            state: 'reconciliation_required',
            appendedEvidence: 0,
          },
        ]);
        expect(await grantTotals(harness, grant)).toEqual({ notional: '10.04', count: 1 });
        expect(await attempts(harness, actionId)).toEqual([value.attempt]);
        expect(await claimStatuses(harness, actionId)).toEqual(['active']);
        expect(await reservations(harness, actionId)).toEqual([value.reservation]);
        expect(await usageRows(harness, actionId)).toEqual([]);
        expect(value.venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
      });
    },
  );

  const bounded = {
    kind: 'bounded',
    notional: parseDecimal('10.04'),
    graceMilliseconds: 60_000,
  } as const;
  const none = { kind: 'none' } as const;

  it.each([
    {
      recovery: 'live',
      answer: 'fill',
      uncertainty: bounded,
      count: 2,
      atGrace: '0',
      allowances: 1,
    },
    {
      recovery: 'restart',
      answer: 'fill',
      uncertainty: none,
      count: 2,
      atGrace: '10.04',
      allowances: 0,
    },
    {
      recovery: 'live',
      answer: 'rejection',
      uncertainty: none,
      count: 2,
      atGrace: '10.04',
      allowances: 0,
    },
    {
      recovery: 'restart',
      answer: 'rejection',
      uncertainty: bounded,
      count: 1,
      atGrace: '0',
      allowances: 1,
    },
    {
      recovery: 'takeover',
      answer: 'rejection',
      uncertainty: bounded,
      count: 2,
      atGrace: '0',
      allowances: 1,
    },
  ] as const)(
    'accounts for a lost $answer through $recovery recovery with $uncertainty.kind allowance',
    async ({ recovery, answer, uncertainty, count, atGrace, allowances }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness, uncertainty, { notional: '20', count });
        const { action } = await scheduleExchange(harness, { grant, caller: 'caller-interrupted' });
        const actionId = action.record.id;
        const evidence = answer === 'fill' ? fullFill(actionId) : rejected(actionId);
        const { venue, inFlight, concurrent, reservation, attempt, successor } =
          await withTestClock(
            Effect.gen(function* () {
              const held = yield* holdReturnedAnswer(harness, { fence, actionId, grant, evidence });
              const { pass, inFlight, venue } = held;
              const concurrent = yield* Effect.promise(() =>
                reconcileOnce(harness, venue.port, fence, inFlight),
              );
              const successor =
                recovery === 'takeover'
                  ? yield* Effect.promise(() => activate(harness, 'worker-instance-2'))
                  : null;
              yield* Effect.promise(() => harness.execute('DROP TRIGGER inject_outcome_fault'));
              if (successor === null) {
                yield* Fiber.interrupt(pass);
              } else {
                yield* TestClock.adjust(ACTION_WORKER_IDLE_POLL_MILLISECONDS);
                expect(yield* Fiber.join(pass)).toMatchObject({ advanced: 1 });
              }
              return { ...held, concurrent, successor };
            }),
          );
        expect(concurrent).toMatchObject({ skipped: 1, lookups: 0 });
        expect(inFlight.isInFlight(actionId)).toBe(false);
        expect(await actionState(harness, actionId)).toBe('executing');
        expect(await claimStatuses(harness, actionId)).toEqual(['active']);
        expect(await recordedEvidence(harness, action)).toEqual([]);
        expect(await audits(harness, 'action.outcome.recorded')).toEqual([]);
        expect(await attempts(harness, actionId)).toEqual([attempt]);
        expect(await reservations(harness, actionId)).toEqual([reservation]);
        const reserved = { notional: '10.04', count: 1 };
        expect(await grantTotals(harness, grant)).toEqual(reserved);

        const expireAt = (elapsed: number) => {
          harness.readings.wallClockMilliseconds = financialStart + elapsed;
          harness.readings.monotonicMilliseconds = financialStart + elapsed;
          return Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
        };
        await expireAt(10_000);
        const current =
          successor ??
          (recovery === 'restart' ? await activate(harness, 'worker-instance-2') : fence);
        if (recovery !== 'live') {
          const classified = await Effect.runPromise(
            makeRestartClassification(dependencies(harness)).classifyAtStartup(current),
          );
          expect(classified).toMatchObject({ reconciliationRequired: 1, releasedClaims: 1 });
          expect(await audits(harness, 'action.restart.reconciliation-required')).toMatchObject([
            { actionId, executionGeneration: current.executionGeneration },
          ]);
        }
        await runPass(harness, venue.port, current);
        expect(await reconcileOnce(harness, venue.port, current, inFlight)).toMatchObject({
          lookups: 1,
          recorded: recovery === 'live' ? 1 : 0,
          skipped: 0,
        });
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await claimStatuses(harness, actionId)).toEqual([
          recovery === 'live' ? 'active' : 'released',
        ]);
        expect(await actionTerminalCause(harness, actionId)).toBeNull();
        expect(await recordedEvidence(harness, action)).toEqual([]);
        expect(await attempts(harness, actionId)).toEqual([attempt]);
        expect(await expireAt(59_999)).toMatchObject({ allowancesApplied: 0 });
        expect(await reservations(harness, actionId)).toEqual([reservation]);
        expect(await grantTotals(harness, grant)).toEqual(reserved);
        const allowanceEvent = 'authority.uncertainty-allowance.applied';
        expect(await audits(harness, allowanceEvent)).toEqual([]);
        await checkAdditionalRequest(harness, current, grant, 'before-grace', 'rerouted');
        expect(await expireAt(60_000)).toMatchObject({ allowancesApplied: allowances });
        expect(await grantTotals(harness, grant)).toEqual({ notional: atGrace, count: 1 });
        const atBoundary = { ...reservation, allowance_applied: allowances };
        expect(await reservations(harness, actionId)).toEqual([atBoundary]);
        expect(await usageRows(harness, actionId)).toEqual([]);
        await checkAdditionalRequest(
          harness,
          current,
          grant,
          'at-grace',
          allowances === 1 && count === 2 ? 'reserved' : 'rerouted',
        );
        expect(await expireAt(60_000)).toMatchObject({ allowancesApplied: 0 });
        const allowanceAudits = await audits(harness, allowanceEvent);
        expect(allowanceAudits).toHaveLength(allowances);
        expect(allowanceAudits).toMatchObject(
          allowances === 0
            ? []
            : [
                {
                  actionId,
                  standingAuthorizationId: grant,
                  notional: '10.04',
                  executionPosture: posture,
                },
              ],
        );

        const found = {
          ...venue.port,
          lookup: () => Effect.succeed<LookupResult>({ kind: 'found', evidence }),
        };
        await reconcileOnce(harness, found, current, inFlight);
        await reconcileOnce(harness, found, current, inFlight);
        const state = answer === 'fill' ? 'succeeded' : 'failed';
        expect(await actionState(harness, actionId)).toBe(state);
        expect(await recordedEvidence(harness, action)).toMatchObject(
          evidence.map((item) => ({ attemptId: attempt?.id, evidence: item })),
        );
        expect(await audits(harness, 'action.attempt.recorded')).toMatchObject([
          { actionId, attemptId: attempt?.id },
        ]);
        const recorded = await audits(harness, 'action.outcome.recorded');
        expect(recorded).toHaveLength(recovery === 'live' ? 2 : 1);
        expect(recorded.at(-1)).toMatchObject({
          actionId,
          attemptId: attempt?.id,
          state,
          appendedEvidence: answer === 'fill' ? 3 : 1,
        });
        expect(await reservations(harness, actionId)).toEqual([
          { ...atBoundary, status: answer === 'fill' ? 'consumed' : 'released' },
        ]);
        expect(await claimStatuses(harness, actionId)).toEqual(['released']);
        if (answer === 'fill') {
          expect(await usageRows(harness, actionId)).toMatchObject([
            { capacity_ref: grant, notional: '10.01', count: 1 },
          ]);
          expect(await grantTotals(harness, grant)).toEqual({ notional: '10.01', count: 1 });
        } else {
          expect(await actionTerminalCause(harness, actionId)).toBe('provider_rejected');
          expect(await usageRows(harness, actionId)).toEqual([]);
          expect(await grantTotals(harness, grant)).toEqual({ notional: '0', count: 0 });
        }
        expect(await attempts(harness, actionId)).toEqual([{ ...attempt, status: 'resolved' }]);
        expect(await attemptCount(harness, actionId)).toBe(1);
        expect(venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
      });
    },
  );

  it('an order whose outcome was lost to a storage fault and that never reached the venue is closed by reconciliation without a restart, which releases its budget and never submits again', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-lost-outcome' });
      const actionId = action.record.id;
      const venue = recordingPort({
        submit: () => loseOutcomeToStorage(harness),
        lookup: absentFromVenue,
      });

      const faulted = await capturingWarnings(
        actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
      );
      await harness.execute('DROP TRIGGER inject_outcome_fault');
      await runPass(harness, venue.port, fence);
      const lost = {
        state: await actionState(harness, actionId),
        reservations: await reservationStatuses(harness, actionId),
      };
      await reconcileOnce(harness, venue.port, fence);

      expect(faulted.warnings).toMatchObject([{ actionId, error: 'StorageTransactionError' }]);
      expect(lost).toEqual({ state: 'executing', reservations: ['active'] });
      expect(await actionState(harness, actionId)).toBe('failed');
      expect(await reservationStatuses(harness, actionId)).toEqual(['released']);
      expect(await usageRows(harness, actionId)).toEqual([]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('an order whose outcome was lost to a storage fault waits as reconciliation_required with its budget reserved while its connection is unavailable', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-lost-offline' });
      const actionId = action.record.id;
      const venue = recordingPort({ submit: () => loseOutcomeToStorage(harness) });
      await runPass(harness, venue.port, fence);
      await harness.execute('DROP TRIGGER inject_outcome_fault');

      await reconcileOnce(harness, venue.port, fence, makeInFlightPortCalls(), {
        refresh: () => Effect.void,
        portFor: () => ({ kind: 'unavailable', blocker: 'BINDING_UNAVAILABLE' }),
      });

      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('an accepted order stays executing with its budget reserved when a later lookup cannot find it', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-accepted' });
      const actionId = action.record.id;
      const venue = recordingPort({
        submit: () =>
          Effect.succeed([
            item('submission_accepted', 1, {
              orderRef: orderRef(actionId),
              correlationId: actionId,
            }),
          ]),
        lookup: absentFromVenue,
      });
      await runPass(harness, venue.port, fence);

      const pass = await reconcileOnce(harness, venue.port, fence);

      expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('executing');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
    });
  });

  it('a submission outcome that arrives after a later runtime took over is logged with its action id and changes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-superseded' });
      const actionId = action.record.id;
      const venue = recordingPort({
        submit: () =>
          Effect.promise(() =>
            harness.write((context) =>
              advanceExecutionGeneration(context, {
                access: lifecycleAccess(harness),
                ownerId: runtimeInstanceId('worker-instance-2'),
                recordedAt: iso(financialStart),
              }),
            ),
          ).pipe(Effect.as(fullFill(actionId))),
      });

      const pass = await capturingWarnings(
        actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
      );

      expect(pass.warnings).toMatchObject([{ actionId }]);
      expect(await actionState(harness, actionId)).toBe('executing');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a storage fault while recording the submission attempt releases the reserved start, and the next pass submits once and the action reaches succeeded', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-attempt-fault' });
      const actionId = action.record.id;
      const venue = recordingPort();
      const worker = actionWorker(harness, venue.port);
      await harness.execute(
        "CREATE TRIGGER inject_attempt_insert_fault BEFORE INSERT ON stendar_actions_attempts BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const faulted = await capturingWarnings(worker.runActionWorkerPass(workerInput(fence)));
      await harness.execute('DROP TRIGGER inject_attempt_insert_fault');
      const released = {
        state: await actionState(harness, actionId),
        claims: await claimStatuses(harness, actionId),
        reservations: await reservationStatuses(harness, actionId),
        attempts: await attemptCount(harness, actionId),
        prepares: venue.prepares.length,
        submits: venue.submits.length,
      };
      const next = await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(faulted.value).toEqual({ advanced: 0, cancellationsRun: 0 });
      expect(faulted.warnings).toHaveLength(1);
      expect(faulted.warnings[0]).toMatchObject({ actionId });
      expect(faulted.warnings[0]?.error).toBe('StorageTransactionError');
      expect(released.state).toBe('scheduled');
      expect(released.claims).not.toContain('active');
      expect(released.reservations).not.toContain('active');
      expect(released).toMatchObject({ attempts: 0, prepares: 1, submits: 0 });
      expect(next).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a failed release of an uncommitted start is retried on the next pass, leaving the action scheduled with no active claim or reservation, and the following pass submits once and the action reaches succeeded', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, {
        grant,
        caller: 'caller-release-fault',
      });
      const actionId = action.record.id;
      const venue = recordingPort();
      const worker = actionWorker(harness, venue.port);
      await harness.execute(
        "CREATE TRIGGER inject_attempt_insert_fault BEFORE INSERT ON stendar_actions_attempts BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      await harness.execute(
        "CREATE TRIGGER inject_claim_release_fault BEFORE UPDATE ON stendar_actions_claims WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const faulted = await capturingWarnings(worker.runActionWorkerPass(workerInput(fence)));
      await harness.execute('DROP TRIGGER inject_attempt_insert_fault');
      await harness.execute('DROP TRIGGER inject_claim_release_fault');
      const stuck = {
        state: await actionState(harness, actionId),
        claims: await claimStatuses(harness, actionId),
        reservations: await reservationStatuses(harness, actionId),
        attempts: await attemptCount(harness, actionId),
        prepares: venue.prepares.length,
        submits: venue.submits.length,
      };
      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));
      const cleared = {
        state: await actionState(harness, actionId),
        claims: await claimStatuses(harness, actionId),
        reservations: await reservationStatuses(harness, actionId),
        attempts: await attemptCount(harness, actionId),
        submits: venue.submits.length,
      };
      const next = await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(faulted.value).toEqual({ advanced: 0, cancellationsRun: 0 });
      expect(faulted.warnings).toHaveLength(1);
      expect(faulted.warnings[0]).toMatchObject({ actionId });
      expect(faulted.warnings[0]?.error).toBe('StorageTransactionError');
      expect(stuck.state).toBe('scheduled');
      expect(stuck.claims).toContain('active');
      expect(stuck.reservations).toContain('active');
      expect(stuck).toMatchObject({ attempts: 0, prepares: 1, submits: 0 });
      expect(cleared.state).toBe('scheduled');
      expect(cleared.claims).not.toContain('active');
      expect(cleared.reservations).not.toContain('active');
      expect(cleared).toMatchObject({ attempts: 0, submits: 0 });
      expect(next).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a scheduled action claimed by another instance keeps that claim and reservation and is not submitted', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-other-claim' });
      const actionId = action.record.id;
      const start = await Effect.runPromise(
        makeExecutionStart({
          ...dependencies(harness),
          materialBuilders: {},
          runtimeInstanceId: 'runtime-action-worker',
        }).startExecution({
          ...workerInput(fence),
          actionId,
          instanceId: 'other-worker-instance',
        }),
      );
      if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
      const venue = recordingPort();

      const pass = await Effect.runPromise(
        actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
      );

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('scheduled');
      expect(await claimStatuses(harness, actionId)).toContain('active');
      expect(await reservationStatuses(harness, actionId)).toContain('active');
      expect(venue.prepares).toEqual([]);
      expect(venue.submits).toEqual([]);
    });
  });

  it('a scheduled action that already has a submission attempt keeps this instance claim and reservation and is not submitted', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-attempt-held' });
      const actionId = action.record.id;
      const start = await Effect.runPromise(
        makeExecutionStart({
          ...dependencies(harness),
          materialBuilders: {},
          runtimeInstanceId: 'runtime-action-worker',
        }).startExecution({ ...workerInput(fence), actionId }),
      );
      if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
      await harness.execute(
        "INSERT INTO stendar_actions_attempts (id, action_id, kind, ordinal, correlation_id, admission_epoch, execution_generation, execution_posture, status, created_at) VALUES (?, ?, 'submission', 0, ?, ?, ?, ?, 'open', ?)",
        [
          `att_${'ab'.repeat(16)}`,
          actionId,
          actionId,
          fence.admissionEpoch,
          fence.executionGeneration,
          posture,
          iso(financialStart),
        ],
      );
      const venue = recordingPort();

      const pass = await Effect.runPromise(
        actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence)),
      );

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, actionId)).toBe('scheduled');
      expect(await claimStatuses(harness, actionId)).toContain('active');
      expect(await reservationStatuses(harness, actionId)).toContain('active');
      expect(await attemptCount(harness, actionId)).toBe(1);
      expect(venue.prepares).toEqual([]);
      expect(venue.submits).toEqual([]);
    });
  });

  it('interrupting the worker while prepare is outstanding leaves the action scheduled with no active claim, reservation, attempt, or submit', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, {
        grant,
        caller: 'caller-prepare-interrupt',
      });
      const actionId = action.record.id;
      const prepared = Effect.runSync(Deferred.make<void>());
      const venue = recordingPort({ prepare: () => signalled(prepared, Effect.never) });

      await withTestClock(
        Effect.gen(function* () {
          const worker = yield* Effect.forkChild(
            actionWorker(harness, venue.port).runActionWorker(workerInput(fence)),
          );
          yield* Deferred.await(prepared);
          yield* Fiber.interrupt(worker);
        }),
      );

      expect(venue.prepares).toHaveLength(1);
      expect(await actionState(harness, actionId)).toBe('scheduled');
      expect(await claimStatuses(harness, actionId)).not.toContain('active');
      expect(await reservationStatuses(harness, actionId)).not.toContain('active');
      expect(await attemptCount(harness, actionId)).toBe(0);
      expect(venue.submits).toEqual([]);
    });
  });

  it('a port list that serves a different effect type holds only that action with no active claim or reservation, logs the failure class with the action id, and the pass still ends', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { action } = await scheduleExchange(harness, { grant, caller: 'caller-missing-port' });
      const actionId = action.record.id;
      const venue = recordingPort();
      const pass = await capturingWarnings(
        actionWorker(harness, { ...venue.port, effectType: 'transfer' }).runActionWorkerPass(
          workerInput(fence),
        ),
      );

      expect(pass.value).toEqual({ advanced: 0, cancellationsRun: 0 });
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]).toMatchObject({ actionId });
      expect(pass.warnings[0]?.error).toBe('TypeError');
      expect(venue.prepares).toEqual([]);
      expect(venue.submits).toEqual([]);
      expect(await actionState(harness, actionId)).toBe('scheduled');
      expect(await claimStatuses(harness, actionId)).not.toContain('active');
      expect(await reservationStatuses(harness, actionId)).not.toContain('active');
      expect(await attemptCount(harness, actionId)).toBe(0);
    });
  });

  it('a restart hold set during the first prepare stops a later action created before activation from claiming or submitting', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const first = await scheduleExchange(harness, {
        grant,
        caller: 'caller-hold-first',
        createdAt: financialStart - 120_000,
      });
      const second = await scheduleExchange(harness, {
        grant,
        caller: 'caller-hold-second',
        createdAt: financialStart - 60_000,
      });
      const venue = recordingPort({
        prepare: (plan) =>
          Effect.promise(async (): Promise<PreparationResult> => {
            if (plan.id === first.plan.id) await holdUnstartedWork(harness);
            return { kind: 'ready' };
          }),
      });

      const pass = await Effect.runPromise(
        actionWorker(harness, venue.port).runActionWorkerPass(workerInput(fence, financialStart)),
      );

      expect(pass).toEqual({ advanced: 1, cancellationsRun: 0 });
      expect(await actionState(harness, first.action.record.id)).toBe('succeeded');
      expect(await actionState(harness, second.action.record.id)).toBe('scheduled');
      expect(await claimStatuses(harness, second.action.record.id)).not.toContain('active');
      expect(venue.submits.map((call) => call.actionId)).toEqual([first.action.record.id]);
    });
  });
});
