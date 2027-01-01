import { readFileSync } from 'node:fs';
import { Cause, Deferred, Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonLogs } from './daemon-logs.js';
import {
  ExecutionUncertain,
  attemptId,
  type ActionCoverage,
  type ActionScopedAccess,
  type EffectExecutionPort,
  type LookupRequest,
  type LookupResult,
  type LookupResultV2,
  type PlanDraft,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  appendOutcomeEvidence,
  createActionRecord,
  recordCancellationRequest,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeActionWorker } from '@stendar/control/coordination/action-worker';
import {
  makeCancellation,
  makeCancellationAttempt,
} from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
  makeInFlightPortCalls,
  makeOutcomeRecording,
  type InFlightPortCalls,
} from '@stendar/control/coordination/outcome-recording';
import { makeRestartHoldPrograms } from '@stendar/control/coordination/owner-programs';
import { makeRestartClassification } from '@stendar/control/coordination/restart-classification';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import type { ExpiryResult } from '@stendar/control/coordination/expiry';
import {
  RECONCILIATION_INTERVAL_MILLISECONDS,
  makeReconciliation,
} from '@stendar/control/coordination/reconciliation';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import {
  StorageTransactionError,
  runtimeInstanceId,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import { exchangeDecisionMaterial } from '@stendar/feature-exchange/assembly';
import {
  beginFor,
  decide,
  materialFor,
  proposeForDecision,
  signChallenge,
  withDecisions,
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  globalScope,
  grantHumanStop,
  human,
  stop,
  stopInput,
} from '../../../../control/tests/support/emergency-stop-fixtures.js';
import {
  idsNewestFirst,
  stopEndingNothing,
  waitingActionsNewestFirst,
} from '../../../../control/tests/support/held-work-fixtures.js';
import {
  damageStopFacts,
  restrictionsTable,
} from '../../../../control/tests/support/stop-check.js';
import { matching } from '../../../../tests/matchers.js';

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

const capabilityFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
  lookup: 'conclusive',
  ordering: 'source_sequence',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 25,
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

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

const prepareWorld = async (harness: FinancialHarness): Promise<Fence> => {
  await harness.write((context) => {
    for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, definition.createStatement);
    }
  });
  return harness.write((context) => ({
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
};

const createGrant = async (harness: FinancialHarness): Promise<string> => {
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
            rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
            rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
            expiry: { kind: 'no_expiry' },
            composition: { kind: 'standalone_only' },
            uncertainty: { kind: 'none' },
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

interface ExchangeInput {
  readonly caller: string;
  readonly envelope?: ExchangeEnvelopeV2;
  readonly recordedAt?: string;
}

const exchangeDraft = (envelope: ExchangeEnvelopeV2): PlanDraft => ({
  effectType: 'exchange',
  envelope,
  digest: exchangePlanDigestV2(envelope),
  effectFacts: exchangeEffectFactsV2(envelope),
  preview: { summary: 'Buy VTK' },
  executionPosture: posture,
  validUntil: envelope.validUntil,
});

const createExchange = async (
  harness: FinancialHarness,
  input: ExchangeInput & {
    readonly initial: Parameters<typeof createActionRecord>[1]['initial'];
  },
): Promise<{ readonly action: ActionRow; readonly plan: StoredPlan }> => {
  const envelope = input.envelope ?? tenAtOne;
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({
      kind: 'plan',
      draft: exchangeDraft(envelope),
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
      recordedAt: input.recordedAt ?? iso(financialStart),
    }),
  );
  return { action, plan: stored.plan };
};

const scheduleExchange = (
  harness: FinancialHarness,
  input: ExchangeInput & { readonly grant: string; readonly coverage?: ActionCoverage },
) =>
  createExchange(harness, {
    ...input,
    initial: {
      state: 'scheduled',
      terminalCause: null,
      pendingReason: null,
      coverage: input.coverage ?? grantCoverage(input.grant),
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

const accepted = (actionId: string) =>
  item('submission_accepted', 1, { orderRef: orderRef(actionId), correlationId: actionId });

const fill = (
  actionId: string,
  sequence: number,
  fillRef: string,
  quantity: string,
  price: string,
) =>
  item('fill', sequence, {
    orderRef: orderRef(actionId),
    fillRef: `${orderRef(actionId)}-${fillRef}`,
    quantity,
    price,
    fee: '0.01',
    feeAsset: 'USD',
  });

const orderStatus = (
  actionId: string,
  sequence: number,
  status: 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled',
  filledQuantity: string,
  remainingQuantity: string,
) =>
  item('order_status', sequence, {
    orderRef: orderRef(actionId),
    status,
    filledQuantity,
    remainingQuantity,
  });

const sixOfTenTerminal = (actionId: string) => [
  accepted(actionId),
  fill(actionId, 2, 'f1', '4', '0.98'),
  fill(actionId, 3, 'f2', '2', '1'),
  orderStatus(actionId, 4, 'partially_filled_terminal', '6', '4'),
];

const fullTen = (actionId: string) => [
  accepted(actionId),
  fill(actionId, 2, 'f1', '10', '1'),
  orderStatus(actionId, 3, 'filled', '10', '0'),
];

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

type ScopedCall = Pick<ActionScopedAccess, 'actionId' | 'bindingId' | 'correlationId'>;
type SubmitCall = ScopedCall & Pick<StoredPlan, 'envelope'>;

const expectedSubmission = (actionId: string) => ({
  actionId,
  bindingId,
  correlationId: actionId,
  envelope: matching.objectContaining({
    accountId: 'venue-account-1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '1',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
  }),
});

interface LookupCall {
  readonly bindingId: string;
  readonly correlationId: string;
}

interface ScriptedPort {
  readonly port: EffectExecutionPort;
  readonly submits: SubmitCall[];
  readonly lookups: LookupCall[];
  readonly queueLookup: (...results: (LookupResult | Effect.Effect<LookupResult>)[]) => void;
  readonly queueSubmit: (...results: Submission[]) => void;
  readonly queueCancel: (...results: Submission[]) => void;
}

const lostResponse: Submission = Effect.fail(
  new ExecutionUncertain({ reason: 'venue_response_lost' }),
);

const scriptedPort = (
  prepare: EffectExecutionPort['prepare'] = () => Effect.succeed({ kind: 'ready' }),
): ScriptedPort => {
  const submits: SubmitCall[] = [];
  const lookups: LookupCall[] = [];
  const lookupQueue: Effect.Effect<LookupResult>[] = [];
  const submitQueue: Submission[] = [];
  const cancelQueue: Submission[] = [];
  return {
    submits,
    lookups,
    queueLookup: (...results) => {
      for (const result of results) {
        lookupQueue.push(Effect.isEffect(result) ? result : Effect.succeed(result));
      }
    },
    queueSubmit: (...results) => {
      submitQueue.push(...results);
    },
    queueCancel: (...results) => {
      cancelQueue.push(...results);
    },
    port: {
      effectType: 'exchange',
      bindingId,
      prepare,
      submit: (plan, access) =>
        Effect.suspend(() => {
          submits.push({
            actionId: access.actionId,
            bindingId: access.bindingId,
            correlationId: access.correlationId,
            envelope: plan.envelope,
          });
          return submitQueue.shift() ?? lostResponse;
        }),
      cancel: () =>
        Effect.suspend(
          () => cancelQueue.shift() ?? Effect.succeed([item('cancellation_pending', 3, {})]),
        ),
      lookup: (_plan: StoredPlan, access: ReadOnlyAccess, correlationId: string) =>
        Effect.suspend(() => {
          lookups.push({ bindingId: access.bindingId, correlationId });
          return lookupQueue.shift() ?? Effect.succeed<LookupResult>({ kind: 'unavailable' });
        }),
      observe: () => Effect.die(new Error('reconciliation never observes')),
      interpret: (plan, evidence) =>
        interpretExchangeEvidence({
          plan,
          envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
          evidence,
          facts: capabilityFacts,
        }),
    },
  };
};

interface World extends WorkerWorld {
  readonly grant: string;
}

interface WorkerWorld {
  readonly harness: FinancialHarness;
  readonly fence: Fence;
  readonly venue: ScriptedPort;
  readonly inFlight: InFlightPortCalls;
}

const withWorld = (run: (world: World) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    const fence = await prepareWorld(harness);
    const grant = await createGrant(harness);
    await run({ harness, fence, grant, venue: scriptedPort(), inFlight: makeInFlightPortCalls() });
  });

const programs = (world: WorkerWorld, options: { readonly providerRequests?: boolean } = {}) => {
  const base = dependencies(world.harness);
  const ports = [world.venue.port];
  const { commitOutcome } = makeOutcomeRecording({ ...base, ports });
  return {
    worker: makeActionWorker({
      ...base,
      ports,
      inFlight: world.inFlight,
      executionStart: makeExecutionStart({
        ...base,
        materialBuilders: {},
        runtimeInstanceId: 'runtime-reconciliation',
      }),
      commitment: makeCommitment(base),
      commitOutcome,
      cancellationAttempt: makeCancellationAttempt({
        ...base,
        ports,
        inFlight: world.inFlight,
        commitOutcome,
        ...options,
      }),
    }),
    reconciliation: makeReconciliation({
      ...base,
      ports,
      inFlight: world.inFlight,
      commitOutcome,
      ...options,
    }),
  };
};

const runWorkerPass = (world: World) =>
  Effect.runPromise(
    programs(world).worker.runActionWorkerPass({
      admissionEpoch: world.fence.admissionEpoch,
      executionGeneration: world.fence.executionGeneration,
      instanceId: workerInstance,
      activatedAt: iso(financialStart),
    }),
  );

const absentForGood = {
  kind: 'not_found',
  acceptanceClosed: true,
} as const satisfies LookupResult;

const reconcileOnce = (world: WorkerWorld) =>
  Effect.runPromise(
    programs(world).reconciliation.reconcileOnce({
      executionGeneration: world.fence.executionGeneration,
    }),
  );

const withTestClock = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(program, TestClock.layer()));

interface CapturedWarning {
  readonly actionId: unknown;
  readonly cancellationRequestId: unknown;
  readonly error: unknown;
  readonly errorCause: unknown;
}

const runCapturingWarnings = async <A>(program: Effect.Effect<A, StorageTransactionError>) => {
  const logs = daemonLogs();
  const result = await Effect.runPromise(program.pipe(Effect.provide(logs.layer)));
  const warnings: CapturedWarning[] = logs.entries
    .filter((entry) => entry.level === 'warn')
    .map(({ context }) => ({
      actionId: context.actionId,
      cancellationRequestId: context.cancellationRequestId,
      error: context.error,
      errorCause: context.errorCause,
    }));
  return { result, warnings };
};

const reconcileCapturingWarnings = (
  world: World,
  options: { readonly providerRequests?: boolean } = {},
) =>
  runCapturingWarnings(
    programs(world, options).reconciliation.reconcileOnce({
      executionGeneration: world.fence.executionGeneration,
    }),
  );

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

const nothingExpired: ExpiryResult = { kind: 'completed', expired: 0, allowancesApplied: 0 };

const injectedStorageFault = () =>
  new StorageTransactionError({
    kind: 'operation-failed',
    cause: new Error('injected storage fault'),
  });

const actionState = async (harness: FinancialHarness, actionId: string) =>
  (await harness.query('SELECT state FROM stendar_actions_records WHERE id = ?', [actionId]))[0]
    ?.state;

const reservationStatus = (value: unknown): string => {
  if (typeof value !== 'string') throw new TypeError('reservation status must be text');
  return value;
};

const reservationStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
      [actionId],
    )
  ).map((row) => reservationStatus(row.status));

const usageRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_kind, notional, count, source FROM stendar_authority_usage WHERE action_id = ? ORDER BY sequence',
    [actionId],
  );

