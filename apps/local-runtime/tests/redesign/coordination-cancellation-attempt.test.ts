import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExecutionUncertain,
  type ActionAttempt,
  type ActionCoverage,
  type ActionScopedAccess,
  type EffectExecutionPort,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  createActionRecord,
  recordCancellationRequest,
  transitionAction,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  makeCancellationAttempt,
  type CancellationAttemptInput,
} from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  makeInFlightPortCalls,
  makeOutcomeRecording,
  type InFlightPortCalls,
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
            rollingNotional: { kind: 'bounded', amount: '20', windowMilliseconds: day },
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

interface ExecutingAction {
  readonly action: ActionRow;
  readonly plan: StoredPlan;
  readonly attempt: ActionAttempt;
}

const executingAction = async (
  harness: FinancialHarness,
  fence: Fence,
  caller: string,
): Promise<ExecutingAction> => {
  const grant = await createGrant(harness);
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
  const scheduled = await harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: caller,
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: grantCoverage(grant),
      },
      recordedAt: iso(financialStart),
    }),
  );
  const start = await Effect.runPromise(
    makeExecutionStart({
      ...dependencies(harness),
      materialBuilders: {},
      runtimeInstanceId: 'runtime-cancellation-attempt',
    }).startExecution({
      actionId: scheduled.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(harness)).commitAttempt({
      actionId: scheduled.record.id,
      claim: start.claim,
      bindingId,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  return { action: committed.action, plan: stored.plan, attempt: committed.attempt };
};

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

const accepted = (action: ActionRow) =>
  item('submission_accepted', 1, { orderRef: 'v-1', correlationId: action.record.id });

const fill = (sequence: number, fillRef: string, quantity: string, price: string) =>
  item('fill', sequence, {
    orderRef: 'v-1',
    fillRef,
    quantity,
    price,
    fee: '0.01',
    feeAsset: 'USD',
  });

const orderStatus = (
  sequence: number,
  status: 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled',
  filledQuantity: string,
  remainingQuantity: string,
) => item('order_status', sequence, { orderRef: 'v-1', status, filledQuantity, remainingQuantity });

const unsequenced = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  secondsAfterStart: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence: null,
    observedAt: iso(financialStart + secondsAfterStart * 1_000),
    executionPosture: posture,
  });

const pendingCancellation = [item('cancellation_pending', 2, {})];

type CancelCall = Pick<ActionScopedAccess, 'actionId' | 'bindingId' | 'correlationId'>;

const recordingPort = (
  cancelled: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>,
  ordering: 'source_sequence' | 'provider_timestamp' = 'source_sequence',
): { readonly port: EffectExecutionPort; readonly cancels: CancelCall[] } => {
  const cancels: CancelCall[] = [];
  return {
    cancels,
    port: {
      effectType: 'exchange',
      bindingId,
      prepare: () => Effect.die(new Error('a cancellation attempt never prepares')),
      submit: () => Effect.die(new Error('a cancellation attempt never submits')),
      cancel: (_plan, access) =>
        Effect.suspend(() => {
          cancels.push({
            actionId: access.actionId,
            bindingId: access.bindingId,
            correlationId: access.correlationId,
          });
          return cancelled;
        }),
      lookup: () => Effect.die(new Error('a cancellation attempt never looks up')),
      observe: () => Effect.die(new Error('a cancellation attempt never observes')),
      interpret: (plan, evidence) =>
        interpretExchangeEvidence({
          plan,
          envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
          evidence,
          facts: { ordering, maximumFillsPerOrder: 10 },
        }),
    },
  };
};

const outcomeRecording = (harness: FinancialHarness, port: EffectExecutionPort) =>
  makeOutcomeRecording({ ...dependencies(harness), ports: [port] });

const cancellationAttempt = (
  harness: FinancialHarness,
  port: EffectExecutionPort,
  inFlight: InFlightPortCalls = makeInFlightPortCalls(),
) =>
  makeCancellationAttempt({
    ...dependencies(harness),
    ports: [port],
    inFlight,
    commitOutcome: outcomeRecording(harness, port).commitOutcome,
  });

const runAttempt = (
  harness: FinancialHarness,
  port: EffectExecutionPort,
  input: CancellationAttemptInput,
) => Effect.runPromise(cancellationAttempt(harness, port).runCancellationAttempt(input));

const commitWorking = async (
  harness: FinancialHarness,
  executing: ExecutingAction,
  fence: Fence,
  port: EffectExecutionPort,
  evidence: readonly ProviderEvidence[],
) => {
  const committed = await Effect.runPromise(
    outcomeRecording(harness, port).commitOutcome({
      actionId: executing.action.record.id,
      attemptId: executing.attempt.id,
      evidence,
      uncertain: false,
      executionGeneration: fence.executionGeneration,
    }),
  );
  if (committed.kind !== 'recorded' && committed.kind !== 'unchanged') {
    throw new Error(`expected a working outcome ${committed.kind}`);
  }
};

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

const requestStates = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state FROM stendar_actions_cancellation_requests WHERE action_id = ? ORDER BY created_at, rowid',
      [actionId],
    )
  ).map((row) => row.state);

