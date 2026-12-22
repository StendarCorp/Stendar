import { Effect, Exit, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExecutionUncertain,
  type ActionAttempt,
  type ActionCoverage,
  type EffectExecutionPort,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  createActionRecord,
  markCancellationAttemptRecorded,
  recordCancellationAttempt,
  recordCancellationRequest,
  resolveCancellationRequest,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { capacityTotals } from '@stendar/control/authority/reservations/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import {
  applyAcceptedStandingAuthorization,
  revokeStandingAuthorization,
} from '@stendar/control/authority/standing-authorizations/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  BOOKS_PERSISTENCE_DEFINITIONS,
  applyExchangeConsequences,
} from '@stendar/control/books/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  boundedPortCall,
  makeInFlightPortCalls,
  makeOutcomeRecording,
  portForPlan,
  type OutcomeRecordingInput,
} from '@stendar/control/coordination/outcome-recording';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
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
  ExchangeEnvelopeV2Schema,
  exchangeBooksOrderId,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
  type ExchangeCapabilityFacts,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const bindingId = 'verification-venue';
const validUntil = financialStart + 900_000;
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

const limitBuy = (input: {
  readonly quantity: string;
  readonly limitPrice: string;
  readonly feeBound: string;
}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'default',
    accountId: 'venue-account-1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: input.quantity,
    orderType: 'limit',
    limitPrice: input.limitPrice,
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: input.feeBound,
    feeRate: null,
    completion: { kind: 'exact', quantity: input.quantity },
    executionBinding: {
      bindingId,
      revision: 1,
      capabilityDigest: 'ab'.repeat(32),
      connectorId: null,
    },
    executionPosture: posture,
    requiredRecoveryStrength: 'conclusive_lookup',
    validUntil: iso(validUntil),
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });

const tenAtOne = limitBuy({ quantity: '10', limitPrice: '1', feeBound: '0.04' });
const sevenAtOne = limitBuy({ quantity: '7', limitPrice: '1', feeBound: '0.04' });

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

const advanceGeneration = (harness: FinancialHarness) =>
  harness.write((context) =>
    advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  );

const createGrant = async (harness: FinancialHarness, amount: string, requestDigit = '1') => {
  const requestId = controlChangeRequestId(`ccr_${requestDigit.repeat(32)}`);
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
            accounts: {
              kind: 'list',
              values: ['venue-account-1', `venue-account-grant-${requestDigit}`],
            },
            instruments: { kind: 'list', values: ['VTK-USD'] },
            sides: { kind: 'any' },
            executionPostures: { kind: 'list', values: [posture] },
            executionBindings: { kind: 'any' },
            perActionNotional: { kind: 'bounded', amount },
            rollingNotional: { kind: 'bounded', amount, windowMilliseconds: day },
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
        callerRequestId: `caller-grant-${requestDigit}`,
        assignment: null,
      },
    }),
  );
  const rows = await harness.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [requestId],
  );
  return standingAuthorizationId(String(rows[0]?.id));
};

const grantCoverage = (id: string): ActionCoverage => ({
  kind: 'standing_authorization',
  standingAuthorizationId: id,
  standingAuthorizationVersion: 1,
});

interface ExecutingAction {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly attempt: ActionAttempt;
}

const executionStartFor = (harness: FinancialHarness) =>
  makeExecutionStart({
    ...dependencies(harness),
    materialBuilders: {},
    runtimeInstanceId: 'runtime-outcome',
  });

const scheduleExchange = async (
  harness: FinancialHarness,
  input: {
    readonly grant: string;
    readonly envelope: ExchangeEnvelopeV2;
    readonly caller: string;
    readonly coverageCutoff?: number;
  },
): Promise<{ readonly action: ActionRow; readonly plan: StoredPlan }> => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope: input.envelope,
        digest: exchangePlanDigestV2(input.envelope),
        effectFacts: exchangeEffectFactsV2(input.envelope),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: input.envelope.validUntil,
      },
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const scheduled = await harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: input.caller,
      coverageCutoff: input.coverageCutoff ?? 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: grantCoverage(input.grant),
      },
      recordedAt: iso(financialStart),
    }),
  );
  return { action: scheduled, plan: stored.plan };
};

const startReserved = async (harness: FinancialHarness, actionId: string, fence: Fence) => {
  const start = await Effect.runPromise(
    executionStartFor(harness).startExecution({
      actionId,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  return start;
};

const commitReserved = async (
  harness: FinancialHarness,
  actionId: string,
  claim: Awaited<ReturnType<typeof startReserved>>['claim'],
) => {
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(harness)).commitAttempt({
      actionId,
      claim,
      bindingId,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  return committed;
};

const executingAction = async (
  harness: FinancialHarness,
  input: {
    readonly fence: Fence;
    readonly grant: string;
    readonly envelope: ExchangeEnvelopeV2;
    readonly caller: string;
  },
): Promise<ExecutingAction> => {
  const { action: scheduled, plan } = await scheduleExchange(harness, input);
  const start = await startReserved(harness, scheduled.record.id, input.fence);
  const committed = await commitReserved(harness, scheduled.record.id, start.claim);
  return { action: committed.action, plan, attempt: committed.attempt };
};

const maximumGrantSequence = async (harness: FinancialHarness): Promise<number> => {
  const sequence = (
    await harness.query(
      'SELECT MAX(sequence) AS sequence FROM stendar_authority_standing_authorizations',
    )
  )[0]?.sequence;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error('expected a standing authorization sequence');
  }
  return sequence;
};

const executingAfterAbandonedGrant = async (
  harness: FinancialHarness,
  input: {
    readonly fence: Fence;
    readonly abandonedGrant: string;
    readonly liveGrant: string;
    readonly envelope: ExchangeEnvelopeV2;
    readonly caller: string;
  },
): Promise<ExecutingAction> => {
  const { action: scheduled, plan } = await scheduleExchange(harness, {
    grant: input.abandonedGrant,
    envelope: input.envelope,
    caller: input.caller,
    coverageCutoff: await maximumGrantSequence(harness),
  });
  await startReserved(harness, scheduled.record.id, input.fence);
  const revoked = await harness.write((context) =>
    revokeStandingAuthorization(context, {
      access: harness.access,
      id: standingAuthorizationId(input.abandonedGrant),
      expectedVersion: 1,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );
  if (revoked.kind !== 'revoked') throw new Error(`expected a revoked grant ${revoked.kind}`);
  const released = await Effect.runPromise(
    executionStartFor(harness).releaseExecutionStart({ actionId: scheduled.record.id }),
  );
  if (released.kind !== 'released') throw new Error(`expected a released start ${released.kind}`);
  const restarted = await startReserved(harness, scheduled.record.id, input.fence);
  const committed = await commitReserved(harness, scheduled.record.id, restarted.claim);
  const coverage = committed.action.record.coverage;
  if (
    coverage.kind !== 'standing_authorization' ||
    coverage.standingAuthorizationId !== input.liveGrant
  ) {
    throw new Error(`expected the live grant, received ${coverage.kind}`);
  }
  return { action: committed.action, plan, attempt: committed.attempt };
};

type EvidenceOrdering = ExchangeCapabilityFacts['ordering'];

const recordingPort = (
  interpreted: (readonly ProviderEvidence[])[],
  ordering: EvidenceOrdering = 'source_sequence',
): EffectExecutionPort => ({
  effectType: 'exchange',
  bindingId,
  prepare: () => Effect.die(new Error('outcome recording never prepares')),
  submit: () => Effect.die(new Error('outcome recording never submits')),
  cancel: () => Effect.die(new Error('outcome recording never cancels')),
  lookup: () => Effect.die(new Error('outcome recording never looks up')),
  observe: () => Effect.die(new Error('outcome recording never observes')),
  interpret: (plan, evidence) => {
    interpreted.push(evidence);
    return interpretExchangeEvidence({
      plan,
      envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
      evidence,
      facts: { ordering, maximumFillsPerOrder: 10 },
    });
  },
});

const recording = (
  harness: FinancialHarness,
  interpreted: (readonly ProviderEvidence[])[] = [],
  ordering: EvidenceOrdering = 'source_sequence',
) =>
  makeOutcomeRecording({ ...dependencies(harness), ports: [recordingPort(interpreted, ordering)] });

const actionOf = (result: Awaited<ReturnType<typeof commitOutcome>>): ActionRow => {
  if (result.kind !== 'recorded' && result.kind !== 'unchanged') {
    throw new Error(`expected a recorded outcome ${result.kind}`);
  }
  return result.action;
};

const commitOutcome = (
  harness: FinancialHarness,
  input: OutcomeRecordingInput,
  interpreted: (readonly ProviderEvidence[])[] = [],
) => Effect.runPromise(recording(harness, interpreted).commitOutcome(input));

const attemptOutcome = (harness: FinancialHarness, input: OutcomeRecordingInput) =>
  Effect.runPromise(Effect.result(recording(harness).commitOutcome(input)));

const outcomeInput = (
  executing: ExecutingAction,
  fence: Fence,
  evidence: readonly ProviderEvidence[],
  overrides: Partial<OutcomeRecordingInput> = {},
): OutcomeRecordingInput => ({
  actionId: executing.action.record.id,
  attemptId: executing.attempt.id,
  evidence,
  uncertain: false,
  executionGeneration: fence.executionGeneration,
  ...overrides,
});

type PayloadOf<Kind extends ProviderEvidenceKind> = Parameters<
  typeof exchangeEvidence<Kind>
>[0]['payload'];

const evidenceAt = <Kind extends ProviderEvidenceKind>({
  kind,
  payload,
  sourceSequence,
  secondsAfterStart,
}: {
  readonly kind: Kind;
  readonly payload: PayloadOf<Kind>;
  readonly sourceSequence: number | null;
  readonly secondsAfterStart: number;
}) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: iso(financialStart + secondsAfterStart * 1_000),
    executionPosture: posture,
  });

const item = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  sourceSequence: number,
  payload: PayloadOf<Kind>,
) => evidenceAt({ kind, payload, sourceSequence, secondsAfterStart: sourceSequence });

const unsequenced = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  secondsAfterStart: number,
  payload: PayloadOf<Kind>,
) => evidenceAt({ kind, payload, sourceSequence: null, secondsAfterStart });

const accepted = (action: ActionRow, orderRef = 'v-1', sequence = 1) =>
  item('submission_accepted', sequence, { orderRef, correlationId: action.record.id });

const fill = (
  sequence: number,
  fillRef: string,
  quantity: string,
  price: string,
  fee: string,
  orderRef = 'v-1',
) => item('fill', sequence, { orderRef, fillRef, quantity, price, fee, feeAsset: 'USD' });

const orderStatus = (
  sequence: number,
  status: 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled',
  filledQuantity: string,
  remainingQuantity: string,
  orderRef = 'v-1',
) => item('order_status', sequence, { orderRef, status, filledQuantity, remainingQuantity });

const fullFill = (action: ActionRow) => [
  accepted(action),
  fill(2, 'v-1-f1', '10', '1', '0.01'),
  orderStatus(3, 'filled', '10', '0'),
];

const requestCancellation = async (harness: FinancialHarness, action: ActionRow) => {
  const requested = await harness.write((context) =>
    recordCancellationRequest(context, {
      access: harness.access,
      actionId: action.record.id,
      requester: agent,
      callerRequestId: 'caller-cancel-1',
      recordedAt: iso(financialStart),
    }),
  );
  if (requested.kind !== 'after_attempt') throw new Error(`expected a request ${requested.kind}`);
  return requested.request;
};

const cancellationAttempt = async (harness: FinancialHarness, action: ActionRow, fence: Fence) => {
  const request = await requestCancellation(harness, action);
  const attempt = await harness.write((context) => {
    const recorded = recordCancellationAttempt(context, {
      access: harness.access,
      actionId: action.record.id,
      executionGeneration: fence.executionGeneration,
      recordedAt: iso(financialStart),
    });
    if (recorded.kind !== 'recorded') throw new Error('expected a cancellation attempt');
    markCancellationAttemptRecorded(context, {
      access: harness.access,
      requestId: request.id,
      attemptId: recorded.attempt.id,
      recordedAt: iso(financialStart),
    });
    return recorded.attempt;
  });
  return { request, attempt };
};

const actionRow = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, version, filled_quantity, unfilled_quantity, incurred_fees, objective_met FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];

const reservationRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_kind, notional, count, status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const usageRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_kind, notional, count, above_limit, source FROM stendar_authority_usage WHERE action_id = ? ORDER BY sequence',
    [actionId],
  );

const usageByCapacity = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_ref, notional, count, above_limit, source FROM stendar_authority_usage WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const claimStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT status FROM stendar_actions_claims WHERE action_id = ?', [actionId])
  ).map((row) => row.status);

const evidenceCount = async (harness: FinancialHarness) =>
  (await harness.query('SELECT COUNT(*) AS count FROM stendar_actions_outcome_evidence'))[0]?.count;

const fillRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT f.quantity, f.price, e.amount FROM stendar_books_fills f JOIN stendar_books_fees e ON e.fill_id = f.fill_id WHERE f.action_id = ? ORDER BY f.rowid',
    [actionId],
  );

const booksOrder = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    `SELECT o.status, o.filled_quantity,
            (SELECT COUNT(*) FROM stendar_books_acquisitions a WHERE a.order_id = o.order_id) AS acquisitions,
            (SELECT COUNT(*) FROM stendar_books_contradictions c WHERE c.subject_kind = 'order' AND c.subject_id = o.order_id) AS contradictions
     FROM stendar_books_orders o WHERE o.action_id = ?`,
    [actionId],
  );

const booksCounts = async (harness: FinancialHarness, actionId: string) => {
  const counts: Record<string, unknown> = {};
  for (const table of [
    'stendar_books_orders',
    'stendar_books_fills',
    'stendar_books_fees',
    'stendar_books_acquisitions',
  ]) {
    counts[table] = (
      await harness.query(`SELECT COUNT(*) AS count FROM ${table} WHERE action_id = ?`, [actionId])
    )[0]?.count;
  }
  return counts;
};

const cancellationStates = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state FROM stendar_actions_cancellation_requests WHERE action_id = ? ORDER BY created_at, rowid',
      [actionId],
    )
  ).map((row) => row.state);

const standingWindow = (harness: FinancialHarness, grant: string) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        capacityTotals(context, {
          access: harness.access,
          capacity: { kind: 'standing_authorization', ref: standingAuthorizationId(grant) },
          windowMilliseconds: day,
          now: financialStart,
        }),
      ),
    ),
  );

const standingWindowCount = (harness: FinancialHarness, grant: string) =>
  standingWindow(harness, grant).then((totals) => totals.count);

const audits = async (harness: FinancialHarness, eventType: string) =>
  (
    await harness.query(
      'SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map((row) => ({
    scope: row.scope,
    actorId: row.actor_id,
    evidence: JSON.parse(String(row.evidence_json)) as Record<string, unknown>,
  }));

const timedWorking = (filledQuantity: '0' | '4') =>
  ({
    orderRef: 'v-1',
    status: 'working',
    filledQuantity,
    remainingQuantity: filledQuantity === '0' ? '10' : '6',
  }) as const;

const timedPartialFill = {
  orderRef: 'v-1',
  fillRef: 'v-1-f1',
  quantity: '4',
  price: '1',
  fee: '0.01',
  feeAsset: 'USD',
} as const;

const cancellationPayloads = {
  cancellation_rejected: { reason: 'venue_busy' },
  cancellation_pending: {},
  cancellation_confirmed: { cancelledQuantity: '0' },
  cancellation_irreversible: {},
} as const;

const cancellationPairs = [
  ['cancellation_rejected', 'cancellation_pending'],
  ['cancellation_rejected', 'cancellation_confirmed'],
  ['cancellation_rejected', 'cancellation_irreversible'],
  ['cancellation_pending', 'cancellation_confirmed'],
  ['cancellation_pending', 'cancellation_irreversible'],
  ['cancellation_confirmed', 'cancellation_irreversible'],
] as const;

const timestampInterpretation = (plan: StoredPlan, evidence: readonly ProviderEvidence[]) => {
  const interpretation = interpretExchangeEvidence({
    plan,
    envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
    evidence,
    facts: { ordering: 'provider_timestamp', maximumFillsPerOrder: 10 },
  });
  return {
    status: interpretation.status,
    exposure: interpretation.exposure,
    financialResult: interpretation.financialResult,
    cancellation: interpretation.cancellation,
    fills: interpretation.books?.fills ?? [],
  };
};

const timestampRecorder = (harness: FinancialHarness, executing: ExecutingAction, fence: Fence) => {
  const supplied: ProviderEvidence[] = [];
  const interpreted: (readonly ProviderEvidence[])[] = [];
  return {
    record: (evidence: readonly ProviderEvidence[]) => {
      supplied.push(...evidence);
      return Effect.runPromise(
        recording(harness, interpreted, 'provider_timestamp').commitOutcome(
          outcomeInput(executing, fence, evidence),
        ),
      );
    },
    storedAndSupplied: () => ({
      stored: timestampInterpretation(executing.plan, interpreted.at(-1) ?? []),
      supplied: timestampInterpretation(executing.plan, supplied),
    }),
  };
};

const stateOfStatus: Readonly<Record<string, string>> = {
  working: 'executing',
  uncertain: 'reconciliation_required',
};

const timestampAction = async (
  harness: FinancialHarness,
  caller: string,
  envelope: ExchangeEnvelopeV2 = tenAtOne,
) => {
  const fence = await prepareWorld(harness);
  const grant = await createGrant(harness, '20');
  const executing = await executingAction(harness, { fence, grant, envelope, caller });
  return {
    fence,
    executing,
    actionId: executing.action.record.id,
    ...timestampRecorder(harness, executing, fence),
  };
};

const uncertainAfterWorking = async (harness: FinancialHarness, caller: string) => {
  const timed = await timestampAction(harness, caller);
  await timed.record([
    unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: timed.actionId }),
    unsequenced('order_status', 2, timedWorking('0')),
  ]);
  await timed.record([unsequenced('lookup_not_found', 3, { acceptanceClosed: true })]);
  const state = (await actionRow(harness, timed.actionId))?.state;
  if (state !== 'reconciliation_required') {
    throw new Error(`expected reconciliation_required, received ${String(state)}`);
  }
  return timed;
};

const evidenceTimeline = async (harness: FinancialHarness) =>
  (
    await harness.query(
      'SELECT evidence_kind, observed_at FROM stendar_actions_outcome_evidence ORDER BY sequence',
    )
  ).map((row) => [row.evidence_kind, row.observed_at]);

const outcomeAuditCounts = async (harness: FinancialHarness) =>
  (await audits(harness, 'action.outcome.recorded')).map(({ evidence }) => [
    evidence.state,
    evidence.appendedEvidence,
    evidence.duplicateEvidence,
  ]);

afterEach(() => {
  removeFinancialDatabases();
});