const submissionAttempts = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT id, status, correlation_id, execution_generation, admission_epoch FROM stendar_actions_attempts WHERE action_id = ? AND kind = 'submission'",
    [actionId],
  );

const evidenceCount = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT COUNT(*) AS count FROM stendar_actions_outcome_evidence WHERE attempt_id IN (SELECT id FROM stendar_actions_attempts WHERE action_id = ?)',
      [actionId],
    )
  )[0]?.count;

const auditsOf = async (harness: FinancialHarness, eventType: string) =>
  (
    await harness.query(
      'SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map(({ evidence_json: evidence, ...row }) => ({
    ...row,
    evidence: JSON.parse(String(evidence)) as unknown,
  }));

const provenAbsentCloses = async (harness: FinancialHarness, actionId: string) =>
  (await auditsOf(harness, 'action.outcome.recorded')).filter((audit) => {
    const evidence = audit.evidence as { readonly reason?: string; readonly actionId?: string };
    return evidence.reason === 'submission_not_found' && evidence.actionId === actionId;
  });

const uncertainAfterSubmit = async (world: World, caller: string): Promise<string> => {
  const { action } = await scheduleExchange(world.harness, { grant: world.grant, caller });
  await runWorkerPass(world);
  const actionId = action.record.id;
  if ((await actionState(world.harness, actionId)) !== 'reconciliation_required') {
    throw new Error('expected the lost submit response to leave the action uncertain');
  }
  return actionId;
};

const executingAfterSubmit = async (
  world: World,
  caller: string,
  recordedAt: string = iso(financialStart),
): Promise<string> => {
  const { action } = await scheduleExchange(world.harness, {
    grant: world.grant,
    caller,
    recordedAt,
  });
  const actionId = action.record.id;
  world.venue.queueSubmit(
    Effect.succeed([accepted(actionId), orderStatus(actionId, 2, 'working', '0', '10')]),
  );
  await runWorkerPass(world);
  if ((await actionState(world.harness, actionId)) !== 'executing') {
    throw new Error('expected the accepted submit to leave the action executing');
  }
  return actionId;
};

const cancellationRequests = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT state, attempt_id FROM stendar_actions_cancellation_requests WHERE action_id = ?',
    [actionId],
  );

const cancellationCorrelation = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      "SELECT correlation_id FROM stendar_actions_attempts WHERE action_id = ? AND kind = 'cancellation'",
      [actionId],
    )
  )[0]?.correlation_id;

const sixOfTenCancelled = (actionId: string) => [
  accepted(actionId),
  fill(actionId, 4, 'f1', '4', '0.98'),
  fill(actionId, 5, 'f2', '2', '1'),
  item('cancellation_confirmed', 6, { cancelledQuantity: '4' }),
  orderStatus(actionId, 7, 'cancelled', '6', '0'),
];

const holdRestart = async (world: World) => {
  const held = await Effect.runPromise(
    makeRestartHoldPrograms(dependencies(world.harness)).set({
      humanId: enrolledHuman,
      held: true,
      expectedVersion: 0,
    }),
  );
  if (held.kind !== 'set') throw new Error(`expected the restart hold to be set ${held.kind}`);
};

const pinTrustedCheckpoint = (harness: FinancialHarness) =>
  harness.execute(
    'INSERT OR REPLACE INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
  );

const setClockBehindLastTrusted = (harness: FinancialHarness) => {
  harness.readings.wallClockMilliseconds = financialStart - 600_000;
  harness.readings.monotonicMilliseconds = financialStart + 1_000;
};

const makeTimeUncertain = async (harness: FinancialHarness) => {
  await pinTrustedCheckpoint(harness);
  setClockBehindLastTrusted(harness);
};

const makeTimeTrusted = (harness: FinancialHarness) => {
  harness.readings.wallClockMilliseconds = financialStart;
  harness.readings.monotonicMilliseconds = financialStart;
};

const unreadableStops = [
  { name: 'a misspelt key', change: "scope_key = 'globaX'" },
  { name: 'the number 0', change: 'sequence = 0' },
  { name: 'a text as its number', change: "sequence = 'x'" },
  { name: 'an unknown event', change: "event = 'x'" },
];

const recordUnreadableStop = async (harness: FinancialHarness, change: string) => {
  await grantHumanStop(harness, globalScope);
  const stopped = await stop(harness, stopInput(human, globalScope, 'unreadable-stop'));
  expect(stopped.kind).toBe('stopped');
  await damageStopFacts(harness, `UPDATE ${restrictionsTable} SET ${change}`, []);
};

const requestCancellation = async (
  harness: FinancialHarness,
  actionId: string,
  recordedAt: string = iso(financialStart),
) => {
  const requested = await harness.write((context) =>
    recordCancellationRequest(context, {
      access: harness.access,
      actionId,
      requester: agent,
      callerRequestId: 'caller-cancel-1',
      recordedAt,
    }),
  );
  if (requested.kind !== 'after_attempt') throw new Error(`expected a request ${requested.kind}`);
};

const recordUnknownOrderCancel = async (world: World, actionId: string) => {
  await requestCancellation(world.harness, actionId);
  world.venue.queueCancel(
    Effect.succeed([item('cancellation_rejected', 2, { reason: 'unknown_order' })]),
  );
  await runWorkerPass(world);
  const [request] = await cancellationRequests(world.harness, actionId);
  if (request?.state !== 'attempt_recorded' && request?.state !== 'rejected') {
    throw new Error(`expected the unknown_order cancel to stay open or rejected`);
  }
  if ((await actionState(world.harness, actionId)) !== 'reconciliation_required') {
    throw new Error('expected the unknown_order cancel to leave the action uncertain');
  }
};

interface CancelRequestCall {
  readonly access: ScopedCall;
  readonly request: {
    readonly providerOrderRef: string | null;
    readonly attemptRecordedAt: string;
  };
}

interface RequestPort extends ScriptedPort {
  readonly lookupRequests: { readonly bindingId: string; readonly request: LookupRequest }[];
  readonly cancelRequests: CancelRequestCall[];
  readonly queueRequestLookup: (
    ...results: (LookupResultV2 | Effect.Effect<LookupResultV2>)[]
  ) => void;
}

const requestPort = (): RequestPort => {
  const scripted = scriptedPort();
  const lookupRequests: RequestPort['lookupRequests'] = [];
  const cancelRequests: CancelRequestCall[] = [];
  const requestLookupQueue: Effect.Effect<LookupResultV2>[] = [];
  return {
    ...scripted,
    lookupRequests,
    cancelRequests,
    queueRequestLookup: (...results) => {
      for (const result of results) {
        requestLookupQueue.push(Effect.isEffect(result) ? result : Effect.succeed(result));
      }
    },
    port: {
      ...scripted.port,
      lookupWithRequest: (_plan, access, request) =>
        Effect.suspend(() => {
          lookupRequests.push({ bindingId: access.bindingId, request });
          return (
            requestLookupQueue.shift() ?? Effect.succeed<LookupResultV2>({ kind: 'unavailable' })
          );
        }),
      cancelWithRequest: (_plan, access, request) =>
        Effect.suspend(() => {
          cancelRequests.push({
            access: {
              actionId: access.actionId,
              bindingId: access.bindingId,
              correlationId: access.correlationId,
            },
            request,
          });
          return Effect.succeed([item('cancellation_pending', 3, {})]);
        }),
    },
  };
};

interface RequestWorld extends World {
  readonly venue: RequestPort;
}

const withRequestWorld = (run: (world: RequestWorld) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    const fence = await prepareWorld(harness);
    const grant = await createGrant(harness);
    await run({ harness, fence, grant, venue: requestPort(), inFlight: makeInFlightPortCalls() });
  });

const reconcileWithRequests = (world: World) =>
  Effect.runPromise(
    programs(world, { providerRequests: true }).reconciliation.reconcileOnce({
      executionGeneration: world.fence.executionGeneration,
    }),
  );