const cancellationAttempts = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT id, ordinal, correlation_id FROM stendar_actions_attempts WHERE action_id = ? AND kind = 'cancellation' ORDER BY ordinal",
    [actionId],
  );

const cancellationEvidenceCount = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT COUNT(*) AS count FROM stendar_actions_outcome_evidence e JOIN stendar_actions_attempts a ON a.id = e.attempt_id WHERE a.kind = 'cancellation'",
    )
  )[0]?.count;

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

interface CancelRequestCall {
  readonly access: CancelCall;
  readonly request: {
    readonly providerOrderRef: string | null;
    readonly attemptRecordedAt: string;
  };
}

const requestRecordingPort = (
  cancelledWithRequest: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>,
): {
  readonly port: EffectExecutionPort;
  readonly cancels: CancelCall[];
  readonly cancelRequests: CancelRequestCall[];
} => {
  const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
  const cancelRequests: CancelRequestCall[] = [];
  return {
    cancels,
    cancelRequests,
    port: {
      ...port,
      lookupWithRequest: () => Effect.die(new Error('a cancellation attempt never looks up')),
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
          return cancelledWithRequest;
        }),
    },
  };
};

const cancellationAttemptWithRequests = (harness: FinancialHarness, port: EffectExecutionPort) =>
  makeCancellationAttempt({
    ...dependencies(harness),
    ports: [port],
    inFlight: makeInFlightPortCalls(),
    commitOutcome: outcomeRecording(harness, port).commitOutcome,
    providerRequests: true,
  });

const runAttemptWithRequests = (
  harness: FinancialHarness,
  port: EffectExecutionPort,
  input: CancellationAttemptInput,
) =>
  Effect.runPromise(cancellationAttemptWithRequests(harness, port).runCancellationAttempt(input));

const advanceClock = (harness: FinancialHarness, milliseconds: number) => {
  harness.readings.wallClockMilliseconds += milliseconds;
  harness.readings.monotonicMilliseconds += milliseconds;
};

afterEach(() => {
  removeFinancialDatabases();
});