describe('outcome recording transition', () => {
  it('a six-of-ten fill with four confirmed cancelled ends partially succeeded, commits 5.94 of usage, and confirms the request', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-six',
      });
      const { action } = executing;
      const working = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(action),
          fill(2, 'v-1-f1', '4', '0.98', '0.01'),
          fill(3, 'v-1-f2', '2', '1', '0.01'),
        ]),
      );
      const cancellation = await cancellationAttempt(harness, action, fence);

      const final = await commitOutcome(
        harness,
        outcomeInput(
          executing,
          fence,
          [
            item('cancellation_confirmed', 4, { cancelledQuantity: '4' }),
            orderStatus(5, 'cancelled', '6', '0'),
          ],
          { attemptId: cancellation.attempt.id },
        ),
      );

      expect(working.kind).toBe('recorded');
      expect(final.kind).toBe('recorded');
      expect(await actionRow(harness, action.record.id)).toMatchObject({
        state: 'partially_succeeded',
        filled_quantity: '6',
        unfilled_quantity: '4',
        incurred_fees: '0.02',
        objective_met: 0,
      });
      expect(await usageRows(harness, action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '5.94',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect((await reservationRows(harness, action.record.id)).map((row) => row.status)).toEqual([
        'consumed',
      ]);
      expect(await booksCounts(harness, action.record.id)).toEqual({
        stendar_books_orders: 1,
        stendar_books_fills: 2,
        stendar_books_fees: 2,
        stendar_books_acquisitions: 1,
      });
      expect(
        await harness.query('SELECT quantity FROM stendar_books_acquisitions WHERE action_id = ?', [
          action.record.id,
        ]),
      ).toEqual([{ quantity: '6' }]);
      expect(await cancellationStates(harness, action.record.id)).toEqual(['confirmed']);
      expect(
        (await audits(harness, 'action.cancellation.resolved')).map((row) => row.evidence.outcome),
      ).toEqual(['confirmed']);
    });
  });

  it('a full fill with no cancellation evidence ends succeeded and resolves an awaiting request too_late once', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-complete',
      });
      const request = await requestCancellation(harness, executing.action);

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, fullFill(executing.action)),
      );

      expect(result.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('succeeded');
      expect(await claimStatuses(harness, executing.action.record.id)).toEqual(['released']);
      expect(await cancellationStates(harness, executing.action.record.id)).toEqual(['too_late']);
      expect(await audits(harness, 'action.cancellation.resolved')).toEqual([
        {
          scope: 'default',
          actorId: 'kernel',
          evidence: {
            actionId: executing.action.record.id,
            requestId: request.id,
            outcome: 'too_late',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('irreversible cancellation evidence resolves the request too_late while the order keeps working', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-irreversible',
      });
      await commitOutcome(harness, outcomeInput(executing, fence, [accepted(executing.action)]));
      const cancellation = await cancellationAttempt(harness, executing.action, fence);

      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [item('cancellation_irreversible', 2, {})], {
          attemptId: cancellation.attempt.id,
        }),
      );

      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('executing');
      expect(await cancellationStates(harness, executing.action.record.id)).toEqual(['too_late']);
      expect(
        (await audits(harness, 'action.cancellation.resolved')).map((row) => row.evidence.outcome),
      ).toEqual(['too_late']);
    });
  });

  it('a rejected submission ends failed with provider_rejected and releases every reservation', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-rejected',
      });

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          item('submission_rejected', 1, {
            correlationId: executing.action.record.id,
            reason: 'insufficient_balance',
          }),
        ]),
      );

      expect(result.kind).toBe('recorded');
      expect(await actionRow(harness, executing.action.record.id)).toMatchObject({
        state: 'failed',
        terminal_cause: 'provider_rejected',
      });
      expect(
        (await reservationRows(harness, executing.action.record.id)).map((row) => row.status),
      ).toEqual(['released']);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([]);
    });
  });

  it('an uncertain port call moves the action to reconciliation_required, keeps every reservation active, and writes no usage', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-uncertain',
      });
      await requestCancellation(harness, executing.action);
      const interpreted: (readonly ProviderEvidence[])[] = [];

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [], { uncertain: true }),
        interpreted,
      );

      expect(result.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe(
        'reconciliation_required',
      );
      expect(await reservationRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '10.04',
          count: 1,
          status: 'active',
        },
      ]);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([]);
      expect(await claimStatuses(harness, executing.action.record.id)).toEqual(['active']);
      expect(await cancellationStates(harness, executing.action.record.id)).toEqual([
        'awaiting_attempt',
      ]);
      expect(await audits(harness, 'action.cancellation.resolved')).toEqual([]);
      expect(interpreted).toEqual([]);
    });
  });

  it('replaying recorded evidence returns unchanged with one set of books facts, one usage row, and one outcome audit', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-replay',
      });
      const input = outcomeInput(executing, fence, fullFill(executing.action));

      const first = await commitOutcome(harness, input);
      const replay = await commitOutcome(harness, input);

      const recorded = await actionRow(harness, executing.action.record.id);
      expect(first.kind).toBe('recorded');
      expect(replay).toEqual({ kind: 'unchanged', action: actionOf(first) });
      expect(recorded?.version).toBe(actionOf(first).record.version);
      expect(await evidenceCount(harness)).toBe(3);
      expect(await booksCounts(harness, executing.action.record.id)).toEqual({
        stendar_books_orders: 1,
        stendar_books_fills: 1,
        stendar_books_fees: 1,
        stendar_books_acquisitions: 1,
      });
      expect(await usageRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '10.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(await audits(harness, 'action.outcome.recorded')).toEqual([
        {
          scope: 'default',
          actorId: 'kernel',
          evidence: {
            actionId: executing.action.record.id,
            attemptId: executing.attempt.id,
            previousState: 'executing',
            state: 'succeeded',
            filledQuantity: '10',
            unfilledQuantity: '0',
            incurredFees: '0.01',
            objectiveMet: true,
            cancellation: 'none',
            contradictionIds: [],
            appendedEvidence: 3,
            duplicateEvidence: 0,
            afterTerminal: false,
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('two order statuses with one sequence and different values move the action to reconciliation_required and keep its reservation', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-contested',
      });

      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          orderStatus(2, 'working', '0', '10'),
          orderStatus(2, 'cancelled', '0', '10'),
        ]),
      );

      expect((await actionRow(harness, executing.action.record.id))?.state).toBe(
        'reconciliation_required',
      );
      expect(
        (await reservationRows(harness, executing.action.record.id)).map((row) => row.status),
      ).toEqual(['active']);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([]);
    });
  });

  it('a not-found lookup at the instant of a filled status holds the whole reservation until the next lookup repeats the filled status, which settles the actual cost once', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record } = await timestampAction(harness, 'caller-tied-filled', sevenAtOne);
      const acceptance = { orderRef: 'v-1', correlationId: actionId } as const;
      const wholeFill = { ...timedPartialFill, quantity: '7' } as const;
      const filled = {
        orderRef: 'v-1',
        status: 'filled',
        filledQuantity: '7',
        remainingQuantity: '0',
      } as const;
      const lookedUp = (secondsAfterStart: number) => [
        unsequenced('submission_accepted', secondsAfterStart, acceptance),
        unsequenced('fill', secondsAfterStart, wholeFill),
        unsequenced('order_status', secondsAfterStart, filled),
      ];
      const recorded = async () => ({
        state: (await actionRow(harness, actionId))?.state,
        reservations: (await reservationRows(harness, actionId)).map((row) => [
          row.notional,
          row.status,
        ]),
        usage: (await usageRows(harness, actionId)).map((row) => [row.notional, row.count]),
        books: (await booksOrder(harness, actionId)).map((row) => [row.status, row.contradictions]),
        audited: (await audits(harness, 'action.outcome.recorded')).map(
          ({ evidence }) => evidence.state,
        ),
        evidence: await evidenceCount(harness),
      });
      const settled = {
        state: 'succeeded',
        reservations: [['7.04', 'consumed']],
        usage: [['7.01', 1]],
        books: [['filled', 0]],
        audited: ['reconciliation_required', 'succeeded'],
        evidence: 7,
      };

      await record([
        unsequenced('submission_accepted', 1, acceptance),
        unsequenced('fill', 2, wholeFill),
        unsequenced('order_status', 3, filled),
        unsequenced('lookup_not_found', 3, { acceptanceClosed: true }),
      ]);
      expect(await recorded()).toEqual({
        state: 'reconciliation_required',
        reservations: [['7.04', 'active']],
        usage: [],
        books: [['working', 0]],
        audited: ['reconciliation_required'],
        evidence: 4,
      });

      await record(lookedUp(4));
      expect(await recorded()).toEqual(settled);

      await record(lookedUp(5));
      expect(await recorded()).toEqual(settled);
    });
  });

  it.each(
    (['source_sequence', 'provider_timestamp'] as const).flatMap((ordering) =>
      [
        { newer: 'a repeated acceptance', filled: '0', settled: 'cancelled', usage: [] },
        {
          newer: 'a late partial fill',
          filled: '6',
          settled: 'partially_succeeded',
          usage: [['6.01', 1]],
        },
      ].map((shape) => ({ ordering, ...shape })),
    ),
  )(
    'an ended order beside a not-found lookup keeps its reservation when $newer follows, and the next status settles it once, under $ordering ordering',
    async ({ ordering, filled, settled, usage }) => {
      await withFinancialDatabase(async (harness) => {
        const { executing, fence, actionId } = await timestampAction(harness, 'caller-ended');
        const at = ordering === 'source_sequence' ? item : unsequenced;
        const record = (evidence: readonly ProviderEvidence[]) =>
          Effect.runPromise(
            recording(harness, [], ordering).commitOutcome(
              outcomeInput(executing, fence, evidence),
            ),
          );
        const recorded = async () => ({
          state: (await actionRow(harness, actionId))?.state,
          reservations: (await reservationRows(harness, actionId)).map((row) => row.status),
          usage: (await usageRows(harness, actionId)).map((row) => [row.notional, row.count]),
          books: (await booksOrder(harness, actionId)).map((row) => row.status),
        });
        const acceptance = { orderRef: 'v-1', correlationId: actionId } as const;
        const ended = {
          orderRef: 'v-1',
          status: 'cancelled',
          filledQuantity: filled,
          remainingQuantity: filled === '0' ? '10' : '4',
        } as const;
        const open = {
          state: 'reconciliation_required',
          reservations: ['active'],
          usage: [],
          books: ['working'],
        };

        await record([
          at('submission_accepted', 1, acceptance),
          at('order_status', 3, ended),
          at('lookup_not_found', 3, { acceptanceClosed: true }),
        ]);
        expect(await recorded()).toEqual(open);

        await record(
          filled === '0'
            ? [at('submission_accepted', 4, acceptance)]
            : [at('fill', 4, { ...timedPartialFill, quantity: filled })],
        );
        expect(await recorded()).toEqual(open);

        for (const position of [5, 6]) {
          await record([at('order_status', position, ended)]);
          expect(await recorded()).toEqual({
            state: settled,
            reservations: [filled === '0' ? 'released' : 'consumed'],
            usage,
            books: [filled === '0' ? 'cancelled' : 'partially_filled_terminal'],
          });
        }
      });
    },
  );

  it('an order the venue cancelled closes and releases its reservation while its conflicting cancellation answers leave the request ambiguous', async () => {
    await withFinancialDatabase(async (harness) => {
      const { executing, fence, actionId, record } = await timestampAction(
        harness,
        'caller-tied-cancel',
      );
      await cancellationAttempt(harness, executing.action, fence);

      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('cancellation_rejected', 2, { reason: 'venue_busy' }),
        unsequenced('cancellation_confirmed', 2, { cancelledQuantity: '10' }),
        unsequenced('order_status', 3, {
          orderRef: 'v-1',
          status: 'cancelled',
          filledQuantity: '0',
          remainingQuantity: '10',
        }),
      ]);

      expect(await cancellationStates(harness, actionId)).toEqual(['ambiguous']);
      expect(
        (await audits(harness, 'action.outcome.recorded')).map(({ evidence }) => [
          evidence.state,
          evidence.cancellation,
        ]),
      ).toEqual([['cancelled', 'ambiguous']]);
      expect(
        (await audits(harness, 'action.cancellation.resolved')).map(
          ({ evidence }) => evidence.outcome,
        ),
      ).toEqual(['ambiguous']);
      expect((await reservationRows(harness, actionId)).map((row) => row.status)).toEqual([
        'released',
      ]);
      expect(await usageRows(harness, actionId)).toEqual([]);
    });
  });

  it.each(
    (['source_sequence', 'provider_timestamp'] as const).flatMap((ordering) =>
      cancellationPairs.flatMap(([first, second]) =>
        (['working', 'cancelled'] as const).flatMap((status) =>
          [false, true].map((reversed) => ({ ordering, status, reversed, first, second })),
        ),
      ),
    ),
  )(
    'conflicting $first and $second answers about a $status order leave the same request, books and budget whether they arrive together or apart, reversed $reversed, under $ordering ordering',
    async ({ ordering, status, reversed, first, second }) => {
      const recordedAfter = async (apart: boolean) => {
        let recorded: unknown;
        await withFinancialDatabase(async (harness) => {
          const { executing, fence, actionId } = await timestampAction(harness, 'caller-apart');
          const { attempt } = await cancellationAttempt(harness, executing.action, fence);
          const at = ordering === 'source_sequence' ? item : unsequenced;
          const order = [
            at('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
            at('order_status', 2, {
              orderRef: 'v-1',
              status,
              filledQuantity: '0',
              remainingQuantity: '10',
            }),
          ];
          const kinds = reversed ? [second, first] : [first, second];
          const [one, other] = kinds.map((kind) => at(kind, 3, cancellationPayloads[kind]));
          if (one === undefined || other === undefined) throw new Error('expected two answers');
          for (const evidence of apart ? [[...order, one], [other]] : [[...order, one, other]]) {
            await Effect.runPromise(
              recording(harness, [], ordering).commitOutcome(
                outcomeInput(executing, fence, evidence, { attemptId: attempt.id }),
              ),
            );
          }
          recorded = {
            state: (await actionRow(harness, actionId))?.state,
            requests: await cancellationStates(harness, actionId),
            lastResolution: (await audits(harness, 'action.cancellation.resolved')).at(-1)?.evidence
              .outcome,
            books: await harness.query(
              'SELECT status, cancellation_pending FROM stendar_books_orders WHERE action_id = ?',
              [actionId],
            ),
            reservations: (await reservationRows(harness, actionId)).map((row) => row.status),
            usage: await usageRows(harness, actionId),
          };
        });
        return recorded;
      };

      expect(await recordedAfter(true)).toEqual({
        state: status === 'working' ? 'executing' : 'cancelled',
        requests: ['ambiguous'],
        lastResolution: 'ambiguous',
        books: [{ status, cancellation_pending: 0 }],
        reservations: [status === 'working' ? 'active' : 'released'],
        usage: [],
      });
      expect(await recordedAfter(false)).toEqual(await recordedAfter(true));
    },
  );

  it('a repeated unsequenced working status observed after newer lookup_not_found evidence is appended and returns a provider-timestamp action to executing', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record } = await uncertainAfterWorking(harness, 'caller-repeat-status');

      const repeated = await record([unsequenced('order_status', 4, timedWorking('0'))]);

      expect(actionOf(repeated).record.state).toBe('executing');
      expect(await evidenceTimeline(harness)).toEqual([
        ['submission_accepted', iso(financialStart + 1_000)],
        ['order_status', iso(financialStart + 2_000)],
        ['lookup_not_found', iso(financialStart + 3_000)],
        ['order_status', iso(financialStart + 4_000)],
      ]);
      expect(await outcomeAuditCounts(harness)).toEqual([
        ['executing', 2, 0],
        ['reconciliation_required', 1, 0],
        ['executing', 1, 0],
      ]);
      expect((await reservationRows(harness, actionId)).map((row) => row.status)).toEqual([
        'active',
      ]);
      expect(await usageRows(harness, actionId)).toEqual([]);
    });
  });

  it('replaying an unsequenced observation with its own observation time is a duplicate and leaves a provider-timestamp action unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      const { record } = await uncertainAfterWorking(harness, 'caller-replay-status');
      const repeated = await record([unsequenced('order_status', 4, timedWorking('0'))]);

      const replayed = await record([unsequenced('order_status', 4, timedWorking('0'))]);

      expect(replayed).toEqual({ kind: 'unchanged', action: actionOf(repeated) });
      expect(await evidenceCount(harness)).toBe(4);
    });
  });

  it('an unsequenced observation between its earliest and latest recorded copies is a duplicate', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record } = await uncertainAfterWorking(harness, 'caller-between-copies');
      await record([unsequenced('order_status', 4, timedWorking('0'))]);

      const between = await record([unsequenced('order_status', 3, timedWorking('0'))]);

      expect(between.kind).toBe('unchanged');
      expect(await evidenceCount(harness)).toBe(4);
      expect((await actionRow(harness, actionId))?.state).toBe('executing');
    });
  });

  it('later polls that repeat the newest unsequenced evidence append nothing and write no outcome audit', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record, storedAndSupplied } = await uncertainAfterWorking(
        harness,
        'caller-steady-poll',
      );
      await record([unsequenced('order_status', 4, timedWorking('0'))]);

      for (const secondsAfterStart of [5, 6, 7]) {
        const polled = await record([
          unsequenced('order_status', secondsAfterStart, timedWorking('0')),
        ]);
        expect(polled.kind).toBe('unchanged');
      }

      const { stored, supplied } = storedAndSupplied();
      expect(stored).toEqual(supplied);
      expect(await evidenceCount(harness)).toBe(4);
      expect(await outcomeAuditCounts(harness)).toHaveLength(3);
      expect((await actionRow(harness, actionId))?.state).toBe('executing');
    });
  });

  it('later polls that repeat an unsequenced status and fill together append nothing once both are the newest evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const { record } = await uncertainAfterWorking(harness, 'caller-steady-fill-poll');
      const poll = (secondsAfterStart: number) =>
        record([
          unsequenced('fill', secondsAfterStart, timedPartialFill),
          unsequenced('order_status', secondsAfterStart, timedWorking('4')),
        ]);
      await poll(4);
      const counted = await evidenceCount(harness);

      await poll(5);
      await poll(6);

      expect(counted).toBe(5);
      expect(await evidenceCount(harness)).toBe(5);
    });
  });

  it('a repeated unsequenced working status is appended when lookup_not_found evidence ties its earlier observation time', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record } = await timestampAction(harness, 'caller-tied-unknown');
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('order_status', 2, timedWorking('4')),
        unsequenced('lookup_not_found', 2, { acceptanceClosed: true }),
      ]);
      expect((await actionRow(harness, actionId))?.state).toBe('reconciliation_required');

      const repeated = await record([unsequenced('order_status', 4, timedWorking('4'))]);

      expect(actionOf(repeated).record.state).toBe('executing');
      expect(await evidenceCount(harness)).toBe(4);
    });
  });

  it('a repeated working status that comes before older lookup_not_found evidence in one batch is appended so stored evidence interprets like the supplied evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record, storedAndSupplied } = await timestampAction(
        harness,
        'caller-out-of-order-batch',
      );
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('order_status', 2, timedWorking('0')),
      ]);

      const recorded = await record([
        unsequenced('order_status', 5, timedWorking('0')),
        unsequenced('lookup_not_found', 4, { acceptanceClosed: true }),
      ]);

      const { stored, supplied } = storedAndSupplied();
      expect(stored).toEqual(supplied);
      expect(actionOf(recorded).record.state).toBe('executing');
      expect(await evidenceCount(harness)).toBe(4);
    });
  });

  it('a repeated working status tied with new lookup_not_found evidence in one batch is appended so stored evidence interprets like the supplied evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record, storedAndSupplied } = await timestampAction(
        harness,
        'caller-tied-batch',
      );
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('order_status', 2, timedWorking('0')),
      ]);

      const recorded = await record([
        unsequenced('order_status', 4, timedWorking('0')),
        unsequenced('lookup_not_found', 4, { acceptanceClosed: true }),
      ]);

      const { stored, supplied } = storedAndSupplied();
      expect(stored).toEqual(supplied);
      expect(actionOf(recorded).record.state).toBe(stateOfStatus[stored.status]);
      expect(await evidenceCount(harness)).toBe(4);
    });
  });

  it('an unsequenced fill observed earlier than its recorded copy is appended so the earliest copy still orders the counted fills', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record, storedAndSupplied } = await timestampAction(
        harness,
        'caller-earlier-fill',
      );
      const secondFill = { ...timedPartialFill, fillRef: 'v-1-f2', quantity: '2' } as const;
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('fill', 4, timedPartialFill),
        unsequenced('fill', 3, secondFill),
      ]);

      await record([unsequenced('fill', 2, timedPartialFill)]);

      const { stored, supplied } = storedAndSupplied();
      expect(stored.fills.map((fill) => fill.providerFillRef)).toEqual(['v-1-f1', 'v-1-f2']);
      expect(stored).toEqual(supplied);
      expect(await evidenceCount(harness)).toBe(4);
    });
  });

  it('a working status and lookup_not_found evidence observed together again at later instants keep stored evidence interpreting like the supplied evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record, storedAndSupplied } = await timestampAction(
        harness,
        'caller-tied-polls',
      );
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('order_status', 2, timedWorking('4')),
        unsequenced('lookup_not_found', 2, { acceptanceClosed: true }),
      ]);
      expect((await actionRow(harness, actionId))?.state).toBe('reconciliation_required');

      const statuses = [];
      for (const secondsAfterStart of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
        await record([
          unsequenced('order_status', secondsAfterStart, timedWorking('4')),
          unsequenced('lookup_not_found', secondsAfterStart, { acceptanceClosed: true }),
        ]);
        const { stored, supplied } = storedAndSupplied();
        statuses.push([stored.status, supplied.status]);
      }

      expect(statuses).toEqual(Array.from({ length: 10 }, () => ['uncertain', 'uncertain']));
      expect(await evidenceCount(harness)).toBe(3);
    });
  });

  it('one unsequenced fill observed again after newer lookup_not_found evidence is counted once and returns a provider-timestamp action to executing', async () => {
    await withFinancialDatabase(async (harness) => {
      const { actionId, record } = await timestampAction(harness, 'caller-repeat-fill');
      await record([
        unsequenced('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionId }),
        unsequenced('fill', 2, timedPartialFill),
        unsequenced('order_status', 2, timedWorking('4')),
      ]);
      await record([unsequenced('lookup_not_found', 3, { acceptanceClosed: true })]);
      expect((await actionRow(harness, actionId))?.state).toBe('reconciliation_required');

      const repeated = await record([
        unsequenced('fill', 4, timedPartialFill),
        unsequenced('order_status', 4, timedWorking('4')),
      ]);

      expect(actionOf(repeated).record.state).toBe('executing');
      expect(actionOf(repeated).record.financialResult?.filledQuantity).toBe('4');
      expect(await evidenceCount(harness)).toBe(6);
      expect(await booksCounts(harness, actionId)).toEqual({
        stendar_books_orders: 1,
        stendar_books_fills: 1,
        stendar_books_fees: 1,
        stendar_books_acquisitions: 0,
      });
      expect(await fillRows(harness, actionId)).toEqual([
        { quantity: '4', price: '1', amount: '0.01' },
      ]);
      expect(await usageRows(harness, actionId)).toEqual([]);
    });
  });

  it('a books contradiction forces reconciliation_required over agreeing evidence and keeps the applied books facts', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-books-contradiction',
      });
      await harness.write((context) =>
        applyExchangeConsequences(context, {
          access: harness.access,
          recordedAt: iso(financialStart),
          consequences: {
            executionPosture: posture,
            provenance: { bindingId, sourceSequence: 1, observedAt: iso(financialStart) },
            actionId: executing.action.record.id,
            proposingPrincipalKind: 'agent',
            proposingPrincipalId: 'agent-1',
            order: {
              id: exchangeBooksOrderId({ bindingId, orderRef: 'v-1' }),
              accountId: 'venue-account-1',
              instrumentId: 'VTK-USD',
              side: 'buy',
              orderType: 'limit',
              quantity: '10',
              limitPrice: '1',
              worstPrice: null,
              timeInForce: 'good_til_cancelled',
              status: 'cancelled',
              cancellationPending: false,
            },
            fills: [],
            terminalSummary: { status: 'cancelled' },
          },
        }),
      );

      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          fill(2, 'v-1-f1', '4', '1', '0.01'),
        ]),
      );

      const [outcomeAudit] = await audits(harness, 'action.outcome.recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe(
        'reconciliation_required',
      );
      expect(
        (await reservationRows(harness, executing.action.record.id)).map((row) => row.status),
      ).toEqual(['active']);
      expect(await booksCounts(harness, executing.action.record.id)).toMatchObject({
        stendar_books_fills: 1,
        stendar_books_fees: 1,
      });
      expect(outcomeAudit?.evidence.contradictionIds).toHaveLength(1);
    });
  });

  it('a late fill after a cancelled action with no usage records contradicting count 1 inside that capacity count window and leaves the cancelled action unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '10');
      const late = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-late',
      });
      const cancelled = await commitOutcome(
        harness,
        outcomeInput(late, fence, [
          accepted(late.action, 'v-late'),
          orderStatus(2, 'cancelled', '0', '5', 'v-late'),
        ]),
      );
      const full = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '10', limitPrice: '0.99', feeBound: '0.04' }),
        caller: 'caller-full',
      });
      await commitOutcome(
        harness,
        outcomeInput(full, fence, [
          accepted(full.action, 'v-full'),
          fill(2, 'v-full-f1', '10', '0.99', '0.04', 'v-full'),
          orderStatus(3, 'filled', '10', '0', 'v-full'),
        ]),
      );
      const before = {
        late: await actionRow(harness, late.action.record.id),
        fullUsage: await usageRows(harness, full.action.record.id),
        windowCount: await standingWindowCount(harness, grant),
      };

      const result = await commitOutcome(
        harness,
        outcomeInput(late, fence, [fill(3, 'v-late-f1', '4', '1', '0.01', 'v-late')]),
      );

      expect(before.late).toMatchObject({ state: 'cancelled', filled_quantity: '0' });
      expect(before.fullUsage).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '9.94',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(before.windowCount).toBe(1);
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(cancelled) });
      expect(await actionRow(harness, late.action.record.id)).toEqual(before.late);
      expect(
        await harness.query(
          'SELECT f.quantity, f.price, e.amount FROM stendar_books_fills f JOIN stendar_books_fees e ON e.fill_id = f.fill_id WHERE f.action_id = ?',
          [late.action.record.id],
        ),
      ).toEqual([{ quantity: '4', price: '1', amount: '0.01' }]);
      expect(await usageRows(harness, late.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '4.01',
          count: 1,
          above_limit: 1,
          source: 'contradiction',
        },
      ]);
      expect(await standingWindowCount(harness, grant)).toBe(2);
      expect(await usageRows(harness, full.action.record.id)).toEqual(before.fullUsage);
      expect((await audits(harness, 'action.outcome.recorded')).at(-1)?.evidence).toMatchObject({
        state: 'cancelled',
        previousState: 'cancelled',
        afterTerminal: true,
      });
    });
  });

  it('a later fill that only raises notional on a cancelled action whose usage count is already 1 adds that notional and no further rolling count, and a replay of either fill charges nothing again', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const late = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-late-count',
      });
      const firstFill = {
        capacity_kind: 'standing_authorization',
        notional: '2.01',
        count: 1,
        above_limit: 0,
        source: 'contradiction',
      };
      const secondFill = { ...firstFill, notional: '1.01', count: 0 };
      const accounting = async () => ({
        state: (await actionRow(harness, late.action.record.id))?.state,
        usage: await usageRows(harness, late.action.record.id),
        window: await standingWindow(harness, grant),
        active: (await reservationRows(harness, late.action.record.id)).filter(
          (row) => row.status === 'active',
        ),
      });

      await commitOutcome(
        harness,
        outcomeInput(late, fence, [
          accepted(late.action, 'v-count'),
          orderStatus(2, 'cancelled', '0', '5', 'v-count'),
        ]),
      );
      const afterCancel = await accounting();
      await commitOutcome(
        harness,
        outcomeInput(late, fence, [fill(3, 'v-count-f1', '2', '1', '0.01', 'v-count')]),
      );
      const afterFirstFill = await accounting();
      const result = await commitOutcome(
        harness,
        outcomeInput(late, fence, [fill(4, 'v-count-f2', '1', '1', '0.01', 'v-count')]),
      );
      const afterSecondFill = await accounting();
      const cancelled = await actionRow(harness, late.action.record.id);
      const replays = [
        await commitOutcome(
          harness,
          outcomeInput(late, fence, [fill(3, 'v-count-f1', '2', '1', '0.01', 'v-count')]),
        ),
        await commitOutcome(
          harness,
          outcomeInput(late, fence, [fill(4, 'v-count-f2', '1', '1', '0.01', 'v-count')]),
        ),
      ];

      expect(afterCancel).toMatchObject({
        state: 'cancelled',
        usage: [],
        window: { notional: '0', count: 0 },
        active: [],
      });
      expect(afterFirstFill).toMatchObject({
        state: 'cancelled',
        usage: [firstFill],
        window: { notional: '2.01', count: 1 },
        active: [],
      });
      expect(result.kind).toBe('unchanged');
      expect(afterSecondFill).toMatchObject({
        state: 'cancelled',
        usage: [firstFill, secondFill],
        window: { notional: '3.02', count: 1 },
        active: [],
      });
      expect(replays.map((replay) => replay.kind)).toEqual(['unchanged', 'unchanged']);
      expect(await accounting()).toEqual(afterSecondFill);
      expect(await actionRow(harness, late.action.record.id)).toEqual(cancelled);
    });
  });

  it('a late in-envelope fill after a partial terminal outcome adds only the live grant notional delta and leaves the abandoned grant usage and count window unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const abandoned = await createGrant(harness, '20', '1');
      const live = await createGrant(harness, '20', '2');
      const executing = await executingAfterAbandonedGrant(harness, {
        fence,
        abandonedGrant: abandoned,
        liveGrant: live,
        envelope: limitBuy({ quantity: '10', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-abandoned-grant',
      });
      const partial = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action, 'v-abandon'),
          fill(2, 'v-abandon-f1', '4', '1', '0.01', 'v-abandon'),
          orderStatus(3, 'partially_filled_terminal', '4', '6', 'v-abandon'),
        ]),
      );
      const before = {
        action: await actionRow(harness, executing.action.record.id),
        usage: await usageByCapacity(harness, executing.action.record.id),
        abandonedCount: await standingWindowCount(harness, abandoned),
        liveCount: await standingWindowCount(harness, live),
      };

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [fill(4, 'v-abandon-f2', '1', '1', '0.01', 'v-abandon')]),
      );

      expect(partial.kind).toBe('recorded');
      expect(before.action).toMatchObject({
        state: 'partially_succeeded',
        filled_quantity: '4',
        unfilled_quantity: '6',
        incurred_fees: '0.01',
        objective_met: 0,
      });
      expect(before.usage).toEqual([
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(before.abandonedCount).toBe(0);
      expect(before.liveCount).toBe(1);
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(partial) });
      expect(await actionRow(harness, executing.action.record.id)).toEqual(before.action);
      expect(await usageByCapacity(harness, executing.action.record.id)).toEqual([
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
        {
          capacity_ref: live,
          notional: '1.01',
          count: 0,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(await standingWindowCount(harness, abandoned)).toBe(0);
      expect(await standingWindowCount(harness, live)).toBe(1);
    });
  });

  it('a late fill after cancellation records contradicting count 1 on every capacity that was released with no usage', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const abandoned = await createGrant(harness, '20', '1');
      const live = await createGrant(harness, '20', '2');
      const executing = await executingAfterAbandonedGrant(harness, {
        fence,
        abandonedGrant: abandoned,
        liveGrant: live,
        envelope: limitBuy({ quantity: '10', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-both-capacities',
      });
      const cancelled = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action, 'v-both'),
          orderStatus(2, 'cancelled', '0', '10', 'v-both'),
        ]),
      );

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [fill(3, 'v-both-f1', '4', '1', '0.01', 'v-both')]),
      );

      expect(cancelled.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('cancelled');
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(cancelled) });
      expect(await actionRow(harness, executing.action.record.id)).toMatchObject({
        state: 'cancelled',
        filled_quantity: '0',
      });
      expect(await usageByCapacity(harness, executing.action.record.id)).toEqual([
        {
          capacity_ref: abandoned,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'contradiction',
        },
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(await standingWindowCount(harness, abandoned)).toBe(1);
      expect(await standingWindowCount(harness, live)).toBe(1);
    });
  });

  it('a disputed late fill priced above the buy limit after a zero-usage cancellation records contradicting notional 6.01 and count 1, keeps that fill and one order contradiction, and a replay adds nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const late = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-disputed-price',
      });
      const cancelled = await commitOutcome(
        harness,
        outcomeInput(late, fence, [
          accepted(late.action, 'v-price'),
          orderStatus(2, 'cancelled', '0', '5', 'v-price'),
        ]),
      );
      const before = {
        action: await actionRow(harness, late.action.record.id),
        order: await booksOrder(harness, late.action.record.id),
        usage: await usageRows(harness, late.action.record.id),
      };
      const evidence = [fill(3, 'v-price-f1', '4', '1.5', '0.01', 'v-price')];

      const result = await commitOutcome(harness, outcomeInput(late, fence, evidence));
      const committed = {
        action: await actionRow(harness, late.action.record.id),
        order: await booksOrder(harness, late.action.record.id),
        fills: await fillRows(harness, late.action.record.id),
        usage: await usageRows(harness, late.action.record.id),
        windowCount: await standingWindowCount(harness, grant),
      };
      const replay = await commitOutcome(harness, outcomeInput(late, fence, evidence));

      expect(cancelled.kind).toBe('recorded');
      expect(before.action).toMatchObject({ state: 'cancelled', filled_quantity: '0' });
      expect(before.order).toEqual([
        { status: 'cancelled', filled_quantity: '0', acquisitions: 0, contradictions: 0 },
      ]);
      expect(before.usage).toEqual([]);
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(cancelled) });
      expect(committed.action).toEqual(before.action);
      expect(committed.order).toEqual([
        { status: 'cancelled', filled_quantity: '0', acquisitions: 0, contradictions: 1 },
      ]);
      expect(committed.fills).toEqual([{ quantity: '4', price: '1.5', amount: '0.01' }]);
      expect(committed.usage).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '6.01',
          count: 1,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(committed.windowCount).toBe(1);
      expect(replay).toEqual(result);
      expect(await actionRow(harness, late.action.record.id)).toEqual(committed.action);
      expect(await booksOrder(harness, late.action.record.id)).toEqual(committed.order);
      expect(await fillRows(harness, late.action.record.id)).toEqual(committed.fills);
      expect(await usageRows(harness, late.action.record.id)).toEqual(committed.usage);
      expect(await standingWindowCount(harness, grant)).toBe(1);
    });
  });

  it('disputed in-bound fills of 4 and 2 after a zero-usage cancellation record contradicting notional 4.01 and count 1 for the fitting fill and store no row for the over-quantity fill', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const late = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-disputed-quantity',
      });
      const cancelled = await commitOutcome(
        harness,
        outcomeInput(late, fence, [
          accepted(late.action, 'v-over'),
          orderStatus(2, 'cancelled', '0', '5', 'v-over'),
        ]),
      );
      const evidence = [
        fill(3, 'v-over-f1', '4', '1', '0.01', 'v-over'),
        fill(4, 'v-over-f2', '2', '1', '0.01', 'v-over'),
      ];

      const result = await commitOutcome(harness, outcomeInput(late, fence, evidence));
      const committed = {
        fills: await fillRows(harness, late.action.record.id),
        usage: await usageRows(harness, late.action.record.id),
        order: await booksOrder(harness, late.action.record.id),
      };
      const replay = await commitOutcome(harness, outcomeInput(late, fence, evidence));

      expect(cancelled.kind).toBe('recorded');
      expect((await actionRow(harness, late.action.record.id))?.state).toBe('cancelled');
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(cancelled) });
      expect(committed.fills).toEqual([{ quantity: '4', price: '1', amount: '0.01' }]);
      expect(committed.usage).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(committed.order).toEqual([
        { status: 'cancelled', filled_quantity: '0', acquisitions: 0, contradictions: 1 },
      ]);
      expect(await standingWindowCount(harness, grant)).toBe(1);
      expect(replay).toEqual(result);
      expect(await fillRows(harness, late.action.record.id)).toEqual(committed.fills);
      expect(await usageRows(harness, late.action.record.id)).toEqual(committed.usage);
      expect(await booksOrder(harness, late.action.record.id)).toEqual(committed.order);
    });
  });

  it('a disputed late fill after a partial terminal outcome adds only the live grant inserted-fill notional 1.51 and count 0 and leaves the abandoned grant unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const abandoned = await createGrant(harness, '20', '1');
      const live = await createGrant(harness, '20', '2');
      const executing = await executingAfterAbandonedGrant(harness, {
        fence,
        abandonedGrant: abandoned,
        liveGrant: live,
        envelope: limitBuy({ quantity: '10', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-disputed-live',
      });
      const partial = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action, 'v-live'),
          fill(2, 'v-live-f1', '4', '1', '0.01', 'v-live'),
          orderStatus(3, 'partially_filled_terminal', '4', '6', 'v-live'),
        ]),
      );
      const before = {
        action: await actionRow(harness, executing.action.record.id),
        usage: await usageByCapacity(harness, executing.action.record.id),
        order: await booksOrder(harness, executing.action.record.id),
        abandonedCount: await standingWindowCount(harness, abandoned),
        liveCount: await standingWindowCount(harness, live),
      };
      const evidence = [fill(4, 'v-live-f2', '1', '1.5', '0.01', 'v-live')];

      const result = await commitOutcome(harness, outcomeInput(executing, fence, evidence));
      const replay = await commitOutcome(harness, outcomeInput(executing, fence, evidence));

      expect(partial.kind).toBe('recorded');
      expect(before.action).toMatchObject({
        state: 'partially_succeeded',
        filled_quantity: '4',
      });
      expect(before.usage).toEqual([
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(before.order).toEqual([
        {
          status: 'partially_filled_terminal',
          filled_quantity: '4',
          acquisitions: 1,
          contradictions: 0,
        },
      ]);
      expect(before.abandonedCount).toBe(0);
      expect(before.liveCount).toBe(1);
      expect(result).toEqual({ kind: 'unchanged', action: actionOf(partial) });
      expect(await actionRow(harness, executing.action.record.id)).toEqual(before.action);
      expect(await usageByCapacity(harness, executing.action.record.id)).toEqual([
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
        {
          capacity_ref: live,
          notional: '1.51',
          count: 0,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(await booksOrder(harness, executing.action.record.id)).toEqual([
        {
          status: 'partially_filled_terminal',
          filled_quantity: '4',
          acquisitions: 1,
          contradictions: 1,
        },
      ]);
      expect(await fillRows(harness, executing.action.record.id)).toEqual([
        { quantity: '4', price: '1', amount: '0.01' },
        { quantity: '1', price: '1.5', amount: '0.01' },
      ]);
      expect(await standingWindowCount(harness, abandoned)).toBe(0);
      expect(await standingWindowCount(harness, live)).toBe(1);
      expect(replay).toEqual(result);
      expect(await usageByCapacity(harness, executing.action.record.id)).toEqual([
        {
          capacity_ref: live,
          notional: '4.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
        {
          capacity_ref: live,
          notional: '1.51',
          count: 0,
          above_limit: 0,
          source: 'contradiction',
        },
      ]);
      expect(await fillRows(harness, executing.action.record.id)).toHaveLength(2);
    });
  });

  it('an above-limit fill stored before the action is terminal charges the shortfall above the active reservation, keeps rolling count at 1, and a later order does not reserve that grant', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-above-open',
      });
      const evidence = [accepted(executing.action), fill(2, 'v-1-f1', '1', '100', '0.01')];

      const result = await commitOutcome(harness, outcomeInput(executing, fence, evidence));
      const replay = await commitOutcome(harness, outcomeInput(executing, fence, evidence));
      const covered = await standingWindow(harness, grant);

      expect(result.kind).toBe('recorded');
      expect(await actionRow(harness, executing.action.record.id)).toMatchObject({
        state: 'reconciliation_required',
        filled_quantity: '1',
        incurred_fees: '0.01',
      });
      expect(await booksOrder(harness, executing.action.record.id)).toEqual([
        {
          status: 'working',
          filled_quantity: '1',
          acquisitions: 0,
          contradictions: 0,
        },
      ]);
      expect(await fillRows(harness, executing.action.record.id)).toEqual([
        { quantity: '1', price: '100', amount: '0.01' },
      ]);
      expect(await reservationRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '5.04',
          count: 1,
          status: 'active',
        },
      ]);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '94.97',
          count: 0,
          above_limit: 1,
          source: 'contradiction',
        },
      ]);
      expect(covered).toEqual({ notional: '100.01', count: 1 });
      expect(replay.kind).toBe('unchanged');
      expect(await usageRows(harness, executing.action.record.id)).toHaveLength(1);

      const next = await scheduleExchange(harness, {
        grant,
        envelope: tenAtOne,
        caller: 'caller-above-open-next',
      });
      const started = await Effect.runPromise(
        executionStartFor(harness).startExecution({
          actionId: next.action.record.id,
          admissionEpoch: fence.admissionEpoch,
          executionGeneration: fence.executionGeneration,
          instanceId: workerInstance,
        }),
      );

      expect(started.kind).toBe('rerouted');
      expect(await standingWindow(harness, grant)).toEqual(covered);
      expect(await reservationRows(harness, next.action.record.id)).toEqual([]);
    });
  });

  it('an above-limit fill with a cancelled venue status before the action is terminal still covers fill notional 100.01 and count 1, and a replay adds no usage', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-above-cancelled',
      });
      const evidence = [
        accepted(executing.action),
        fill(2, 'v-1-f1', '1', '100', '0.01'),
        orderStatus(3, 'cancelled', '1', '4'),
      ];

      const result = await commitOutcome(harness, outcomeInput(executing, fence, evidence));
      const usage = await usageRows(harness, executing.action.record.id);
      const replay = await commitOutcome(harness, outcomeInput(executing, fence, evidence));

      expect(result.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe(
        'reconciliation_required',
      );
      expect(await fillRows(harness, executing.action.record.id)).toEqual([
        { quantity: '1', price: '100', amount: '0.01' },
      ]);
      expect(await reservationRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '5.04',
          count: 1,
          status: 'active',
        },
      ]);
      expect(usage).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '94.97',
          count: 0,
          above_limit: 1,
          source: 'contradiction',
        },
      ]);
      expect(await standingWindow(harness, grant)).toEqual({ notional: '100.01', count: 1 });
      expect(replay.kind).toBe('unchanged');
      expect(await usageRows(harness, executing.action.record.id)).toEqual(usage);
    });
  });

  it('an in-envelope fill whose notional is below the active reservation writes no usage', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-inside-open',
      });

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          fill(2, 'v-1-f1', '4', '1', '0.01'),
        ]),
      );

      expect(result.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('executing');
      expect(await reservationRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '10.04',
          count: 1,
          status: 'active',
        },
      ]);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([]);
      expect(await standingWindow(harness, grant)).toEqual({ notional: '10.04', count: 1 });
    });
  });

  it('an in-envelope fill followed by an above-limit fill covers the combined stored notional and keeps rolling count at 1', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: limitBuy({ quantity: '5', limitPrice: '1', feeBound: '0.04' }),
        caller: 'caller-inside-then-above',
      });
      const opened = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          fill(2, 'v-1-f1', '4', '1', '0.01'),
        ]),
      );
      const beforeAboveLimit = await usageRows(harness, executing.action.record.id);

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [fill(3, 'v-1-f2', '1', '100', '0.01')]),
      );

      expect(opened.kind).toBe('recorded');
      expect(beforeAboveLimit).toEqual([]);
      expect(result.kind).toBe('recorded');
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe(
        'reconciliation_required',
      );
      expect(await fillRows(harness, executing.action.record.id)).toEqual([
        { quantity: '4', price: '1', amount: '0.01' },
        { quantity: '1', price: '100', amount: '0.01' },
      ]);
      expect(await reservationRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '5.04',
          count: 1,
          status: 'active',
        },
      ]);
      expect(await usageRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '98.98',
          count: 0,
          above_limit: 1,
          source: 'contradiction',
        },
      ]);
      expect(await standingWindow(harness, grant)).toEqual({ notional: '104.02', count: 1 });
    });
  });

  it('returns clock_uncertain and leaves evidence, books, usage, cancellation, and audit unchanged when the wall clock is behind the last trusted checkpoint, then records that evidence once the clock is trusted', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-clock',
      });
      await requestCancellation(harness, executing.action);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      const durable = async () => ({
        action: await actionRow(harness, executing.action.record.id),
        reservations: await reservationRows(harness, executing.action.record.id),
        usage: await usageRows(harness, executing.action.record.id),
        requests: await cancellationStates(harness, executing.action.record.id),
        evidence: await evidenceCount(harness),
        books: await booksCounts(harness, executing.action.record.id),
        audits: await harness.query(
          'SELECT event_type, evidence_json FROM stendar_audit_records ORDER BY ordinal',
        ),
      });
      const before = await durable();
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;
      const evidence = fullFill(executing.action);

      const refused = await commitOutcome(harness, outcomeInput(executing, fence, evidence));

      expect(refused).toEqual({ kind: 'clock_uncertain' });
      expect(await durable()).toEqual(before);

      harness.readings.wallClockMilliseconds = financialStart;
      harness.readings.monotonicMilliseconds = financialStart;
      const recorded = await commitOutcome(harness, outcomeInput(executing, fence, evidence));
      const replay = await commitOutcome(harness, outcomeInput(executing, fence, evidence));

      expect(recorded.kind).toBe('recorded');
      expect(replay.kind).toBe('unchanged');
      expect(await actionRow(harness, executing.action.record.id)).toMatchObject({
        state: 'succeeded',
      });
      expect(await usageRows(harness, executing.action.record.id)).toEqual([
        {
          capacity_kind: 'standing_authorization',
          notional: '10.01',
          count: 1,
          above_limit: 0,
          source: 'outcome',
        },
      ]);
      expect(await evidenceCount(harness)).toBe(3);
      expect(await cancellationStates(harness, executing.action.record.id)).toEqual(['too_late']);
      expect(await audits(harness, 'action.outcome.recorded')).toHaveLength(1);
      expect(await standingWindowCount(harness, grant)).toBe(1);
    });
  });

  it('an outcome under an old execution generation returns stale_generation and appends no evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-stale',
      });
      await advanceGeneration(harness);

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, fullFill(executing.action)),
      );

      expect(result).toEqual({ kind: 'stale_generation' });
      expect(await evidenceCount(harness)).toBe(0);
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('executing');
    });
  });

  it('an outcome for an action that does not exist returns unknown and appends no evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-unknown',
      });

      const result = await commitOutcome(
        harness,
        outcomeInput(executing, fence, fullFill(executing.action), {
          actionId: `act_${'f'.repeat(32)}`,
        }),
      );

      expect(result).toEqual({ kind: 'unknown' });
      expect(await evidenceCount(harness)).toBe(0);
    });
  });

  it('an ambiguous cancellation request becomes confirmed when later evidence carries cancellation_confirmed', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-ambiguous',
      });
      await commitOutcome(harness, outcomeInput(executing, fence, [accepted(executing.action)]));
      const cancellation = await cancellationAttempt(harness, executing.action, fence);
      await harness.write((context) =>
        resolveCancellationRequest(context, {
          access: harness.access,
          requestId: cancellation.request.id,
          outcome: 'ambiguous',
          recordedAt: iso(financialStart),
        }),
      );

      await commitOutcome(
        harness,
        outcomeInput(
          executing,
          fence,
          [
            item('cancellation_confirmed', 2, { cancelledQuantity: '10' }),
            orderStatus(3, 'cancelled', '0', '10'),
          ],
          { attemptId: cancellation.attempt.id },
        ),
      );

      expect(await cancellationStates(harness, executing.action.record.id)).toEqual(['confirmed']);
      expect((await actionRow(harness, executing.action.record.id))?.state).toBe('cancelled');
      expect(
        (await reservationRows(harness, executing.action.record.id)).map((row) => row.status),
      ).toEqual(['released']);
    });
  });

  it('interprets with the port whose effect type and binding match the plan and rejects a plan no port serves', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const { plan } = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-port',
      });
      const matching = recordingPort([]);
      const otherBinding = { ...recordingPort([]), bindingId: 'another-venue' };
      const otherEffect = { ...recordingPort([]), effectType: 'transfer' };

      expect(portForPlan([otherBinding, otherEffect, matching], plan)).toBe(matching);
      expect(() => portForPlan([otherBinding, otherEffect], plan)).toThrow(TypeError);
    });
  });

  it('a filled status arriving late at a lower source sequence than the counted fill closes the books order and writes its acquisition, because recording interprets every persisted piece of evidence', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-late-terminal',
      });
      const actionId = executing.action.record.id;
      const interpreted: (readonly ProviderEvidence[])[] = [];

      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          orderStatus(2, 'working', '0', '10'),
          fill(4, 'v-1-f1', '10', '1', '0.01'),
        ]),
        interpreted,
      );
      const working = await booksOrder(harness, actionId);
      const late = await commitOutcome(
        harness,
        outcomeInput(executing, fence, [orderStatus(3, 'filled', '10', '0')]),
        interpreted,
      );

      expect(working).toEqual([
        { status: 'working', filled_quantity: '10', acquisitions: 0, contradictions: 0 },
      ]);
      expect(interpreted.map((evidence) => evidence.length)).toEqual([3, 4]);
      expect(late.kind).toBe('recorded');
      expect((await actionRow(harness, actionId))?.state).toBe('succeeded');
      expect(await booksOrder(harness, actionId)).toEqual([
        { status: 'filled', filled_quantity: '10', acquisitions: 1, contradictions: 0 },
      ]);
      expect(await booksCounts(harness, actionId)).toMatchObject({
        stendar_books_fills: 1,
        stendar_books_fees: 1,
        stendar_books_acquisitions: 1,
      });
    });
  });

  it('a cancelled status arriving late at a lower source sequence than pending cancellation evidence closes the books order as cancelled', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness, '20');
      const executing = await executingAction(harness, {
        fence,
        grant,
        envelope: tenAtOne,
        caller: 'caller-late-cancel',
      });
      const actionId = executing.action.record.id;
      const interpreted: (readonly ProviderEvidence[])[] = [];

      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [
          accepted(executing.action),
          orderStatus(2, 'working', '0', '10'),
          item('cancellation_pending', 4, {}),
        ]),
        interpreted,
      );
      const working = await booksOrder(harness, actionId);
      await commitOutcome(
        harness,
        outcomeInput(executing, fence, [orderStatus(3, 'cancelled', '0', '10')]),
        interpreted,
      );

      expect(working).toEqual([
        { status: 'working', filled_quantity: '0', acquisitions: 0, contradictions: 0 },
      ]);
      expect(interpreted.map((evidence) => evidence.length)).toEqual([3, 4]);
      expect((await actionRow(harness, actionId))?.state).toBe('cancelled');
      expect(await booksOrder(harness, actionId)).toEqual([
        { status: 'cancelled', filled_quantity: '0', acquisitions: 0, contradictions: 0 },
      ]);
    });
  });

  it.each([
    ['appendOutcomeEvidence', 'BEFORE INSERT ON stendar_actions_outcome_evidence'],
    ['applyExchangeConsequences', 'BEFORE INSERT ON stendar_books_orders'],
    [
      'recordActionOutcome',
      "BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'succeeded'",
    ],
    ['commitActualUsage', 'BEFORE INSERT ON stendar_authority_usage'],
    ['resolveCancellationRequest', 'BEFORE UPDATE ON stendar_actions_cancellation_requests'],
    [
      'the audit append',
      "BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.outcome.recorded'",
    ],
  ])(
    'a storage fault at %s leaves no evidence, no books fact, the prior action version, and the prior reservations',
    async (_participant, trigger) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const grant = await createGrant(harness, '20');
        const executing = await executingAction(harness, {
          fence,
          grant,
          envelope: tenAtOne,
          caller: 'caller-fault',
        });
        await requestCancellation(harness, executing.action);
        const actionId = executing.action.record.id;
        const durable = async () => ({
          action: await actionRow(harness, actionId),
          reservations: await reservationRows(harness, actionId),
          usage: await usageRows(harness, actionId),
          requests: await cancellationStates(harness, actionId),
          evidence: await evidenceCount(harness),
          books: await booksCounts(harness, actionId),
          outcomeAudits: await audits(harness, 'action.outcome.recorded'),
          cancellationAudits: await audits(harness, 'action.cancellation.resolved'),
        });
        const before = await durable();
        await harness.execute(
          `CREATE TRIGGER inject_storage_fault ${trigger} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        const result = await attemptOutcome(
          harness,
          outcomeInput(executing, fence, fullFill(executing.action)),
        );

        if (result._tag !== 'Failure') throw new Error('expected outcome recording to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expect(before).toMatchObject({
          evidence: 0,
          books: {
            stendar_books_orders: 0,
            stendar_books_fills: 0,
            stendar_books_fees: 0,
            stendar_books_acquisitions: 0,
          },
          requests: ['awaiting_attempt'],
        });
        expect(await durable()).toEqual(before);
      });
    },
  );
});

describe('bounded port call', () => {
  const runBounded = (call: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>) =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(boundedPortCall(call));
          yield* TestClock.adjust(10_000);
          return yield* Fiber.join(fiber);
        }),
        TestClock.layer(),
      ),
    );

  it('returns the evidence of a call that answers before the timeout', async () => {
    const evidence = [item('uncertain', 1, { reason: 'still_working' })];

    expect(await runBounded(Effect.succeed(evidence))).toEqual({ kind: 'evidence', evidence });
  });

  it('classifies a call still sleeping at ten seconds as uncertain with port_timeout', async () => {
    const sleeper = Effect.as(Effect.sleep(10_001), [] as readonly ProviderEvidence[]);

    expect(await runBounded(sleeper)).toEqual({ kind: 'uncertain', reason: 'port_timeout' });
  });

  it('classifies an ExecutionUncertain failure as uncertain with its reason', async () => {
    const failing = Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' }));

    expect(await runBounded(failing)).toEqual({ kind: 'uncertain', reason: 'venue_response_lost' });
  });

  it('classifies a defect as uncertain with port_defect', async () => {
    expect(await runBounded(Effect.die(new Error('venue crashed')))).toEqual({
      kind: 'uncertain',
      reason: 'port_defect',
    });
  });

  it('lets an interruption of the port call stop the caller instead of classifying it', async () => {
    const exit = await Effect.runPromiseExit(boundedPortCall(Effect.interrupt));

    expect(Exit.hasInterrupts(exit)).toBe(true);
  });
});

describe('in-flight port call guard', () => {
  const actionA = `act_${'a'.repeat(32)}`;
  const actionB = `act_${'b'.repeat(32)}`;

  it('refuses a second program for an action while its first runs and still runs another action', async () => {
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const guard = makeInFlightPortCalls();
          const ran: string[] = [];
          const first = yield* Effect.forkChild(
            guard.runExclusive(actionA, Effect.as(Effect.sleep(1_000), 'first')),
          );
          yield* Effect.yieldNow;
          const second = yield* guard.runExclusive(
            actionA,
            Effect.sync(() => {
              ran.push('second');
              return 'second';
            }),
          );
          const other = yield* guard.runExclusive(actionB, Effect.succeed('other'));
          const busy = guard.isInFlight(actionA);
          yield* TestClock.adjust(1_000);
          return { second, other, busy, ran, first: yield* Fiber.join(first) };
        }),
        TestClock.layer(),
      ),
    );

    expect(outcome).toEqual({
      second: { kind: 'in_flight' },
      other: { kind: 'ran', value: 'other' },
      busy: true,
      ran: [],
      first: { kind: 'ran', value: 'first' },
    });
  });

  it.each([
    ['succeeds', Effect.as(Effect.sleep(1_000), 'done'), 'join'],
    ['fails', Effect.andThen(Effect.sleep(1_000), Effect.fail('port failed')), 'join'],
    ['is interrupted', Effect.as(Effect.sleep(1_000), 'never'), 'interrupt'],
  ] as const)(
    'releases the action after its program %s so a new program for it runs',
    async (_ending, program, ending) => {
      const outcome = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const guard = makeInFlightPortCalls();
            const first = yield* Effect.forkChild(guard.runExclusive(actionA, program));
            yield* Effect.yieldNow;
            const busy = guard.isInFlight(actionA);
            if (ending === 'interrupt') {
              yield* Fiber.interrupt(first);
            } else {
              yield* TestClock.adjust(1_000);
              yield* Effect.exit(Fiber.join(first));
            }
            const released = guard.isInFlight(actionA);
            const next = yield* guard.runExclusive(actionA, Effect.succeed('next'));
            return { busy, released, next };
          }),
          TestClock.layer(),
        ),
      );

      expect(outcome).toEqual({
        busy: true,
        released: false,
        next: { kind: 'ran', value: 'next' },
      });
    },
  );
});