const runWorkerPassWithRequests = (world: World) =>
  Effect.runPromise(
    programs(world, { providerRequests: true }).worker.runActionWorkerPass({
      admissionEpoch: world.fence.admissionEpoch,
      executionGeneration: world.fence.executionGeneration,
      instanceId: workerInstance,
      activatedAt: iso(financialStart),
    }),
  );

const attemptRecordedAt = async (harness: FinancialHarness, actionId: string, kind: string) =>
  (
    await harness.query(
      'SELECT created_at FROM stendar_actions_attempts WHERE action_id = ? AND kind = ?',
      [actionId, kind],
    )
  )[0]?.created_at;

const appendSubmissionEvidence = async (
  harness: FinancialHarness,
  actionId: string,
  evidence: readonly ProviderEvidence[],
  recordedAt: string,
) => {
  const [attempt] = await submissionAttempts(harness, actionId);
  await harness.write((context) =>
    appendOutcomeEvidence(context, {
      access: harness.access,
      attemptId: String(attempt?.id) as Parameters<typeof appendOutcomeEvidence>[1]['attemptId'],
      evidence,
      recordedAt,
    }),
  );
};

const advanceClock = (harness: FinancialHarness, milliseconds: number) => {
  harness.readings.wallClockMilliseconds += milliseconds;
  harness.readings.monotonicMilliseconds += milliseconds;
};

const corruptStoredEvidence = (harness: FinancialHarness, actionId: string) =>
  harness.execute(
    "UPDATE stendar_actions_outcome_evidence SET observed_at = 'not-a-timestamp' WHERE attempt_id IN (SELECT id FROM stendar_actions_attempts WHERE action_id = ?)",
    [actionId],
  );

const cancellationRequestId = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT id FROM stendar_actions_cancellation_requests WHERE action_id = ?',
      [actionId],
    )
  )[0]?.id;

const workerPassInput = (world: WorkerWorld) => ({
  admissionEpoch: world.fence.admissionEpoch,
  executionGeneration: world.fence.executionGeneration,
  instanceId: workerInstance,
  activatedAt: iso(financialStart),
});

const twoExecutingInOrder = async (world: World) => {
  const first = await executingAfterSubmit(world, 'caller-ordered-first', iso(financialStart));
  advanceClock(world.harness, 1_000);
  const second = await executingAfterSubmit(
    world,
    'caller-ordered-second',
    iso(financialStart + 1_000),
  );
  return { first, second };
};