describe('feature cancellation attempt', () => {
  it('a request awaiting its attempt gets one attempt with ordinal 1 and correlation <actionId>:1, and a second run is not eligible and makes no second cancel call', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-once');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);
      const input = { requestId: request.id, executionGeneration: fence.executionGeneration };

      const first = await runAttempt(harness, port, input);
      const second = await runAttempt(harness, port, input);

      expect(first.kind).toBe('completed');
      expect(second).toEqual({ kind: 'not_eligible' });
      expect(
        (await cancellationAttempts(harness, actionId)).map((row) => ({
          ordinal: row.ordinal,
          correlation_id: row.correlation_id,
        })),
      ).toEqual([{ ordinal: 1, correlation_id: `${actionId}:1` }]);
      expect(cancels).toHaveLength(1);
    });
  });

  it('records action.cancellation.attempted by the kernel in the workspace of its action with the action, request, attempt, ordinal, and plan posture', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-audit');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      const [attempt] = await cancellationAttempts(harness, actionId);
      expect(await audits(harness, 'action.cancellation.attempted')).toEqual([
        {
          scope: 'default',
          actorId: 'kernel',
          evidence: {
            actionId,
            requestId: request.id,
            attemptId: attempt?.id,
            ordinal: 1,
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('six of ten filled with four confirmed cancelled and the order cancelled ends the action partially succeeded and confirms the request', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-six');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(
        Effect.succeed([
          item('cancellation_confirmed', 4, { cancelledQuantity: '4' }),
          orderStatus(5, 'cancelled', '6', '0'),
        ]),
      );
      await commitWorking(harness, executing, fence, port, [
        accepted(executing.action),
        fill(2, 'v-1-f1', '4', '0.98'),
        fill(3, 'v-1-f2', '2', '1'),
      ]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      if (result.kind !== 'completed') throw new Error('expected a completed attempt');
      expect(result.action.record).toMatchObject({
        state: 'partially_succeeded',
        financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.02' },
        objectiveMet: false,
      });
      expect(await actionState(harness, actionId)).toBe('partially_succeeded');
      expect(await requestStates(harness, actionId)).toEqual(['confirmed']);
    });
  });

  it('a rejected cancellation resolves the request rejected and keeps the action executing with its reservation active', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-rejected');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(
        Effect.succeed([item('cancellation_rejected', 2, { reason: 'order_locked' })]),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      expect(await requestStates(harness, actionId)).toEqual(['rejected']);
      expect(await actionState(harness, actionId)).toBe('executing');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
    });
  });

  it.each(
    (['source_sequence', 'provider_timestamp'] as const).flatMap((ordering) =>
      [true, false].flatMap((clockMoves) => [
        { ordering, clockMoves, answers: ['cancellation_rejected'] as const, first: 'rejected' },
        {
          ordering,
          clockMoves,
          answers: ['cancellation_rejected', 'cancellation_irreversible'] as const,
          first: 'ambiguous',
        },
      ]),
    ),
  )(
    'a second request waits for its own attempt and answer when the first got $answers and later lookups repeat them, under $ordering ordering with a clock that moves $clockMoves',
    async ({ ordering, clockMoves, answers, first }) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const executing = await executingAction(harness, fence, 'caller-second-request');
        const actionId = executing.action.record.id;
        const at = ordering === 'source_sequence' ? item : unsequenced;
        const payloads = {
          cancellation_rejected: { reason: 'order_locked' },
          cancellation_irreversible: {},
        } as const;
        const working = {
          orderRef: 'v-1',
          status: 'working',
          filledQuantity: '0',
          remainingQuantity: '10',
        } as const;
        const acceptance = at('submission_accepted', 1, {
          orderRef: 'v-1',
          correlationId: actionId,
        });
        const firstAnswers = answers.map((kind) => at(kind, 2, payloads[kind]));
        const venueAnswers = [firstAnswers, [at('order_status', 4, working)]];
        const cancelled: string[] = [];
        const { port } = recordingPort(Effect.die(new Error('expected a queued answer')), ordering);
        const venue: EffectExecutionPort = {
          ...port,
          cancel: (_plan, access) =>
            Effect.sync(() => {
              cancelled.push(access.correlationId);
              return venueAnswers[cancelled.length - 1] ?? [];
            }),
        };
        const secondsLater = (seconds: number) => {
          if (!clockMoves) return;
          harness.readings.wallClockMilliseconds = financialStart + seconds * 1_000;
          harness.readings.monotonicMilliseconds = financialStart + seconds * 1_000;
        };
        const attemptNext = async (requestId: string) => {
          const result = await runAttempt(harness, venue, {
            requestId,
            executionGeneration: fence.executionGeneration,
          });
          expect(result.kind).toBe('completed');
        };

        await commitWorking(harness, executing, fence, venue, [acceptance]);
        secondsLater(2);
        await attemptNext((await requestCancellation(harness, executing.action)).id);
        const second = await requestCancellation(harness, executing.action);
        secondsLater(3);
        await commitWorking(harness, executing, fence, venue, [at('order_status', 3, working)]);
        expect(await requestStates(harness, actionId)).toEqual([first, 'awaiting_attempt']);

        secondsLater(4);
        await attemptNext(second.id);
        expect(cancelled).toEqual([`${actionId}:1`, `${actionId}:2`]);
        expect(await requestStates(harness, actionId)).toEqual([first, 'attempt_recorded']);

        secondsLater(5);
        await commitWorking(harness, executing, fence, venue, [
          acceptance,
          ...firstAnswers,
          at('order_status', 5, working),
        ]);
        expect(await requestStates(harness, actionId)).toEqual([first, 'attempt_recorded']);

        secondsLater(6);
        await commitWorking(harness, executing, fence, venue, [
          at('cancellation_confirmed', 6, { cancelledQuantity: '10' }),
          at('order_status', 6, { ...working, status: 'cancelled' }),
        ]);
        expect(await requestStates(harness, actionId)).toEqual([first, 'confirmed']);
        expect(await actionState(harness, actionId)).toBe('cancelled');
      });
    },
  );

  it('a late answer reaches the request whose lost attempt it follows while a newer request still waits, and closing the order ends the newer one too_late', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-late-answer');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(Effect.fail(new ExecutionUncertain({ reason: 'lost' })));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const lost = await requestCancellation(harness, executing.action);
      await runAttempt(harness, port, {
        requestId: lost.id,
        executionGeneration: fence.executionGeneration,
      });
      await requestCancellation(harness, executing.action);

      await commitWorking(harness, executing, fence, port, [
        item('cancellation_pending', 2, {}),
        orderStatus(3, 'working', '0', '10'),
      ]);
      expect(await requestStates(harness, actionId)).toEqual(['ambiguous', 'awaiting_attempt']);

      await commitWorking(harness, executing, fence, port, [
        item('cancellation_confirmed', 4, { cancelledQuantity: '10' }),
        orderStatus(5, 'cancelled', '0', '0'),
      ]);
      expect(await requestStates(harness, actionId)).toEqual(['confirmed', 'too_late']);
      expect(await reservationStatuses(harness, actionId)).toEqual(['released']);
    });
  });

  it('a pending cancellation keeps the request pending and the action executing', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-pending');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      expect(await requestStates(harness, actionId)).toEqual(['pending']);
      expect(await actionState(harness, actionId)).toBe('executing');
    });
  });

  it('a request for an action that succeeded before the attempt resolves too_late with one resolution audit, records no attempt, and calls no port', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-late');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      const request = await requestCancellation(harness, executing.action);
      await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: executing.action.record.id,
          expectedVersion: executing.action.record.version,
          next: { state: 'succeeded', terminalCause: null, pendingReason: null },
          recordedAt: iso(financialStart),
        }),
      );

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('too_late');
      expect(await requestStates(harness, actionId)).toEqual(['too_late']);
      expect(await audits(harness, 'action.cancellation.resolved')).toEqual([
        {
          scope: 'default',
          actorId: 'kernel',
          evidence: {
            actionId,
            requestId: request.id,
            outcome: 'too_late',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
      expect(await cancellationAttempts(harness, actionId)).toEqual([]);
      expect(cancels).toEqual([]);
    });
  });

  it('while another program holds the in-flight guard for the action the attempt is deferred with no attempt, no cancel call, and the request still awaiting, then runs once the guard is released', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-deferred');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);
      const inFlight = makeInFlightPortCalls();
      const program = cancellationAttempt(harness, port, inFlight);
      const input = { requestId: request.id, executionGeneration: fence.executionGeneration };

      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            inFlight.runExclusive(actionId, Deferred.await(gate)),
          );
          yield* Effect.yieldNow;
          const held = inFlight.isInFlight(actionId);
          const whileHeld = yield* program.runCancellationAttempt(input);
          const durableWhileHeld = yield* Effect.promise(async () => ({
            attempts: await cancellationAttempts(harness, actionId),
            requests: await requestStates(harness, actionId),
            cancels: cancels.length,
          }));
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(holder);
          const released = yield* program.runCancellationAttempt(input);
          return { held, whileHeld, durableWhileHeld, released };
        }),
      );

      expect(outcome.held).toBe(true);
      expect(outcome.whileHeld).toEqual({ kind: 'deferred' });
      expect(outcome.durableWhileHeld).toEqual({
        attempts: [],
        requests: ['awaiting_attempt'],
        cancels: 0,
      });
      expect(outcome.released.kind).toBe('completed');
      expect(await cancellationAttempts(harness, actionId)).toHaveLength(1);
      expect(cancels).toHaveLength(1);
    });
  });

  it('a cancel call failing with ExecutionUncertain resolves the request ambiguous with its audit, moves the action to reconciliation_required, and keeps every reservation active', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-ambiguous');
      const actionId = executing.action.record.id;
      const { port } = recordingPort(
        Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' })),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('ambiguous');
      if (result.kind !== 'ambiguous') throw new Error('expected an ambiguous attempt');
      expect(result.action.record.state).toBe('reconciliation_required');
      expect(await requestStates(harness, actionId)).toEqual(['ambiguous']);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(
        (await audits(harness, 'action.cancellation.resolved')).map((row) => row.evidence),
      ).toEqual([
        {
          actionId,
          requestId: request.id,
          outcome: 'ambiguous',
          executionPosture: posture,
          stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
        },
      ]);
    });
  });

  it('an advanced execution generation returns stale_generation with no attempt, no cancel call, and the request still awaiting', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-stale');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      const request = await requestCancellation(harness, executing.action);
      await advanceGeneration(harness);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result).toEqual({ kind: 'stale_generation' });
      expect(await cancellationAttempts(harness, actionId)).toEqual([]);
      expect(await requestStates(harness, actionId)).toEqual(['awaiting_attempt']);
      expect(await audits(harness, 'action.cancellation.attempted')).toEqual([]);
      expect(cancels).toEqual([]);
    });
  });

  it('the cancel call receives action-scoped access carrying the cancellation correlation, the action ID, and the plan binding', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-access');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(cancels).toEqual([{ actionId, bindingId, correlationId: `${actionId}:1` }]);
    });
  });

  it('an untrusted clock returns clock_uncertain before recording an attempt or calling the venue, and the attempt runs once the clock is trusted', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-clock');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);
      await trustCurrentTime(harness);
      const input = { requestId: request.id, executionGeneration: fence.executionGeneration };
      const durable = async () => ({
        attempts: await cancellationAttempts(harness, actionId),
        requests: await requestStates(harness, actionId),
        audits: await harness.query(
          'SELECT event_type, evidence_json FROM stendar_audit_records ORDER BY ordinal',
        ),
      });
      const before = await durable();
      setClockBehindLastTrusted(harness);

      const refused = await runAttempt(harness, port, input);

      expect(refused).toEqual({ kind: 'clock_uncertain' });
      expect(await durable()).toEqual(before);
      expect(before.requests).toEqual(['awaiting_attempt']);
      expect(cancels).toEqual([]);

      setClockTrusted(harness);
      const retried = await runAttempt(harness, port, input);

      expect(retried.kind).toBe('completed');
      expect(await requestStates(harness, actionId)).toEqual(['pending']);
      expect(cancels).toHaveLength(1);
    });
  });

  it.each([
    [
      'clock_uncertain',
      (harness: FinancialHarness) => Effect.sync(() => setClockBehindLastTrusted(harness)),
    ],
    [
      'stale_generation',
      (harness: FinancialHarness) => Effect.promise(() => advanceGeneration(harness)),
    ],
  ] as const)(
    'an outcome commit refused with %s after the cancel call returns outcome_refused, keeps the request attempt_recorded and the action executing, and stores no cancellation evidence',
    async (reason, disturb) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const executing = await executingAction(harness, fence, `caller-refused-${reason}`);
        const actionId = executing.action.record.id;
        const quiet = recordingPort(Effect.succeed(pendingCancellation));
        await commitWorking(harness, executing, fence, quiet.port, [accepted(executing.action)]);
        const request = await requestCancellation(harness, executing.action);
        await trustCurrentTime(harness);
        const { port, cancels } = recordingPort(Effect.as(disturb(harness), pendingCancellation));

        const result = await runAttempt(harness, port, {
          requestId: request.id,
          executionGeneration: fence.executionGeneration,
        });

        expect(result).toEqual({ kind: 'outcome_refused', reason });
        expect(cancels).toHaveLength(1);
        expect(await requestStates(harness, actionId)).toEqual(['attempt_recorded']);
        expect(await actionState(harness, actionId)).toBe('executing');
        expect(await cancellationAttempts(harness, actionId)).toHaveLength(1);
        expect(await cancellationEvidenceCount(harness)).toBe(0);
      });
    },
  );

  it.each([
    [
      'clock_uncertain',
      (harness: FinancialHarness) => Effect.sync(() => setClockBehindLastTrusted(harness)),
    ],
    [
      'stale_generation',
      (harness: FinancialHarness) => Effect.promise(() => advanceGeneration(harness)),
    ],
  ] as const)(
    'an uncertain cancel whose outcome commit is refused with %s returns outcome_refused, leaves the request attempt_recorded and the action executing with its reservation active, writes no ambiguous resolution, and a second run is not eligible',
    async (reason, disturb) => {
      await withFinancialDatabase(async (harness) => {
        const fence = await prepareWorld(harness);
        const executing = await executingAction(
          harness,
          fence,
          `caller-uncertain-refused-${reason}`,
        );
        const actionId = executing.action.record.id;
        const quiet = recordingPort(Effect.succeed(pendingCancellation));
        await commitWorking(harness, executing, fence, quiet.port, [accepted(executing.action)]);
        const request = await requestCancellation(harness, executing.action);
        await trustCurrentTime(harness);
        const input = { requestId: request.id, executionGeneration: fence.executionGeneration };
        const { port, cancels } = recordingPort(
          Effect.gen(function* () {
            yield* disturb(harness);
            return yield* Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' }));
          }),
        );

        const result = await runAttempt(harness, port, input);
        const second = await runAttempt(harness, port, input);

        expect(result).toEqual({ kind: 'outcome_refused', reason });
        expect(second).toEqual({ kind: 'not_eligible' });
        expect(cancels).toHaveLength(1);
        expect(await requestStates(harness, actionId)).toEqual(['attempt_recorded']);
        expect(await actionState(harness, actionId)).toBe('executing');
        expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
        expect(await audits(harness, 'action.cancellation.resolved')).toEqual([]);
        expect(await cancellationEvidenceCount(harness)).toBe(0);
      });
    },
  );

  it.each([
    ['an unknown', `acr_${'f'.repeat(32)}`],
    ['a malformed', 'not-a-request'],
  ])('%s request ID is not eligible and calls no port', async (_case, requestId) => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));

      const result = await runAttempt(harness, port, {
        requestId,
        executionGeneration: fence.executionGeneration,
      });

      expect(result).toEqual({ kind: 'not_eligible' });
      expect(cancels).toEqual([]);
    });
  });

  it('a storage fault at the attempt audit records no attempt, keeps the request awaiting, and calls no port', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-fault');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      const request = await requestCancellation(harness, executing.action);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.cancellation.attempted' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await Effect.runPromise(
        Effect.result(
          cancellationAttempt(harness, port).runCancellationAttempt({
            requestId: request.id,
            executionGeneration: fence.executionGeneration,
          }),
        ),
      );

      if (result._tag !== 'Failure') throw new Error('expected the attempt to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await cancellationAttempts(harness, actionId)).toEqual([]);
      expect(await requestStates(harness, actionId)).toEqual(['awaiting_attempt']);
      expect(await audits(harness, 'action.cancellation.attempted')).toEqual([]);
      expect(cancels).toEqual([]);
    });
  });
});