const acceptVenueBudget = (harness: FinancialHarness) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document: {
        defaultDecision: 'approval_required',
        rules: [
          {
            kind: 'rolling_budget',
            name: 'venue-budget',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'list', values: ['venue-account-1'] },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            windowMilliseconds: day,
            maximumNotional: '1000',
            onExceed: 'approval_required',
          },
        ],
      },
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: financialAuditAppender(harness),
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'7'.repeat(32)}`),
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'policy',
        proposal,
        revisionDigest: controlChangeRevisionDigest(proposal),
        disclosureDigest: controlChangeDisclosureDigest(proposal),
        expiresAt: iso(financialStart + 900_000),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-policy-budget',
        assignment: null,
      },
    });
  });

const restartedRuntime = async (harness: FinancialHarness, venue: ScriptedPort) => {
  const fence = await harness.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(harness),
      instanceId: 'worker-instance-2',
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId('worker-instance-2'),
      recordedAt: iso(financialStart),
    }),
  }));
  const classified = await Effect.runPromise(
    makeRestartClassification(dependencies(harness)).classifyAtStartup({
      executionGeneration: fence.executionGeneration,
    }),
  );
  return { world: { harness, venue, fence, inFlight: makeInFlightPortCalls() }, classified };
};

interface InterruptedEntry {
  readonly step: readonly [string, ...(string | readonly string[])[]];
  readonly state: string;
  readonly budget: string;
}

const interruptedWalk = JSON.parse(
  readFileSync(new URL('../../../../formal/conformance/interrupted.json', import.meta.url), 'utf8'),
) as { readonly seed: string; readonly walk: readonly InterruptedEntry[] };

const checkInterruptedStep = async (
  harness: FinancialHarness,
  actionId: string,
  entry: InterruptedEntry,
  reservationId?: string,
) => {
  const where = JSON.stringify(entry.step);
  const reservations = await harness.query(
    'SELECT id, status, capacity_kind, notional, count, allowance_applied FROM stendar_authority_reservations WHERE action_id = ?',
    [actionId],
  );
  expect(await actionState(harness, actionId), where).toBe(entry.state);
  expect(reservations, where).toEqual(
    entry.budget === 'none'
      ? []
      : [
          {
            id: reservationId ?? matching.any(String),
            status: entry.budget,
            capacity_kind: 'policy_rule',
            notional: '10.04',
            count: 1,
            allowance_applied: 0,
          },
        ],
  );
  expect(await usageRows(harness, actionId), where).toEqual(
    entry.budget === 'consumed'
      ? [{ capacity_kind: 'policy_rule', notional: '5.94', count: 1, source: 'outcome' }]
      : [],
  );
  return reservations;
};

afterEach(() => {
  removeFinancialDatabases();
});

describe('reconciliation after a submission attempt', () => {
  it('a lost submit response recovers once: one lookup records the six-of-ten acceptance, fills, and terminal status as partially_succeeded, a second pass records nothing new, and the venue sees one submit in total', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-lost-response');
      venue.queueLookup(
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
      );

      const first = await reconcileOnce(world);
      const usageAfterFirst = await usageRows(harness, actionId);
      const second = await reconcileOnce(world);

      expect(first).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(second).toEqual({ lookups: 0, recorded: 0, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
      expect(usageAfterFirst).toEqual([
        { capacity_kind: 'standing_authorization', notional: '5.94', count: 1, source: 'outcome' },
      ]);
      expect(await usageRows(harness, actionId)).toEqual(usageAfterFirst);
      expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
      expect(venue.lookups).toEqual([{ bindingId, correlationId: actionId }]);
      expect(venue.submits).toEqual([expectedSubmission(actionId)]);
    });
  });

  it.each(unreadableStops)(
    'an order that was sent before a stop is settled although the stop has $name',
    async ({ change }) => {
      await withWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await uncertainAfterSubmit(world, 'caller-unreadable-stop');
        await recordUnreadableStop(harness, change);
        venue.queueLookup({ kind: 'found', evidence: sixOfTenTerminal(actionId) });

        expect(await reconcileOnce(world)).toEqual({
          lookups: 1,
          recorded: 1,
          refused: 0,
          skipped: 0,
        });
        expect(await actionState(harness, actionId)).toBe('partially_succeeded');
        expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it.each(unreadableStops)(
    'an order that was sent before a stop can be cancelled at the venue although the stop has $name',
    async ({ change }) => {
      await withWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await executingAfterSubmit(world, 'caller-cancel-beside-stop');
        await recordUnreadableStop(harness, change);
        await requestCancellation(harness, actionId);
        venue.queueCancel(Effect.succeed([item('cancellation_pending', 3, {})]));
        await runWorkerPass(world);
        expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state: 'pending' }]);
        venue.queueLookup(
          { kind: 'unavailable' },
          { kind: 'found', evidence: sixOfTenCancelled(actionId) },
        );

        await reconcileOnce(world);

        expect(await cancellationRequests(harness, actionId)).toMatchObject([
          { state: 'confirmed' },
        ]);
        expect(await actionState(harness, actionId)).toBe('partially_succeeded');
        expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it(`replays the model's human-approved walk (seed ${interruptedWalk.seed}) that restarts with its submit outstanding: the restarted worker sends nothing, the original attempt is looked up after the restart, an unconfirmed lookup keeps the budget reserved, the six-of-ten terminal fill is charged once, and stale evidence and a second pass change nothing`, async () => {
    const walk = interruptedWalk.walk.values();
    const step = (...expected: InterruptedEntry['step']) => {
      const entry = walk.next().value;
      if (!entry) throw new Error(`missing step ${expected[0]}`);
      expect(entry.step).toEqual(expected);
      return entry;
    };
    const preparing = Effect.runSync(Deferred.make<void>());
    const ready = Effect.runSync(Deferred.make<void>());
    const submitted = Effect.runSync(Deferred.make<void>());
    const venue = scriptedPort(() =>
      Effect.gen(function* () {
        yield* Deferred.succeed(preparing, undefined);
        yield* Deferred.await(ready);
        return { kind: 'ready' } as const;
      }),
    );
    const initial = await withDecisions(async (decisions) => {
      const harness = decisions.financial;
      const fence = await prepareWorld(harness);
      await acceptVenueBudget(harness);
      const { action: pending } = await proposeForDecision(
        decisions,
        exchangeDraft(tenAtOne),
        exchangeDecisionMaterial,
        'interrupted',
      );
      const actionId = pending.record.id;
      expect(pending.record.coverage.kind).toBe('human_approval');
      await checkInterruptedStep(harness, actionId, step('Propose'));
      const begun = await beginFor(decisions, pending, decisions.human);
      if (begun.kind !== 'begun') {
        throw new Error(`expected a decision challenge, got ${begun.kind}`);
      }
      expect(begun.prompt).toMatchObject({
        requestId: actionId,
        revisionDigest: pending.record.planDigest,
        material: {
          title: 'Buy 10 VTK-USD',
          lines: matching.arrayContaining([
            matching.objectContaining({ label: 'Quantity', value: '10' }),
            matching.objectContaining({ label: 'Limit price', value: '1 USD' }),
          ]),
        },
      });

      await checkInterruptedStep(harness, actionId, step('ShowTerms'));
      const signed = signChallenge(decisions, begun, await materialFor(decisions, pending));
      expect(await decide(decisions, pending, signed)).toMatchObject({
        kind: 'decided',
        outcome: 'approved_once',
      });
      expect(await auditsOf(harness, 'authority.proposal-decision.decided')).toMatchObject([
        {
          actor_id: enrolledHuman,
          evidence: {
            actionId,
            outcome: 'approved_once',
            planDigest: pending.record.planDigest,
          },
        },
      ]);
      expect(
        await harness.query(
          'SELECT outcome, proof_kind, human_id, plan_digest FROM stendar_authority_proposal_decisions WHERE action_id = ?',
          [actionId],
        ),
      ).toEqual([
        {
          outcome: 'approved_once',
          proof_kind: 'session',
          human_id: enrolledHuman,
          plan_digest: pending.record.planDigest,
        },
      ]);
      expect(
        await harness.query(
          'SELECT status FROM stendar_authority_proposal_assignments WHERE action_id = ?',
          [actionId],
        ),
      ).toEqual([{ status: 'consumed' }]);
      expect(
        await harness.query('SELECT id FROM stendar_authority_standing_authorizations'),
      ).toEqual([]);

      await checkInterruptedStep(harness, actionId, step('Decide', 'approve', 'terminal'));

      const world = { harness, fence, venue, inFlight: makeInFlightPortCalls() };
      venue.queueSubmit(Effect.andThen(Deferred.succeed(submitted, undefined), Effect.never));
      const pass = Effect.runFork(
        programs(world).worker.runActionWorkerPass(workerPassInput(world)),
      );
      try {
        await Effect.runPromise(Deferred.await(preparing));
        const [reservation] = await checkInterruptedStep(
          harness,
          actionId,
          step('Start', 'reserved'),
        );
        if (typeof reservation?.id !== 'string') throw new Error('missing reservation at prepare');
        expect(await submissionAttempts(harness, actionId)).toEqual([]);
        expect(venue.submits).toEqual([]);
        await Effect.runPromise(Deferred.succeed(ready, undefined));
        await Effect.runPromise(Deferred.await(submitted));
        const attempts = await submissionAttempts(harness, actionId);
        expect(attempts).toEqual([
          {
            id: matching.any(String),
            correlation_id: actionId,
            execution_generation: fence.executionGeneration,
            admission_epoch: fence.admissionEpoch,
            status: 'open',
          },
        ]);
        const [attempt] = attempts;
        if (typeof attempt?.id !== 'string') throw new Error('missing attempt at submit');
        expect(await auditsOf(harness, 'action.attempt.recorded')).toMatchObject([
          { evidence: { actionId, attemptId: attempt.id, kind: 'submission' } },
        ]);
        await checkInterruptedStep(harness, actionId, step('Commit', 'committed'), reservation.id);
        expect(venue.submits).toEqual([expectedSubmission(actionId)]);
        await checkInterruptedStep(harness, actionId, step('Submit'), reservation.id);
        expect(await auditsOf(harness, 'action.outcome.recorded')).toEqual([]);
        return { harness, fence, actionId, attempt, reservationId: reservation.id };
      } finally {
        await Effect.runPromise(Fiber.interrupt(pass));
      }
    });

    await expect(initial.harness.query('SELECT 1')).rejects.toBeInstanceOf(StorageTransactionError);
    await initial.harness.reopen(async (harness) => {
      const { actionId, attempt, reservationId } = initial;
      expect(await submissionAttempts(harness, actionId)).toEqual([attempt]);
      const { world, classified } = await restartedRuntime(harness, venue);
      expect(world.fence.executionGeneration).toBeGreaterThan(initial.fence.executionGeneration);
      expect(classified).toMatchObject({ reconciliationRequired: 1, releasedClaims: 1 });
      expect(
        await harness.query("SELECT action_id FROM stendar_actions_claims WHERE status = 'active'"),
      ).toEqual([]);
      expect(await auditsOf(harness, 'action.restart.reconciliation-required')).toEqual([
        {
          scope: 'default',
          actor_id: 'kernel',
          evidence: matching.objectContaining({
            actionId,
            executionGeneration: world.fence.executionGeneration,
          }),
        },
      ]);

      await Effect.runPromise(
        programs(world).worker.runActionWorkerPass({
          ...workerPassInput(world),
          instanceId: 'worker-instance-2',
        }),
      );
      const refuseStale = async () => {
        const stale = await Effect.runPromise(
          makeOutcomeRecording({ ...dependencies(harness), ports: [venue.port] }).commitOutcome({
            actionId,
            attemptId: attemptId(String(attempt.id)),
            evidence: fullTen(actionId),
            uncertain: false,
            executionGeneration: initial.fence.executionGeneration,
          }),
        );
        expect(stale).toEqual({ kind: 'stale_generation' });
      };
      await checkInterruptedStep(harness, actionId, step('Restart'), reservationId);
      expect(await submissionAttempts(harness, actionId)).toEqual([attempt]);
      let unconfirmed = 0;
      for (const entry of walk) {
        const [label, outcome] = entry.step;
        const settled = label === 'Lookup' && outcome?.[1] === 'partially_succeeded';
        if (label === 'Lookup') {
          if (settled) {
            expect(outcome).toEqual(['found', 'partially_succeeded']);
            expect(unconfirmed).toBeGreaterThan(0);
            venue.queueLookup({ kind: 'found', evidence: sixOfTenTerminal(actionId) });
          } else {
            if (outcome?.[0] === 'not_found') {
              expect(outcome).toEqual(['not_found', 'open']);
              venue.queueLookup({ kind: 'not_found', acceptanceClosed: false });
            } else {
              expect(outcome).toEqual(['found', 'uncertain']);
              venue.queueLookup({ kind: 'unavailable' });
            }
            unconfirmed++;
          }
          expect(await reconcileOnce(world)).toMatchObject({
            lookups: 1,
            recorded: settled ? 1 : 0,
          });
          if (!settled) {
            expect(await actionState(harness, actionId)).toBe('reconciliation_required');
            expect(await submissionAttempts(harness, actionId)).toEqual([attempt]);
            await refuseStale();
          }
        }
        await checkInterruptedStep(harness, actionId, entry, reservationId);
        expect(await submissionAttempts(harness, actionId)).toEqual([
          settled ? { ...attempt, status: 'resolved' } : attempt,
        ]);
        if (!settled) {
          expect(await evidenceCount(harness, actionId)).toBe(0);
          expect(await auditsOf(harness, 'action.outcome.recorded')).toEqual([]);
        }
      }
      const recorded = await auditsOf(harness, 'action.outcome.recorded');
      expect(recorded).toMatchObject([
        {
          scope: 'default',
          actor_id: 'kernel',
          evidence: {
            actionId,
            attemptId: attempt.id,
            previousState: 'reconciliation_required',
            state: 'partially_succeeded',
            filledQuantity: '6',
            unfilledQuantity: '4',
          },
        },
      ]);

      await refuseStale();
      expect(await reconcileOnce(world)).toEqual({
        lookups: 0,
        recorded: 0,
        refused: 0,
        skipped: 0,
      });
      expect(venue.submits).toEqual([expectedSubmission(actionId)]);
      expect(venue.lookups).toEqual(
        interruptedWalk.walk
          .filter((entry) => entry.step[0] === 'Lookup')
          .map(() => ({ bindingId, correlationId: actionId })),
      );

      await checkInterruptedStep(
        harness,
        actionId,
        { step: ['Replay'], state: 'partially_succeeded', budget: 'consumed' },
        reservationId,
      );
      expect(await submissionAttempts(harness, actionId)).toEqual([
        { ...attempt, status: 'resolved' },
      ]);
      expect(await evidenceCount(harness, actionId)).toBe(4);
      expect(await auditsOf(harness, 'action.outcome.recorded')).toEqual(recorded);
    });
  });

  it('a not_found with acceptance closed from a plan without conclusive lookup neither closes its cancelled action nor releases its reservation', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const { action } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-weak-window',
        envelope: ExchangeEnvelopeV2Schema.parse({ ...tenAtOne, requiredRecoveryStrength: 'none' }),
      });
      const actionId = action.record.id;
      await runWorkerPass(world);
      await recordUnknownOrderCancel(world, actionId);
      venue.queueLookup(absentForGood);

      await reconcileOnce(world);

      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a conclusive not_found after the venue closed acceptance ends the action failed with nothing charged, releases its reservation, and makes no second submit', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-absent');
      venue.queueLookup(absentForGood);

      const first = await reconcileOnce(world);
      const second = await reconcileOnce(world);

      expect(first).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(second).toEqual({ lookups: 0, recorded: 0, refused: 0, skipped: 0 });
      expect(venue.submits).toHaveLength(1);
      expect(
        await harness.query(
          'SELECT state, terminal_cause FROM stendar_actions_records WHERE id = ?',
          [actionId],
        ),
      ).toEqual([{ state: 'failed', terminal_cause: 'provider_rejected' }]);
      expect(await reservationStatuses(harness, actionId)).toEqual(['released']);
      expect(await usageRows(harness, actionId)).toEqual([]);
      expect(await provenAbsentCloses(harness, actionId)).toMatchObject([
        {
          evidence: { previousState: 'reconciliation_required', state: 'failed', requestId: null },
        },
      ]);
    });
  });

  it('a conclusive not_found for an attempt whose acceptance is on record does not close it, keeps its reservation active, and makes no second submit', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-answered');
      await appendSubmissionEvidence(harness, actionId, [accepted(actionId)], iso(financialStart));
      venue.queueLookup(absentForGood);

      await reconcileOnce(world);

      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(await provenAbsentCloses(harness, actionId)).toEqual([]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a conclusive not_found while the venue may still accept the request leaves the action reconciliation_required with its reservation active and makes no second submit', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-window-closed');
      venue.queueLookup({ kind: 'not_found', acceptanceClosed: false });

      const pass = await reconcileOnce(world);

      expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(await submissionAttempts(harness, actionId)).toHaveLength(1);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it.each([
    {
      outcome: 'reports unavailable',
      lookup: Effect.succeed<LookupResult>({ kind: 'unavailable' }),
    },
    {
      outcome: 'sleeps past the port timeout',
      lookup: Effect.as(Effect.sleep(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS * 2), {
        kind: 'found',
        evidence: [],
      } satisfies LookupResult),
    },
    { outcome: 'dies with a defect', lookup: Effect.die(new Error('venue lookup crashed')) },
  ])(
    'a lookup that $outcome leaves the uncertain action, its reservation, and its attempt unchanged',
    async ({ lookup }) => {
      await withWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await uncertainAfterSubmit(world, 'caller-unavailable');
        const looked = Effect.runSync(Deferred.make<void>());
        venue.queueLookup(Effect.andThen(Deferred.succeed(looked, undefined), lookup));

        const pass = await withTestClock(
          Effect.gen(function* () {
            const running = yield* Effect.forkChild(
              programs(world).reconciliation.reconcileOnce({
                executionGeneration: world.fence.executionGeneration,
              }),
            );
            yield* Deferred.await(looked);
            yield* TestClock.adjust(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS);
            return yield* Fiber.join(running);
          }),
        );

        expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
        expect(await submissionAttempts(harness, actionId)).toHaveLength(1);
        expect(await evidenceCount(harness, actionId)).toBe(0);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it('an executing action whose first lookup shows four filled and working and whose second shows the remaining six filled ends succeeded after the second pass with usage 9.94 committed', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await executingAfterSubmit(world, 'caller-delayed');
      const working = [
        accepted(actionId),
        fill(actionId, 3, 'f1', '4', '0.98'),
        orderStatus(actionId, 4, 'working', '4', '6'),
      ];
      venue.queueLookup(
        { kind: 'found', evidence: working },
        {
          kind: 'found',
          evidence: [
            ...working,
            fill(actionId, 5, 'f2', '6', '1'),
            orderStatus(actionId, 6, 'filled', '10', '0'),
          ],
        },
      );

      await reconcileOnce(world);
      const stateAfterFirst = await actionState(harness, actionId);
      await reconcileOnce(world);

      expect(stateAfterFirst).toBe('executing');
      expect(await actionState(harness, actionId)).toBe('succeeded');
      expect(await usageRows(harness, actionId)).toEqual([
        { capacity_kind: 'standing_authorization', notional: '9.94', count: 1, source: 'outcome' },
      ]);
      expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
      expect(venue.lookups).toEqual([
        { bindingId, correlationId: actionId },
        { bindingId, correlationId: actionId },
      ]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it.each(['adjusted_fill', 'fills_limit_exceeded'])(
    'an action a %s lookup moved to reconciliation_required stays there, with its reservation active and its cancellation request still attempt_recorded, after its cancel returns cancellation_pending and the same lookup repeats twice',
    async (reason) => {
      await withWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await executingAfterSubmit(world, `caller-${reason}`);
        const uncertainty = item('uncertain', 4, { reason });
        venue.queueLookup(
          {
            kind: 'found',
            evidence: [
              accepted(actionId),
              fill(actionId, 3, 'f1', '4', '0.98'),
              orderStatus(actionId, 3, 'working', '4', '6'),
            ],
          },
          { kind: 'found', evidence: [uncertainty] },
        );
        await reconcileOnce(world);
        expect(await actionState(harness, actionId)).toBe('executing');
        await reconcileOnce(world);
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');

        await requestCancellation(harness, actionId);
        venue.queueCancel(Effect.succeed([item('cancellation_pending', 5, {})]));
        await runWorkerPass(world);
        const stateAfterCancel = await actionState(harness, actionId);
        venue.queueLookup(
          { kind: 'found', evidence: [uncertainty] },
          { kind: 'unavailable' },
          { kind: 'found', evidence: [uncertainty] },
          { kind: 'unavailable' },
        );
        await reconcileOnce(world);
        await reconcileOnce(world);

        expect(stateAfterCancel).toBe('reconciliation_required');
        expect(await cancellationRequests(harness, actionId)).toMatchObject([
          { state: 'attempt_recorded' },
        ]);
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it.each([
    { state: 'pending', cancel: Effect.succeed([item('cancellation_pending', 3, {})]) },
    { state: 'ambiguous', cancel: lostResponse },
  ])(
    'a $state cancellation request becomes confirmed when the lookup of its own correlation returns cancellation_confirmed and status cancelled, and the action ends partially_succeeded',
    async ({ state, cancel }) => {
      await withWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await executingAfterSubmit(world, 'caller-open-cancel');
        await requestCancellation(harness, actionId);
        venue.queueCancel(cancel);
        await runWorkerPass(world);
        expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state }]);
        const correlationId = await cancellationCorrelation(harness, actionId);
        venue.queueLookup(
          { kind: 'unavailable' },
          { kind: 'found', evidence: sixOfTenCancelled(actionId) },
        );

        await reconcileOnce(world);

        expect(venue.lookups).toEqual([
          { bindingId, correlationId: actionId },
          { bindingId, correlationId },
        ]);
        expect(await cancellationRequests(harness, actionId)).toMatchObject([
          { state: 'confirmed' },
        ]);
        expect(await actionState(harness, actionId)).toBe('partially_succeeded');
        expect(await usageRows(harness, actionId)).toEqual([
          {
            capacity_kind: 'standing_authorization',
            notional: '5.94',
            count: 1,
            source: 'outcome',
          },
        ]);
      });
    },
  );

  it('a cancellation request left attempt_recorded because its outcome commit was refused is confirmed by the lookup of its own correlation once time is trusted again', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await executingAfterSubmit(world, 'caller-recorded-cancel');
      await requestCancellation(harness, actionId);
      await pinTrustedCheckpoint(harness);
      venue.queueCancel(
        Effect.sync(() => {
          setClockBehindLastTrusted(harness);
          return [item('cancellation_pending', 3, {})];
        }),
      );
      await runWorkerPass(world);
      expect(await cancellationRequests(harness, actionId)).toMatchObject([
        { state: 'attempt_recorded' },
      ]);
      makeTimeTrusted(harness);
      const correlationId = await cancellationCorrelation(harness, actionId);
      venue.queueLookup(
        { kind: 'unavailable' },
        { kind: 'found', evidence: sixOfTenCancelled(actionId) },
      );

      await reconcileOnce(world);

      expect(venue.lookups).toEqual([
        { bindingId, correlationId: actionId },
        { bindingId, correlationId },
      ]);
      expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state: 'confirmed' }]);
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
    });
  });

  it('an action awaiting approval whose stored record no longer parses does not stop the reconcile pass from looking up a reconciling action', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const { action: pending } = await exchangeAwaitingApproval(harness, 'caller-pending');
      const { action: scheduled } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-scheduled',
      });
      const actionId = scheduled.record.id;
      await runWorkerPass(world);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      await harness.execute(
        "UPDATE stendar_actions_records SET created_at = 'unreadable' WHERE id = ?",
        [pending.record.id],
      );

      expect(await reconcileOnce(world)).toEqual({
        lookups: 1,
        recorded: 0,
        refused: 0,
        skipped: 0,
      });
      expect(venue.lookups).toEqual([{ bindingId, correlationId: actionId }]);
    });
  });

  it('an action whose port call is in flight is skipped without a lookup while another reconciling action is still looked up, and the first pass after release looks it up', async () => {
    await withWorld(async (world) => {
      const { harness, venue, inFlight } = world;
      const { action: first } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-held',
      });
      const { action: second } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-free',
      });
      await runWorkerPass(world);
      const held = first.record.id;
      const free = second.record.id;
      const release = Effect.runSync(Deferred.make<void>());
      const holder = Effect.runFork(inFlight.runExclusive(held, Deferred.await(release)));

      const during = await reconcileOnce(world);
      const lookupsDuring = [...venue.lookups];
      Effect.runSync(Deferred.succeed(release, undefined));
      await Effect.runPromise(Fiber.join(holder));
      const after = await reconcileOnce(world);

      expect(during).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 1 });
      expect(lookupsDuring).toEqual([{ bindingId, correlationId: free }]);
      expect(after).toEqual({ lookups: 2, recorded: 0, refused: 0, skipped: 0 });
      const lookupsAfter = venue.lookups.slice(lookupsDuring.length);
      expect(lookupsAfter).toHaveLength(2);
      expect(lookupsAfter).toEqual(
        matching.arrayContaining([
          { bindingId, correlationId: held },
          { bindingId, correlationId: free },
        ]),
      );
    });
  });

  it('a reconciling action whose stored plan no longer parses is skipped and logged with its action id, while another reconciling action in the same pass is still looked up', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const { action: first } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-corrupt',
      });
      const { action: second } = await scheduleExchange(harness, {
        grant: world.grant,
        caller: 'caller-readable',
      });
      await runWorkerPass(world);
      const corrupt = first.record.id;
      const readable = second.record.id;
      await harness.execute(
        "UPDATE stendar_actions_plans SET effect_facts_json = json_set(effect_facts_json, '$.unexpected', 1) WHERE id = ?",
        [first.record.planId],
      );

      const pass = await reconcileCapturingWarnings(world);

      expect(pass.result).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(venue.lookups).toEqual([{ bindingId, correlationId: readable }]);
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]?.actionId).toBe(corrupt);
      expect(pass.warnings[0]?.error).toBe('ActionsStoredFactError');
      expect(await actionState(harness, corrupt)).toBe('reconciliation_required');
    });
  });

  it('while time is uncertain reconciliation still looks up but records nothing, and the first pass after time is trusted records the found outcome', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-clock');
      await makeTimeUncertain(harness);
      venue.queueLookup(
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
      );

      const uncertain = await reconcileOnce(world);
      const stateWhileUncertain = await actionState(harness, actionId);
      const evidenceWhileUncertain = await evidenceCount(harness, actionId);
      makeTimeTrusted(harness);
      const trusted = await reconcileOnce(world);

      expect(uncertain).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(stateWhileUncertain).toBe('reconciliation_required');
      expect(evidenceWhileUncertain).toBe(0);
      expect(trusted).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
    });
  });

  it('a cancel that gets no answer, followed by a conclusive not_found after the venue closed acceptance, cancels the action and confirms the request with one resolution audit record naming submission_not_found', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-cancel-unanswered');
      await requestCancellation(harness, actionId);
      venue.queueCancel(lostResponse);
      await runWorkerPass(world);
      expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state: 'ambiguous' }]);
      const requestId = await cancellationRequestId(harness, actionId);
      const resolvedBefore = (await auditsOf(harness, 'action.cancellation.resolved')).length;
      venue.queueLookup(absentForGood);

      await reconcileOnce(world);

      expect(await actionState(harness, actionId)).toBe('cancelled');
      expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state: 'confirmed' }]);
      const resolutions = (await auditsOf(harness, 'action.cancellation.resolved')).slice(
        resolvedBefore,
      );
      expect(resolutions).toMatchObject([
        {
          evidence: {
            actionId,
            requestId,
            outcome: 'confirmed',
            reason: 'submission_not_found',
          },
        },
      ]);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('a rejected cancel of an order the venue never received, followed by a not_found lookup after the venue closed acceptance, cancels the action, releases the reservation, and does not submit again', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-cancel-unknown');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      await recordUnknownOrderCancel(world, actionId);
      const [request] = await harness.query(
        'SELECT id FROM stendar_actions_cancellation_requests WHERE action_id = ?',
        [actionId],
      );
      venue.queueLookup({ kind: 'not_found', acceptanceClosed: true });
      venue.queueSubmit(Effect.succeed(fullTen(actionId)));

      const first = await reconcileOnce(world);
      const second = await reconcileOnce(world);

      expect(first).toEqual({ lookups: 2, recorded: 1, refused: 0, skipped: 0 });
      expect(second).toEqual({ lookups: 0, recorded: 0, refused: 0, skipped: 0 });
      expect(
        await harness.query(
          'SELECT state, terminal_cause FROM stendar_actions_records WHERE id = ?',
          [actionId],
        ),
      ).toEqual([{ state: 'cancelled', terminal_cause: 'cancellation_requested' }]);
      expect(await reservationStatuses(harness, actionId)).toEqual(['released']);
      expect(
        await harness.query(
          'SELECT kind, status FROM stendar_actions_attempts WHERE action_id = ? ORDER BY kind',
          [actionId],
        ),
      ).toEqual([
        { kind: 'cancellation', status: 'resolved' },
        { kind: 'submission', status: 'resolved' },
      ]);
      expect(venue.submits).toEqual([expectedSubmission(actionId)]);
      const closed = (await auditsOf(harness, 'action.outcome.recorded')).filter((audit) => {
        const evidence = audit.evidence as { readonly state?: string; readonly actionId?: string };
        return evidence.state === 'cancelled' && evidence.actionId === actionId;
      });
      expect(closed).toEqual([
        {
          scope: 'default',
          actor_id: 'kernel',
          evidence: {
            actionId,
            requestId: request?.id,
            previousState: 'reconciliation_required',
            state: 'cancelled',
            terminalCause: 'cancellation_requested',
            reason: 'submission_not_found',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });
});

describe('reconciliation with provider lookup requests', () => {
  it('with providerRequests true, an action with a recorded submission_accepted is looked up through lookupWithRequest with its orderRef, the submission attempt recorded time, and recorded_evidence, never through the bare lookup', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await executingAfterSubmit(world, 'caller-request-recorded');
      advanceClock(harness, 5_000);

      await reconcileWithRequests(world);

      expect(await attemptRecordedAt(harness, actionId, 'submission')).toBe(iso(financialStart));
      expect(venue.lookupRequests).toEqual([
        {
          bindingId,
          request: {
            correlationId: actionId,
            providerOrderRef: orderRef(actionId),
            attemptRecordedAt: iso(financialStart),
            referenceSource: 'recorded_evidence',
          },
        },
      ]);
      expect(venue.lookups).toEqual([]);
    });
  });

  it('with providerRequests true, an action without a recorded submission_accepted is looked up with providerOrderRef null', async () => {
    await withRequestWorld(async (world) => {
      const { venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-no-evidence');

      await reconcileWithRequests(world);

      expect(venue.lookupRequests).toEqual([
        {
          bindingId,
          request: {
            correlationId: actionId,
            providerOrderRef: null,
            attemptRecordedAt: iso(financialStart),
            referenceSource: 'recorded_evidence',
          },
        },
      ]);
      expect(venue.lookups).toEqual([]);
    });
  });

  it('with providerRequests true, the orderRef passed is that of the latest recorded submission_accepted', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-latest');
      await appendSubmissionEvidence(
        harness,
        actionId,
        [item('submission_accepted', 1, { orderRef: 'order-earlier', correlationId: actionId })],
        iso(financialStart + 1_000),
      );
      await appendSubmissionEvidence(
        harness,
        actionId,
        [item('submission_accepted', 2, { orderRef: 'order-later', correlationId: actionId })],
        iso(financialStart + 2_000),
      );

      await reconcileWithRequests(world);

      expect(venue.lookupRequests.map((call) => call.request.providerOrderRef)).toEqual([
        'order-later',
      ]);
    });
  });

  it('with providerRequests true, a recorded submission_accepted whose payload carries no valid orderRef is passed as providerOrderRef null, never as a malformed reference', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-hostile');
      const malformed = (
        payload: ProviderEvidence['payload'],
        digest: string,
      ): ProviderEvidence => ({
        kind: 'submission_accepted',
        payload,
        digest,
        executionPosture: posture,
        sourceSequence: null,
        observedAt: iso(financialStart),
      });
      await appendSubmissionEvidence(
        harness,
        actionId,
        [
          malformed({ correlationId: actionId }, '1'.repeat(64)),
          malformed({ orderRef: 'bad ref with spaces', correlationId: actionId }, '2'.repeat(64)),
          malformed({ orderRef: 42 }, '3'.repeat(64)),
        ],
        iso(financialStart + 1_000),
      );

      await reconcileWithRequests(world);

      expect(venue.lookupRequests.map((call) => call.request.providerOrderRef)).toEqual([null]);
    });
  });

  it('with providerRequests true, a found result records the outcome once and a second pass looks nothing up', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-found');
      venue.queueRequestLookup(
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
        { kind: 'found', evidence: sixOfTenTerminal(actionId) },
      );

      const first = await reconcileWithRequests(world);
      const second = await reconcileWithRequests(world);

      expect(first).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(second).toEqual({ lookups: 0, recorded: 0, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
      expect(await evidenceCount(harness, actionId)).toBe(4);
      expect(await reservationStatuses(harness, actionId)).toEqual(['consumed']);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it('with providerRequests true, a not_found result keeps the action reconciliation_required with its reservation active and makes no second submit', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-not-found');
      venue.queueRequestLookup({ kind: 'not_found', acceptanceClosed: false });

      const pass = await reconcileWithRequests(world);

      expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(await submissionAttempts(harness, actionId)).toHaveLength(1);
      expect(venue.submits).toHaveLength(1);
    });
  });

  it.each(['client_order_id', 'product', 'side', 'size'] as const)(
    'with providerRequests true, a mismatch on %s is treated as unavailable: nothing is recorded, nothing is retried, and the action keeps requiring reconciliation with its reservation active',
    async (field) => {
      await withRequestWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await uncertainAfterSubmit(world, `caller-request-mismatch-${field}`);
        venue.queueRequestLookup({ kind: 'mismatch', field });

        const pass = await reconcileWithRequests(world);

        expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
        expect(await evidenceCount(harness, actionId)).toBe(0);
        expect(await submissionAttempts(harness, actionId)).toHaveLength(1);
        expect(venue.submits).toHaveLength(1);
      });
    },
  );

  it.each([
    { outcome: 'outlives the port call timeout', lookup: Effect.never },
    { outcome: 'dies with a defect', lookup: Effect.die(new Error('binding lookup crashed')) },
  ])(
    'with providerRequests true, a lookupWithRequest that $outcome is treated as unavailable and the action keeps requiring reconciliation with its reservation active',
    async ({ lookup }) => {
      await withRequestWorld(async (world) => {
        const { harness, venue } = world;
        const actionId = await uncertainAfterSubmit(world, 'caller-request-unavailable');
        const looked = Effect.runSync(Deferred.make<void>());
        venue.queueRequestLookup(Effect.andThen(Deferred.succeed(looked, undefined), lookup));

        const pass = await withTestClock(
          Effect.gen(function* () {
            const running = yield* Effect.forkChild(
              programs(world, { providerRequests: true }).reconciliation.reconcileOnce({
                executionGeneration: world.fence.executionGeneration,
              }),
            );
            yield* Deferred.await(looked);
            yield* TestClock.adjust(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS);
            return yield* Fiber.join(running);
          }),
        );

        expect(pass).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
        expect(await actionState(harness, actionId)).toBe('reconciliation_required');
        expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
        expect(await evidenceCount(harness, actionId)).toBe(0);
        expect(venue.lookupRequests).toHaveLength(1);
      });
    },
  );

  it('with providerRequests true, the cancellation attempt is looked up with its own correlation, the recorded orderRef, and its own recorded time', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await executingAfterSubmit(world, 'caller-request-cancellation');
      await requestCancellation(harness, actionId);
      advanceClock(harness, 7_000);
      await runWorkerPassWithRequests(world);
      const correlationId = await cancellationCorrelation(harness, actionId);
      const cancellationRecordedAt = await attemptRecordedAt(harness, actionId, 'cancellation');
      expect(await cancellationRequests(harness, actionId)).toMatchObject([{ state: 'pending' }]);

      await reconcileWithRequests(world);

      expect(cancellationRecordedAt).toBe(iso(financialStart + 7_000));
      expect(venue.lookupRequests).toEqual([
        {
          bindingId,
          request: {
            correlationId: actionId,
            providerOrderRef: orderRef(actionId),
            attemptRecordedAt: iso(financialStart),
            referenceSource: 'recorded_evidence',
          },
        },
        {
          bindingId,
          request: {
            correlationId,
            providerOrderRef: orderRef(actionId),
            attemptRecordedAt: iso(financialStart + 7_000),
            referenceSource: 'recorded_evidence',
          },
        },
      ]);
      expect(venue.lookups).toEqual([]);
    });
  });

  it('with providerRequests false, a port that implements lookupWithRequest is looked up only through the bare lookup with the correlation ID, as in M3', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-flag-off');
      venue.queueLookup({ kind: 'found', evidence: sixOfTenTerminal(actionId) });
      venue.queueRequestLookup({ kind: 'mismatch', field: 'size' });

      const pass = await reconcileOnce(world);

      expect(pass).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(venue.lookups).toEqual([{ bindingId, correlationId: actionId }]);
      expect(venue.lookupRequests).toEqual([]);
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
    });
  });

  it('with providerRequests true, a port without lookupWithRequest is looked up through the bare lookup with the correlation ID, as in M3', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-request-no-member');
      venue.queueLookup({ kind: 'found', evidence: sixOfTenTerminal(actionId) });

      const pass = await reconcileWithRequests(world);

      expect(pass).toEqual({ lookups: 1, recorded: 1, refused: 0, skipped: 0 });
      expect(venue.lookups).toEqual([{ bindingId, correlationId: actionId }]);
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
    });
  });
});