describe('feature cancellation attempt with provider cancel requests', () => {
  it('with providerRequests true, an action with a recorded submission_accepted is cancelled through cancelWithRequest with its orderRef and the submission attempt recorded time under the cancellation access, never through the bare cancel', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-recorded');
      const actionId = executing.action.record.id;
      const { port, cancels, cancelRequests } = requestRecordingPort(
        Effect.succeed(pendingCancellation),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);
      advanceClock(harness, 9_000);

      const result = await runAttemptWithRequests(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      expect(executing.attempt.createdAt).toBe(iso(financialStart));
      expect(
        (
          await harness.query(
            "SELECT created_at FROM stendar_actions_attempts WHERE action_id = ? AND kind = 'cancellation'",
            [actionId],
          )
        ).map((row) => row.created_at),
      ).toEqual([iso(financialStart + 9_000)]);
      expect(cancelRequests).toEqual([
        {
          access: { actionId, bindingId, correlationId: `${actionId}:1` },
          request: { providerOrderRef: 'v-1', attemptRecordedAt: iso(financialStart) },
        },
      ]);
      expect(cancels).toEqual([]);
      expect(await requestStates(harness, actionId)).toEqual(['pending']);
    });
  });

  it('with providerRequests true, an action without a recorded submission_accepted is cancelled through cancelWithRequest with providerOrderRef null', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-no-evidence');
      const actionId = executing.action.record.id;
      const { port, cancels, cancelRequests } = requestRecordingPort(
        Effect.succeed(pendingCancellation),
      );
      const request = await requestCancellation(harness, executing.action);

      await runAttemptWithRequests(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(cancelRequests).toEqual([
        {
          access: { actionId, bindingId, correlationId: `${actionId}:1` },
          request: { providerOrderRef: null, attemptRecordedAt: iso(financialStart) },
        },
      ]);
      expect(cancels).toEqual([]);
    });
  });

  it('with providerRequests true, a cancelWithRequest failing with ExecutionUncertain resolves the request ambiguous, moves the action to reconciliation_required, and keeps every reservation active', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-ambiguous');
      const actionId = executing.action.record.id;
      const { port, cancels } = requestRecordingPort(
        Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' })),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttemptWithRequests(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('ambiguous');
      expect(await requestStates(harness, actionId)).toEqual(['ambiguous']);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await reservationStatuses(harness, actionId)).toEqual(['active']);
      expect(cancels).toEqual([]);
    });
  });

  it('with providerRequests true, a storage fault at the attempt audit records no attempt, keeps the request awaiting, and calls neither cancel member', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-fault');
      const actionId = executing.action.record.id;
      const { port, cancels, cancelRequests } = requestRecordingPort(
        Effect.succeed(pendingCancellation),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.cancellation.attempted' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await Effect.runPromise(
        Effect.result(
          cancellationAttemptWithRequests(harness, port).runCancellationAttempt({
            requestId: request.id,
            executionGeneration: fence.executionGeneration,
          }),
        ),
      );

      if (result._tag !== 'Failure') throw new Error('expected the attempt to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await cancellationAttempts(harness, actionId)).toEqual([]);
      expect(await requestStates(harness, actionId)).toEqual(['awaiting_attempt']);
      expect(cancelRequests).toEqual([]);
      expect(cancels).toEqual([]);
    });
  });

  it('with providerRequests false, a port that implements cancelWithRequest is cancelled only through the bare cancel, as in M3', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-flag-off');
      const actionId = executing.action.record.id;
      const { port, cancels, cancelRequests } = requestRecordingPort(
        Effect.succeed(pendingCancellation),
      );
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttempt(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      expect(cancels).toEqual([{ actionId, bindingId, correlationId: `${actionId}:1` }]);
      expect(cancelRequests).toEqual([]);
    });
  });

  it('with providerRequests true, a port without cancelWithRequest is cancelled through the bare cancel, as in M3', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await prepareWorld(harness);
      const executing = await executingAction(harness, fence, 'caller-request-no-member');
      const actionId = executing.action.record.id;
      const { port, cancels } = recordingPort(Effect.succeed(pendingCancellation));
      await commitWorking(harness, executing, fence, port, [accepted(executing.action)]);
      const request = await requestCancellation(harness, executing.action);

      const result = await runAttemptWithRequests(harness, port, {
        requestId: request.id,
        executionGeneration: fence.executionGeneration,
      });

      expect(result.kind).toBe('completed');
      expect(cancels).toEqual([{ actionId, bindingId, correlationId: `${actionId}:1` }]);
    });
  });
});