describe('reconciliation and cancellation passes that hold one failing action', () => {
  it('with providerRequests true, a reconciling action whose stored evidence no longer parses is held and logged with its action id, keeps its state and reservation, and a reconciling action ordered after it is still looked up', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const { first: corrupt, second: readable } = await twoExecutingInOrder(world);
      await corruptStoredEvidence(harness, corrupt);

      const pass = await reconcileCapturingWarnings(world, { providerRequests: true });

      expect(pass.result).toEqual({ lookups: 1, recorded: 0, refused: 0, skipped: 0 });
      expect(venue.lookupRequests.map(({ request }) => request.correlationId)).toEqual([readable]);
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]?.actionId).toBe(corrupt);
      expect(pass.warnings[0]).toMatchObject({
        error: 'StorageTransactionError',
        errorCause: 'ActionsStoredFactError',
      });
      expect(await actionState(harness, corrupt)).toBe('executing');
      expect(await reservationStatuses(harness, corrupt)).toEqual(['active']);
    });
  });

  it('with providerRequests true, an awaiting cancellation request whose action evidence no longer parses stays awaiting_attempt with no attempt and is logged with its request and action ids, while a request recorded after it in the same pass is still attempted', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const { first: corrupt, second: readable } = await twoExecutingInOrder(world);
      await requestCancellation(harness, corrupt, iso(financialStart));
      await requestCancellation(harness, readable, iso(financialStart + 1_000));
      await corruptStoredEvidence(harness, corrupt);

      const pass = await runCapturingWarnings(
        programs(world, { providerRequests: true }).worker.runActionWorkerPass(
          workerPassInput(world),
        ),
      );

      expect(pass.result).toEqual({ advanced: 0, cancellationsRun: 1 });
      expect(venue.cancelRequests.map(({ access }) => access.actionId)).toEqual([readable]);
      expect(await cancellationRequests(harness, corrupt)).toEqual([
        { state: 'awaiting_attempt', attempt_id: null },
      ]);
      expect(await cancellationCorrelation(harness, corrupt)).toBeUndefined();
      expect(pass.warnings).toHaveLength(1);
      expect(pass.warnings[0]?.actionId).toBe(corrupt);
      expect(pass.warnings[0]?.cancellationRequestId).toBe(
        await cancellationRequestId(harness, corrupt),
      );
      expect(pass.warnings[0]).toMatchObject({
        error: 'StorageTransactionError',
        errorCause: 'ActionsStoredFactError',
      });
    });
  });

  it('a lookup that is interrupted ends the reconcile pass as interrupted, logs nothing, and never looks up the action ordered after it', async () => {
    await withRequestWorld(async (world) => {
      const { venue } = world;
      const { first } = await twoExecutingInOrder(world);
      venue.queueRequestLookup(Effect.interrupt);

      const { result: exit, warnings } = await runCapturingWarnings(
        Effect.exit(
          programs(world, { providerRequests: true }).reconciliation.reconcileOnce({
            executionGeneration: world.fence.executionGeneration,
          }),
        ),
      );

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(warnings).toEqual([]);
      expect(venue.lookupRequests.map(({ request }) => request.correlationId)).toEqual([first]);
    });
  });

  it('a provider cancel that is interrupted ends the worker pass as interrupted, logs nothing, and never attempts the request recorded after it', async () => {
    await withRequestWorld(async (world) => {
      const { harness, venue } = world;
      const { first, second } = await twoExecutingInOrder(world);
      await requestCancellation(harness, first, iso(financialStart));
      await requestCancellation(harness, second, iso(financialStart + 1_000));
      const cancelledActions: string[] = [];
      const interrupting: RequestWorld = {
        ...world,
        venue: {
          ...venue,
          port: {
            ...venue.port,
            cancelWithRequest: (_plan, access) =>
              Effect.suspend(() => {
                cancelledActions.push(access.actionId);
                return Effect.interrupt;
              }),
          },
        },
      };

      const { result: exit, warnings } = await runCapturingWarnings(
        Effect.exit(
          programs(interrupting, { providerRequests: true }).worker.runActionWorkerPass(
            workerPassInput(interrupting),
          ),
        ),
      );

      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(warnings).toEqual([]);
      expect(cancelledActions).toEqual([first]);
      expect(await cancellationRequests(harness, second)).toEqual([
        { state: 'awaiting_attempt', attempt_id: null },
      ]);
    });
  });
});

describe('reconciliation loop', () => {
  it('runs one reconcile pass then one expiry pass at once and one more of each after every 1,000 milliseconds, keeps going after an expiry storage fault, and ignores the restart hold', async () => {
    await withWorld(async (world) => {
      const { venue } = world;
      await uncertainAfterSubmit(world, 'caller-loop');
      await holdRestart(world);
      const lookupsAtExpiry: number[] = [];
      const expireOnce = () =>
        Effect.suspend(() => {
          lookupsAtExpiry.push(venue.lookups.length);
          return lookupsAtExpiry.length === 2
            ? Effect.fail(injectedStorageFault())
            : Effect.succeed(nothingExpired);
        });

      const observed = await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            programs(world).reconciliation.runReconciliationLoop({
              executionGeneration: world.fence.executionGeneration,
              expireOnce,
            }),
          );
          const counts: (readonly number[])[] = [];
          yield* settle;
          counts.push([...lookupsAtExpiry]);
          for (let tick = 0; tick < 2; tick += 1) {
            yield* TestClock.adjust(RECONCILIATION_INTERVAL_MILLISECONDS - 1);
            yield* settle;
            counts.push([...lookupsAtExpiry]);
            yield* TestClock.adjust(1);
            yield* settle;
            counts.push([...lookupsAtExpiry]);
          }
          yield* Fiber.interrupt(loop);
          return counts;
        }),
      );

      expect(RECONCILIATION_INTERVAL_MILLISECONDS).toBe(1_000);
      expect(observed).toEqual([[1], [1], [1, 2], [1, 2], [1, 2, 3]]);
      expect(venue.lookups).toHaveLength(3);
    });
  });

  it('ends held work before it asks about sent orders, in every round', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      await uncertainAfterSubmit(world, 'caller-loop-held-work');
      const waiting = await waitingActionsNewestFirst(harness, 101);
      await grantHumanStop(harness, globalScope);
      await stopEndingNothing(harness);
      const leftAtLookups: number[] = [];
      const lookup = Effect.promise(async () => {
        leftAtLookups.push((await idsNewestFirst(harness, 'awaiting_approval')).length);
        return { kind: 'unavailable' } as const;
      });
      venue.queueLookup(lookup, lookup);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toHaveLength(waiting.length);

      await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            programs(world).reconciliation.runReconciliationLoop({
              executionGeneration: world.fence.executionGeneration,
              expireOnce: () => Effect.succeed(nothingExpired),
            }),
          );
          while (leftAtLookups.length === 0) yield* settle;
          yield* settle;
          yield* TestClock.adjust(RECONCILIATION_INTERVAL_MILLISECONDS);
          while (leftAtLookups.length === 1) yield* settle;
          yield* Fiber.interrupt(loop);
        }),
      );

      expect(leftAtLookups).toEqual([1, 0]);
    });
  });

  it('a storage fault while recording a found outcome holds that action for the pass, the expiry pass still runs, and the next pass looks the action up again', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await uncertainAfterSubmit(world, 'caller-loop-fault');
      venue.queueLookup({ kind: 'found', evidence: sixOfTenTerminal(actionId) });
      await harness.write((context) =>
        harness.resource
          .writeTransaction(context)
          .execute(
            "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_actions_outcome_evidence BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
          ),
      );
      const lookupsAtExpiry: number[] = [];
      const expireOnce = () =>
        Effect.sync(() => {
          lookupsAtExpiry.push(venue.lookups.length);
          return nothingExpired;
        });

      const observed = await withTestClock(
        Effect.gen(function* () {
          const loop = yield* Effect.forkChild(
            programs(world).reconciliation.runReconciliationLoop({
              executionGeneration: world.fence.executionGeneration,
              expireOnce,
            }),
          );
          yield* settle;
          const first = [...lookupsAtExpiry];
          yield* TestClock.adjust(RECONCILIATION_INTERVAL_MILLISECONDS);
          yield* settle;
          yield* Fiber.interrupt(loop);
          return { first, second: [...lookupsAtExpiry] };
        }),
      );

      expect(observed).toEqual({ first: [1], second: [1, 2] });
      expect(await evidenceCount(harness, actionId)).toBe(0);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
    });
  });

  it('a defect in the expiry pass fails the loop fiber', async () => {
    await withWorld(async (world) => {
      const exit = await withTestClock(
        Effect.exit(
          programs(world).reconciliation.runReconciliationLoop({
            executionGeneration: world.fence.executionGeneration,
            expireOnce: () => Effect.die(new Error('expiry crashed')),
          }),
        ),
      );

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    });
  });
});

type ModelStep = readonly [string, ...(string | readonly string[])[]];

interface ModelEntry {
  readonly step: ModelStep;
  readonly state: string;
  readonly grant: string;
  readonly cancellation: string;
}

const modelTraces = JSON.parse(
  readFileSync(new URL('../../../../formal/conformance/traces.json', import.meta.url), 'utf8'),
) as { readonly seed: string; readonly walks: readonly (readonly ModelEntry[])[] };

const reportEvidence = (
  actionId: string,
  report: string,
  next: () => number,
  via: 'submit' | 'cancel',
): readonly ProviderEvidence[] => {
  switch (report) {
    case 'working':
      return [accepted(actionId), orderStatus(actionId, next(), 'working', '0', '10')];
    case 'succeeded':
      return [
        accepted(actionId),
        fill(actionId, next(), 'f10', '10', '1'),
        orderStatus(actionId, next(), 'filled', '10', '0'),
        ...(via === 'cancel'
          ? [item('cancellation_rejected', next(), { reason: 'already_filled' })]
          : []),
      ];
    case 'partially_succeeded':
      return via === 'cancel'
        ? [
            accepted(actionId),
            fill(actionId, next(), 'f6', '6', '1'),
            item('cancellation_confirmed', next(), { cancelledQuantity: '4' }),
            orderStatus(actionId, next(), 'cancelled', '6', '0'),
          ]
        : [
            accepted(actionId),
            fill(actionId, next(), 'f6', '6', '1'),
            orderStatus(actionId, next(), 'partially_filled_terminal', '6', '4'),
          ];
    case 'cancelled_before_fill':
      return [
        accepted(actionId),
        ...(via === 'cancel'
          ? [item('cancellation_confirmed', next(), { cancelledQuantity: '10' })]
          : []),
        orderStatus(actionId, next(), 'cancelled', '0', via === 'cancel' ? '0' : '10'),
      ];
    case 'failed':
      return [item('submission_rejected', next(), { correlationId: actionId, reason: 'rejected' })];
    default:
      throw new Error(`the replay has no evidence for the model report ${report}`);
  }
};

const CANCELLATION_STATES: Readonly<Record<string, readonly (string | undefined)[]>> = {
  none: [undefined],
  stopped: ['stopped_before_attempt'],
  awaiting: ['awaiting_attempt'],
  ambiguous: ['ambiguous'],
  final: ['confirmed', 'rejected', 'too_late'],
};

interface Replayed {
  readonly observed: readonly string[];
  readonly expected: readonly string[];
  readonly submits: number;
}

const replayWalk = async (walk: readonly ModelEntry[]): Promise<Replayed> => {
  let replayed: Replayed = { observed: [], expected: ['the walk did not run'], submits: 0 };
  await withWorld(async (world) => {
    const { harness, venue } = world;
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    let sequence = 10;
    const next = () => (sequence += 1);
    let actionId = '';
    let started = false;
    let inPass = false;
    const observed: string[] = [];
    const expected: string[] = [];
    for (const [index, entry] of walk.entries()) {
      const [label, outcome] = entry.step;
      if (label === 'Propose') {
        const { action } = await scheduleExchange(harness, {
          grant: world.grant,
          caller: 'caller-replay',
        });
        actionId = action.record.id;
      } else if (label === 'Start') {
        const report = walk.slice(index).find((later) => later.step[0] === 'SubmitReturns')
          ?.step[1];
        venue.queueSubmit(
          report === 'uncertain' || typeof report !== 'string'
            ? lostResponse
            : Effect.succeed(reportEvidence(actionId, report, next, 'submit')),
        );
        await runWorkerPass(world);
        started = true;
        inPass = true;
      } else if (label === 'RequestCancel') {
        const result = await Effect.runPromise(
          makeCancellation(dependencies(harness)).requestCancellation({
            principal: agent,
            actionId,
            idempotencyKey: `replay-cancel-${index}`,
            callerRequestId: `caller-replay-cancel-${index}`,
            operationContractDigest: 'e'.repeat(64),
          }),
        );
        if (result.kind !== 'requested' && result.kind !== 'stopped') {
          throw new Error(`the replay's cancellation request was ${result.kind}`);
        }
      } else if (label === 'CancelAttempt') {
        const report = walk.slice(index).find((later) => later.step[0] === 'CancelReturns')
          ?.step[1];
        if (typeof report !== 'string') throw new Error('a cancel attempt without its outcome');
        venue.queueCancel(
          report === 'uncertain'
            ? lostResponse
            : Effect.succeed(reportEvidence(actionId, report, next, 'cancel')),
        );
        await runWorkerPass(world);
        inPass = true;
      } else if (label === 'SubmitReturns' || label === 'CancelReturns') {
        inPass = false;
      } else if (label === 'Lookup') {
        const [kind, detail] = outcome as readonly string[];
        venue.queueLookup(
          kind === 'found'
            ? { kind: 'found', evidence: reportEvidence(actionId, String(detail), next, 'submit') }
            : { kind: 'not_found', acceptanceClosed: detail === 'closed' },
        );
        await reconcileOnce(world);
      }
      if (inPass) continue;
      const statuses = await reservationStatuses(harness, actionId);
      const [request] = await harness.query(
        'SELECT state FROM stendar_actions_cancellation_requests WHERE action_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
        [actionId],
      );
      const where = `step ${index} ${JSON.stringify(entry.step)}`;
      observed.push(
        `${where}: ${String(await actionState(harness, actionId))} grant=${started ? (statuses.at(-1) ?? 'none') : '-'} cancellation=${CANCELLATION_STATES[entry.cancellation]?.includes(request?.state as string | undefined) ? entry.cancellation : String(request?.state)}`,
      );
      expected.push(
        `${where}: ${entry.state} grant=${started ? entry.grant : '-'} cancellation=${entry.cancellation}`,
      );
    }
    replayed = { observed, expected, submits: venue.submits.length };
  });
  return replayed;
};

describe(`conformance with the model's walks (seed ${modelTraces.seed})`, () => {
  it.each(modelTraces.walks.map((walk, index) => [index, walk] as const))(
    'walk %i ends in the state the model gives after every step',
    async (_index, walk) => {
      const { observed, expected, submits } = await replayWalk(walk);

      expect(observed).toEqual(expected);
      expect(submits).toBe(1);
    },
  );
});

const entry = (
  step: ModelStep,
  state: string,
  grant: string,
  cancellation: string,
): ModelEntry => ({
  step,
  state,
  grant,
  cancellation,
});

const sentWith = (report: 'working' | 'uncertain'): readonly ModelEntry[] => [
  entry(['Propose'], 'scheduled', 'active', 'none'),
  entry(['Start', 'reserved'], 'scheduled', 'active', 'none'),
  entry(['Commit', 'committed'], 'executing', 'active', 'none'),
  entry(['Submit'], 'executing', 'active', 'none'),
  report === 'working'
    ? entry(['SubmitReturns', 'working'], 'executing', 'active', 'none')
    : entry(['SubmitReturns', 'uncertain'], 'reconciliation_required', 'active', 'none'),
];

const unconfirmed = sentWith('uncertain');
const cancelRequested = entry(['RequestCancel'], 'reconciliation_required', 'active', 'awaiting');
const cancelAttempted = entry(['CancelAttempt'], 'reconciliation_required', 'active', 'attempted');

const endings: readonly (readonly [string, readonly ModelEntry[]])[] = [
  [
    'a lookup that finds the order cancelled before a fill, with a cancellation still waiting',
    [
      ...sentWith('working'),
      entry(['RequestCancel'], 'executing', 'active', 'awaiting'),
      entry(['Lookup', ['found', 'cancelled_before_fill']], 'cancelled', 'released', 'final'),
    ],
  ],
  [
    'two lookups that find the order working, then one that finds it cancelled before a fill',
    [
      ...unconfirmed,
      entry(['Lookup', ['found', 'working']], 'executing', 'active', 'none'),
      entry(['Lookup', ['found', 'working']], 'executing', 'active', 'none'),
      entry(['Lookup', ['found', 'cancelled_before_fill']], 'cancelled', 'released', 'none'),
    ],
  ],
  [
    'a cancellation answered with an order cancelled before a fill',
    [
      ...unconfirmed,
      cancelRequested,
      cancelAttempted,
      entry(['CancelReturns', 'cancelled_before_fill'], 'cancelled', 'released', 'final'),
    ],
  ],
  [
    'a lookup that finds the order filled',
    [...unconfirmed, entry(['Lookup', ['found', 'succeeded']], 'succeeded', 'consumed', 'none')],
  ],
  [
    'a lookup that finds no order once none can arrive, with a cancellation still waiting',
    [
      ...unconfirmed,
      cancelRequested,
      entry(['Lookup', ['not_found', 'closed']], 'cancelled', 'released', 'final'),
    ],
  ],
  [
    'a lookup that finds the order rejected after a cancellation without an answer',
    [
      ...unconfirmed,
      cancelRequested,
      cancelAttempted,
      entry(['CancelReturns', 'uncertain'], 'reconciliation_required', 'active', 'ambiguous'),
      entry(['Lookup', ['found', 'failed']], 'failed', 'released', 'final'),
    ],
  ],
];

describe("endings that stay covered whichever of the model's walks are kept", () => {
  it.each(endings)('%s', async (_name, walk) => {
    const { observed, expected, submits } = await replayWalk(walk);

    expect(observed).toEqual(expected);
    expect(submits).toBe(1);
  });
});
