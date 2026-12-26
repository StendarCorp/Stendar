import { Deferred, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ExecutionUncertain,
  type ActionCoverage,
  type ActionScopedAccess,
  type AttemptId,
  type EffectExecutionPort,
  type LookupResult,
  type ProviderEvidence,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import { createActionRecord, type ActionRow } from '@stendar/control/actions/assembly';
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import { ObservationBatchSchema, type ObservationBatch } from '@stendar/control/books';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeActionWorker } from '@stendar/control/coordination/action-worker';
import { makeCancellationAttempt } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
  makeInFlightPortCalls,
  makeOutcomeRecording,
  type InFlightPortCalls,
} from '@stendar/control/coordination/outcome-recording';
import { makeRestartHoldPrograms } from '@stendar/control/coordination/owner-programs';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import {
  makeRestartClassification,
  makeStartupObservation,
} from '@stendar/control/coordination/restart-classification';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import { StorageTransactionError, runtimeInstanceId } from '@stendar/control/resources';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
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
const firstInstance = 'instance-before-restart';
const restartedInstance = 'instance-after-restart';
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const createdBeforeRestart = financialStart - 60_000;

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

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
  readonly instanceId: string;
}

const activate = (harness: FinancialHarness, instanceId: string): Promise<Fence> =>
  harness.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: harness.access,
      instanceId,
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: harness.access,
      ownerId: runtimeInstanceId(instanceId),
      recordedAt: iso(financialStart),
    }),
    instanceId,
  }));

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

const createAction = async (
  harness: FinancialHarness,
  input: { readonly caller: string; readonly coverage: ActionCoverage },
): Promise<ActionRow> => {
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
  return harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: input.caller,
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial:
        input.coverage.kind === 'human_approval'
          ? {
              state: 'awaiting_approval',
              terminalCause: null,
              pendingReason: null,
              coverage: input.coverage,
            }
          : {
              state: 'scheduled',
              terminalCause: null,
              pendingReason: null,
              coverage: input.coverage,
            },
      recordedAt: iso(createdBeforeRestart),
    }),
  );
};

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

type ScopedCall = Pick<ActionScopedAccess, 'actionId' | 'bindingId' | 'correlationId'>;

interface LookupCall {
  readonly bindingId: string;
  readonly correlationId: string;
}

interface RecordingPort {
  readonly port: EffectExecutionPort;
  readonly submits: ScopedCall[];
  readonly lookups: LookupCall[];
}

const lostResponse: Submission = Effect.fail(
  new ExecutionUncertain({ reason: 'venue_response_lost' }),
);

const recordingPort = (): RecordingPort => {
  const submits: ScopedCall[] = [];
  const lookups: LookupCall[] = [];
  return {
    submits,
    lookups,
    port: {
      effectType: 'exchange',
      bindingId,
      prepare: () => Effect.succeed({ kind: 'ready' }),
      submit: (_plan, access) =>
        Effect.suspend(() => {
          submits.push({
            actionId: access.actionId,
            bindingId: access.bindingId,
            correlationId: access.correlationId,
          });
          return lostResponse;
        }),
      cancel: () => Effect.die(new Error('restart recovery never cancels')),
      lookup: (_plan: StoredPlan, access: ReadOnlyAccess, correlationId: string) =>
        Effect.sync(() => {
          lookups.push({ bindingId: access.bindingId, correlationId });
          return { kind: 'unavailable' } satisfies LookupResult;
        }),
      observe: () => Effect.succeed(null),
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

const venueProvenance = (binding: string, sourceSequence: number) => ({
  bindingId: binding,
  sourceSequence,
  observedAt: iso(financialStart - 30_000),
});

const venueBatch = (binding: string): ObservationBatch =>
  ObservationBatchSchema.parse({
    accounts: [
      {
        accountId: 'venue-account-1',
        executionPosture: posture,
        provenance: venueProvenance(binding, 1),
      },
    ],
    instruments: [
      {
        instrumentId: 'VTK-USD',
        baseAsset: 'VTK',
        quoteAsset: 'USD',
        executionPosture: posture,
        provenance: venueProvenance(binding, 1),
      },
    ],
    cash: [
      {
        accountId: 'venue-account-1',
        asset: 'USD',
        amount: '1000',
        executionPosture: posture,
        provenance: venueProvenance(binding, 1),
      },
    ],
    holdings: [
      {
        accountId: 'venue-account-1',
        instrumentId: 'VTK-USD',
        quantity: '5',
        executionPosture: posture,
        provenance: venueProvenance(binding, 1),
      },
    ],
  });

const observingPort = (
  binding: string,
  observe: () => Effect.Effect<ObservationBatch | null>,
): EffectExecutionPort => ({
  effectType: 'exchange',
  bindingId: binding,
  prepare: () => Effect.die(new Error('startup observation never prepares')),
  submit: () => Effect.die(new Error('startup observation never submits')),
  cancel: () => Effect.die(new Error('startup observation never cancels')),
  lookup: () => Effect.die(new Error('startup observation never looks up')),
  observe: (access: ReadOnlyAccess) =>
    access.bindingId === binding
      ? observe()
      : Effect.die(new Error('observe received access for another binding')),
  interpret: () => {
    throw new Error('startup observation never interprets');
  },
});

const observeAtStartup = (harness: FinancialHarness, ports: readonly EffectExecutionPort[]) =>
  Effect.runPromise(
    makeStartupObservation({ ...dependencies(harness), ports }).observeBindingsAtStartup(),
  );

const booksRows = async (harness: FinancialHarness) => ({
  accounts: await harness.query(
    'SELECT account_id, provenance_binding_id FROM stendar_books_accounts ORDER BY account_id',
  ),
  instruments: await harness.query(
    'SELECT instrument_id, base_asset, quote_asset FROM stendar_books_instruments ORDER BY instrument_id',
  ),
  cash: await harness.query(
    'SELECT account_id, asset, amount FROM stendar_books_cash_observations ORDER BY rowid',
  ),
  holdings: await harness.query(
    'SELECT account_id, instrument_id, quantity FROM stendar_books_holding_observations ORDER BY rowid',
  ),
  contradictions: await harness.query(
    'SELECT subject_kind, subject_id FROM stendar_books_contradictions ORDER BY rowid',
  ),
});

interface World {
  readonly harness: FinancialHarness;
  readonly before: Fence;
  readonly grant: string;
  readonly venue: RecordingPort;
  readonly inFlight: InFlightPortCalls;
}

const withWorld = (run: (world: World) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    const before = await activate(harness, firstInstance);
    const grant = await createGrant(harness);
    await run({
      harness,
      before,
      grant,
      venue: recordingPort(),
      inFlight: makeInFlightPortCalls(),
    });
  });

const programs = (world: World) => {
  const base = dependencies(world.harness);
  const ports = [world.venue.port];
  const { commitOutcome } = makeOutcomeRecording({ ...base, ports });
  return {
    executionStart: makeExecutionStart({
      ...base,
      materialBuilders: {},
      runtimeInstanceId: 'runtime-restart-classification',
    }),
    commitment: makeCommitment(base),
    worker: makeActionWorker({
      ...base,
      ports,
      inFlight: world.inFlight,
      executionStart: makeExecutionStart({
        ...base,
        materialBuilders: {},
        runtimeInstanceId: 'runtime-restart-classification',
      }),
      commitment: makeCommitment(base),
      commitOutcome,
      cancellationAttempt: makeCancellationAttempt({
        ...base,
        ports,
        inFlight: world.inFlight,
        commitOutcome,
      }),
    }),
    reconciliation: makeReconciliation({ ...base, ports, inFlight: world.inFlight, commitOutcome }),
  };
};

const claimedScheduled = async (world: World, caller: string): Promise<string> => {
  const action = await createAction(world.harness, {
    caller,
    coverage: {
      kind: 'standing_authorization',
      standingAuthorizationId: world.grant,
      standingAuthorizationVersion: 1,
    },
  });
  const start = await Effect.runPromise(
    programs(world).executionStart.startExecution({
      actionId: action.record.id,
      admissionEpoch: world.before.admissionEpoch,
      executionGeneration: world.before.executionGeneration,
      instanceId: world.before.instanceId,
    }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  return action.record.id;
};

interface AttemptedAction {
  readonly actionId: string;
  readonly attemptId: AttemptId;
}

const executingWithAttempt = async (world: World, caller: string): Promise<AttemptedAction> => {
  const action = await createAction(world.harness, {
    caller,
    coverage: {
      kind: 'standing_authorization',
      standingAuthorizationId: world.grant,
      standingAuthorizationVersion: 1,
    },
  });
  const actionId = action.record.id;
  const start = await Effect.runPromise(
    programs(world).executionStart.startExecution({
      actionId,
      admissionEpoch: world.before.admissionEpoch,
      executionGeneration: world.before.executionGeneration,
      instanceId: world.before.instanceId,
    }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  const committed = await Effect.runPromise(
    programs(world).commitment.commitAttempt({ actionId, claim: start.claim, bindingId }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  return { actionId, attemptId: committed.attempt.id };
};

const reconcilingBeforeRestart = async (world: World, caller: string): Promise<string> => {
  const { actionId, attemptId } = await executingWithAttempt(world, caller);
  const recorded = await Effect.runPromise(
    makeOutcomeRecording({
      ...dependencies(world.harness),
      ports: [world.venue.port],
    }).commitOutcome({
      actionId,
      attemptId,
      evidence: [],
      uncertain: true,
      executionGeneration: world.before.executionGeneration,
    }),
  );
  if (recorded.kind !== 'recorded')
    throw new Error(`expected an uncertain outcome ${recorded.kind}`);
  return actionId;
};

const awaitingApproval = async (world: World, caller: string): Promise<string> =>
  (await createAction(world.harness, { caller, coverage: { kind: 'human_approval' } })).record.id;

const holdRestart = async (harness: FinancialHarness) => {
  const held = await Effect.runPromise(
    makeRestartHoldPrograms(dependencies(harness)).set({
      humanId: enrolledHuman,
      held: true,
      expectedVersion: 0,
    }),
  );
  if (held.kind !== 'set') throw new Error(`expected the restart hold to be set ${held.kind}`);
};

const classify = (world: World, executionGeneration: number) =>
  Effect.runPromise(
    makeRestartClassification(dependencies(world.harness)).classifyAtStartup({
      executionGeneration,
    }),
  );

const runWorkerPass = (world: World, after: Fence) =>
  Effect.runPromise(
    programs(world).worker.runActionWorkerPass({
      admissionEpoch: after.admissionEpoch,
      executionGeneration: after.executionGeneration,
      instanceId: after.instanceId,
      activatedAt: iso(financialStart),
    }),
  );

const reconcileOnce = (world: World, after: Fence) =>
  Effect.runPromise(
    programs(world).reconciliation.reconcileOnce({
      executionGeneration: after.executionGeneration,
    }),
  );

const actionState = async (harness: FinancialHarness, actionId: string) =>
  (await harness.query('SELECT state FROM stendar_actions_records WHERE id = ?', [actionId]))[0]
    ?.state;

const actionVersion = async (harness: FinancialHarness, actionId: string) =>
  (await harness.query('SELECT version FROM stendar_actions_records WHERE id = ?', [actionId]))[0]
    ?.version;

const claimRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT execution_generation, status FROM stendar_actions_claims WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const reservationRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_kind, capacity_ref, status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const makeTimeUncertain = async (harness: FinancialHarness) => {
  await harness.execute(
    'INSERT OR REPLACE INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
  );
  harness.readings.wallClockMilliseconds = financialStart - 600_000;
  harness.readings.monotonicMilliseconds = financialStart + 1_000;
};

const auditsOf = async (harness: FinancialHarness, eventType: string) =>
  (
    await harness.query(
      'SELECT scope, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map((row) => ({
    scope: row.scope,
    actor_id: row.actor_id,
    recorded_at: row.recorded_at,
    evidence: JSON.parse(String(row.evidence_json)) as unknown,
  }));

afterEach(() => {
  removeFinancialDatabases();
});

describe('restart classification of work with a submission attempt', () => {
  it('an executing action claimed in generation 1 becomes reconciliation_required at generation 2 with one audit record naming it, its claim released and its reservations active, and recovery looks it up once without submitting', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const { actionId } = await executingWithAttempt(world, 'caller-executing');
      const reservationsBefore = await reservationRows(harness, actionId);
      const after = await activate(harness, restartedInstance);

      await classify(world, after.executionGeneration);

      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(await auditsOf(harness, 'action.restart.reconciliation-required')).toMatchObject([
        {
          scope: 'default',
          actor_id: 'kernel',
          evidence: { actionId, executionGeneration: after.executionGeneration },
        },
      ]);
      expect(await claimRows(harness, actionId)).toEqual([
        { execution_generation: 1, status: 'released' },
      ]);
      expect(reservationsBefore.length).toBeGreaterThan(0);
      expect(reservationsBefore.every((row) => row.status === 'active')).toBe(true);
      expect(await reservationRows(harness, actionId)).toEqual(reservationsBefore);

      await runWorkerPass(world, after);
      await reconcileOnce(world, after);

      expect(venue.lookups).toEqual([{ bindingId, correlationId: actionId }]);
      expect(venue.submits).toEqual([]);
      expect(await reservationRows(harness, actionId)).toEqual(reservationsBefore);
    });
  });
});

describe('restart classification of work without a submission attempt', () => {
  it('a scheduled action claimed in generation 1 stays scheduled with its claim released, and one generation 2 worker pass submits it once while it holds exactly one active reservation per capacity', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const actionId = await claimedScheduled(world, 'caller-scheduled');
      const reservationsBefore = await reservationRows(harness, actionId);
      const after = await activate(harness, restartedInstance);

      await classify(world, after.executionGeneration);

      expect(await actionState(harness, actionId)).toBe('scheduled');
      expect(await claimRows(harness, actionId)).toEqual([
        { execution_generation: 1, status: 'released' },
      ]);
      expect(await reservationRows(harness, actionId)).toEqual(reservationsBefore);

      await runWorkerPass(world, after);

      expect(venue.submits).toEqual([{ actionId, bindingId, correlationId: actionId }]);
      const reservationsAfter = await reservationRows(harness, actionId);
      expect(reservationsAfter).toEqual(reservationsBefore);
      const capacities = reservationsAfter.map((row) =>
        JSON.stringify([row.capacity_kind, row.capacity_ref]),
      );
      expect(new Set(capacities).size).toBe(capacities.length);
      expect(reservationsAfter.every((row) => row.status === 'active')).toBe(true);
    });
  });
});

describe('restart hold after classification', () => {
  it('with the restart hold set, classification reports the hold, a worker pass leaves the resumable action scheduled without submitting, and a reconciliation pass still looks up the reconciling action', async () => {
    await withWorld(async (world) => {
      const { harness, venue } = world;
      const { actionId: reconcilingId } = await executingWithAttempt(world, 'caller-executing');
      const resumableId = await claimedScheduled(world, 'caller-scheduled');
      await holdRestart(harness);
      const after = await activate(harness, restartedInstance);

      const result = await classify(world, after.executionGeneration);
      await runWorkerPass(world, after);
      await reconcileOnce(world, after);

      expect(result.restartHold).toBe(true);
      expect(await actionState(harness, resumableId)).toBe('scheduled');
      expect(venue.submits).toEqual([]);
      expect(await actionState(harness, reconcilingId)).toBe('reconciliation_required');
      expect(venue.lookups).toEqual([{ bindingId, correlationId: reconcilingId }]);
    });
  });
});

describe('restart classification of states it leaves alone', () => {
  it('awaiting_approval and reconciliation_required actions keep their version through classification', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const approvalId = await awaitingApproval(world, 'caller-approval');
      const reconcilingId = await reconcilingBeforeRestart(world, 'caller-reconciling');
      const approvalVersion = await actionVersion(harness, approvalId);
      const reconcilingVersion = await actionVersion(harness, reconcilingId);
      const after = await activate(harness, restartedInstance);

      await classify(world, after.executionGeneration);

      expect(await actionState(harness, approvalId)).toBe('awaiting_approval');
      expect(await actionVersion(harness, approvalId)).toBe(approvalVersion);
      expect(await actionState(harness, reconcilingId)).toBe('reconciliation_required');
      expect(await actionVersion(harness, reconcilingId)).toBe(reconcilingVersion);
    });
  });
});

describe('restart classification audit', () => {
  it('one action in each non-terminal state yields one action.restart.classified audit with the four counts, three released claims, the hold, the generation, and the posture', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      await executingWithAttempt(world, 'caller-executing');
      await claimedScheduled(world, 'caller-scheduled');
      await awaitingApproval(world, 'caller-approval');
      await reconcilingBeforeRestart(world, 'caller-reconciling');
      const after = await activate(harness, restartedInstance);

      const result = await classify(world, after.executionGeneration);

      const expected = {
        reconciliationRequired: 1,
        resumable: 1,
        awaitingApproval: 1,
        alreadyReconciling: 1,
        releasedClaims: 3,
        restartHold: false,
      };
      expect(result).toEqual(expected);
      expect(await auditsOf(harness, 'action.restart.classified')).toEqual([
        {
          scope: 'default',
          actor_id: 'kernel',
          recorded_at: iso(financialStart),
          evidence: {
            ...expected,
            executionGeneration: 2,
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('a database with no non-terminal action gets an all-zero result and no classification audit', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const after = await activate(harness, restartedInstance);

      const result = await classify(world, after.executionGeneration);

      expect(result).toEqual({
        reconciliationRequired: 0,
        resumable: 0,
        awaitingApproval: 0,
        alreadyReconciling: 0,
        releasedClaims: 0,
        restartHold: false,
      });
      expect(await auditsOf(harness, 'action.restart.classified')).toEqual([]);
    });
  });
});

describe('restart classification of an action that turns out to be damaged', () => {
  it('an action that cannot be read once its claim is released keeps that claim and its state, and the result and its audit count only the other actions', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const { actionId: damagedId } = await executingWithAttempt(world, 'caller-damaged');
      const { actionId: soundId } = await executingWithAttempt(world, 'caller-executing');
      const scheduledId = await claimedScheduled(world, 'caller-scheduled');
      const damagedVersion = await actionVersion(harness, damagedId);
      const after = await activate(harness, restartedInstance);
      await harness.execute(
        `CREATE TRIGGER damage_after_release AFTER UPDATE OF status ON stendar_actions_claims WHEN NEW.status = 'released' AND NEW.action_id = '${damagedId}' BEGIN UPDATE stendar_actions_records SET created_at = 'yesterday' WHERE id = NEW.action_id; END`,
      );

      const result = await classify(world, after.executionGeneration);

      const expected = {
        reconciliationRequired: 1,
        resumable: 1,
        awaitingApproval: 0,
        alreadyReconciling: 0,
        releasedClaims: 2,
        restartHold: false,
      };
      expect(result).toEqual(expected);
      expect(await auditsOf(harness, 'action.restart.classified')).toMatchObject([
        { evidence: { ...expected, executionGeneration: after.executionGeneration } },
      ]);
      expect(await claimRows(harness, damagedId)).toEqual([
        { execution_generation: 1, status: 'active' },
      ]);
      expect(await actionState(harness, damagedId)).toBe('executing');
      expect(await actionVersion(harness, damagedId)).toBe(damagedVersion);
      for (const actionId of [soundId, scheduledId]) {
        expect(await claimRows(harness, actionId)).toEqual([
          { execution_generation: 1, status: 'released' },
        ]);
      }
      expect(await actionState(harness, soundId)).toBe('reconciliation_required');
      expect(
        (await auditsOf(harness, 'action.restart.reconciliation-required')).map(
          ({ evidence }) => evidence,
        ),
      ).toMatchObject([{ actionId: soundId }]);
    });
  });
});

describe('restart classification under clock uncertainty', () => {
  it('with time uncertain, classification still moves the executing action to reconciliation_required and records its audit at the wall-clock time of the uncertain checkpoint', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const { actionId } = await executingWithAttempt(world, 'caller-executing');
      const after = await activate(harness, restartedInstance);
      await makeTimeUncertain(harness);

      const result = await classify(world, after.executionGeneration);

      expect(result.reconciliationRequired).toBe(1);
      expect(await actionState(harness, actionId)).toBe('reconciliation_required');
      expect(
        (await auditsOf(harness, 'action.restart.classified')).map((row) => row.recorded_at),
      ).toEqual([iso(financialStart - 600_000)]);
    });
  });
});

describe('restart classification atomicity', () => {
  it('a storage fault at the classification audit fails classification and leaves every action version and every claim unchanged', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const { actionId: executingId } = await executingWithAttempt(world, 'caller-executing');
      const scheduledId = await claimedScheduled(world, 'caller-scheduled');
      const after = await activate(harness, restartedInstance);
      const versionsBefore = [
        await actionVersion(harness, executingId),
        await actionVersion(harness, scheduledId),
      ];
      const claimsBefore = [
        await claimRows(harness, executingId),
        await claimRows(harness, scheduledId),
      ];
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const outcome = await Effect.runPromise(
        Effect.result(
          makeRestartClassification(dependencies(harness)).classifyAtStartup({
            executionGeneration: after.executionGeneration,
          }),
        ),
      );

      if (outcome._tag !== 'Failure') throw new Error('expected classification to fail');
      expect(outcome.failure).toBeInstanceOf(StorageTransactionError);
      expect([
        await actionVersion(harness, executingId),
        await actionVersion(harness, scheduledId),
      ]).toEqual(versionsBefore);
      expect([
        await claimRows(harness, executingId),
        await claimRows(harness, scheduledId),
      ]).toEqual(claimsBefore);
      expect(claimsBefore.flat().every((row) => row.status === 'active')).toBe(true);
      expect(await actionState(harness, executingId)).toBe('executing');
    });
  });
});

describe('startup binding observation', () => {
  it('a binding that observes one account, one instrument, one cash balance, and one holding publishes them with recorded 2 and one audit, and observing again reports duplicate 2 with one more audit', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const port = observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId)));

      const first = await observeAtStartup(harness, [port]);
      const rowsAfterFirst = await booksRows(harness);
      const second = await observeAtStartup(harness, [port]);

      const published = { bindingId, kind: 'published', duplicate: 0, stale: 0, contradictions: 0 };
      expect(first).toEqual([{ ...published, recorded: 2 }]);
      expect(second).toEqual([{ ...published, recorded: 0, duplicate: 2 }]);
      expect(rowsAfterFirst).toEqual({
        accounts: [{ account_id: 'venue-account-1', provenance_binding_id: bindingId }],
        instruments: [{ instrument_id: 'VTK-USD', base_asset: 'VTK', quote_asset: 'USD' }],
        cash: [{ account_id: 'venue-account-1', asset: 'USD', amount: '1000' }],
        holdings: [{ account_id: 'venue-account-1', instrument_id: 'VTK-USD', quantity: '5' }],
        contradictions: [],
      });
      expect(await booksRows(harness)).toEqual(rowsAfterFirst);
      expect(await auditsOf(harness, 'books.startup-observation.published')).toEqual([
        {
          scope: 'default',
          actor_id: 'kernel',
          recorded_at: iso(financialStart),
          evidence: {
            ...published,
            recorded: 2,
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
        {
          scope: 'default',
          actor_id: 'kernel',
          recorded_at: iso(financialStart),
          evidence: {
            ...published,
            recorded: 0,
            duplicate: 2,
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });
});

describe('startup binding observation that is unavailable', () => {
  it('a binding that returns null, one that sleeps past the port timeout, and one that dies each give unavailable, write nothing, and let the next binding publish', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const slowStarted = Effect.runSync(Deferred.make<void>());
      const ports = [
        observingPort('venue-null', () => Effect.succeed(null)),
        observingPort('venue-slow', () =>
          Effect.andThen(
            Deferred.succeed(slowStarted, undefined),
            Effect.as(
              Effect.sleep(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS * 2),
              venueBatch('venue-slow'),
            ),
          ),
        ),
        observingPort('venue-dead', () => Effect.die(new Error('venue process died'))),
        observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId))),
      ];

      const results = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const observing = yield* Effect.forkChild(
              makeStartupObservation({
                ...dependencies(harness),
                ports,
              }).observeBindingsAtStartup(),
            );
            yield* Deferred.await(slowStarted);
            yield* TestClock.adjust(ACTION_PORT_CALL_TIMEOUT_MILLISECONDS);
            return yield* Fiber.join(observing);
          }),
          TestClock.layer(),
        ),
      );

      expect(results).toEqual([
        { bindingId: 'venue-null', kind: 'unavailable' },
        { bindingId: 'venue-slow', kind: 'unavailable' },
        { bindingId: 'venue-dead', kind: 'unavailable' },
        {
          bindingId,
          kind: 'published',
          recorded: 2,
          duplicate: 0,
          stale: 0,
          contradictions: 0,
        },
      ]);
      expect((await booksRows(harness)).accounts).toEqual([
        { account_id: 'venue-account-1', provenance_binding_id: bindingId },
      ]);
      expect((await booksRows(harness)).contradictions).toEqual([]);
      expect(await auditsOf(harness, 'books.startup-observation.published')).toHaveLength(1);
    });
  });
});

describe('startup binding observation of a batch books rejects', () => {
  it('a binding whose batch mixes postures and one whose instrument identity is malformed each give unavailable, write nothing, and let the next binding publish', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const mixed = venueBatch('venue-mixed');
      const malformed = venueBatch('venue-malformed');
      const ports = [
        observingPort('venue-mixed', () =>
          Effect.succeed({
            ...mixed,
            cash: mixed.cash.map((cash) => ({
              ...cash,
              executionPosture: 'local_simulation' as const,
            })),
          }),
        ),
        observingPort('venue-malformed', () =>
          Effect.succeed({
            ...malformed,
            instruments: malformed.instruments.map((instrument) => ({
              ...instrument,
              instrumentId: 'VTK-EUR',
            })),
          }),
        ),
        observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId))),
      ];

      const results = await observeAtStartup(harness, ports);

      expect(results).toEqual([
        { bindingId: 'venue-mixed', kind: 'unavailable' },
        { bindingId: 'venue-malformed', kind: 'unavailable' },
        {
          bindingId,
          kind: 'published',
          recorded: 2,
          duplicate: 0,
          stale: 0,
          contradictions: 0,
        },
      ]);
      expect((await booksRows(harness)).accounts).toEqual([
        { account_id: 'venue-account-1', provenance_binding_id: bindingId },
      ]);
      expect((await booksRows(harness)).instruments).toEqual([
        { instrument_id: 'VTK-USD', base_asset: 'VTK', quote_asset: 'USD' },
      ]);
      expect(await auditsOf(harness, 'books.startup-observation.published')).toHaveLength(1);
    });
  });
});

describe('startup binding observation of an empty batch', () => {
  it('a binding that observes no facts gives published with zero counts, writes no books row, and appends no audit because the batch carries no posture', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const empty = ObservationBatchSchema.parse({
        accounts: [],
        instruments: [],
        cash: [],
        holdings: [],
      });

      const results = await observeAtStartup(harness, [
        observingPort(bindingId, () => Effect.succeed(empty)),
      ]);

      expect(results).toEqual([
        { bindingId, kind: 'published', recorded: 0, duplicate: 0, stale: 0, contradictions: 0 },
      ]);
      expect(await booksRows(harness)).toEqual({
        accounts: [],
        instruments: [],
        cash: [],
        holdings: [],
        contradictions: [],
      });
      expect(await auditsOf(harness, 'books.startup-observation.published')).toEqual([]);
    });
  });
});

describe('startup binding observation contradictions', () => {
  it('a second binding that reports the same account and instrument identities counts both identity contradictions in its result and audit while recording its own cash and holding', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      const otherBinding = 'other-venue';

      const results = await observeAtStartup(harness, [
        observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId))),
        observingPort(otherBinding, () => Effect.succeed(venueBatch(otherBinding))),
      ]);

      const second = {
        bindingId: otherBinding,
        kind: 'published',
        recorded: 2,
        duplicate: 0,
        stale: 0,
        contradictions: 2,
      };
      expect(results[1]).toEqual(second);
      expect((await booksRows(harness)).contradictions).toEqual([
        { subject_kind: 'account', subject_id: 'venue-account-1' },
        { subject_kind: 'instrument', subject_id: 'VTK-USD' },
      ]);
      expect((await auditsOf(harness, 'books.startup-observation.published'))[1]?.evidence).toEqual(
        {
          ...second,
          executionPosture: posture,
          stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
        },
      );
    });
  });
});

describe('startup binding observation atomicity', () => {
  it('a storage fault at the observation audit fails observation and leaves no books row from the batch', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const outcome = await Effect.runPromise(
        Effect.result(
          makeStartupObservation({
            ...dependencies(harness),
            ports: [observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId)))],
          }).observeBindingsAtStartup(),
        ),
      );

      if (outcome._tag !== 'Failure') throw new Error('expected observation to fail');
      expect(outcome.failure).toBeInstanceOf(StorageTransactionError);
      expect(await booksRows(harness)).toEqual({
        accounts: [],
        instruments: [],
        cash: [],
        holdings: [],
        contradictions: [],
      });
    });
  });
});

describe('startup binding observation under clock uncertainty', () => {
  it('with time uncertain, observation still publishes and stamps its books rows and audit with the wall-clock time of the uncertain checkpoint', async () => {
    await withWorld(async (world) => {
      const { harness } = world;
      await makeTimeUncertain(harness);

      const results = await observeAtStartup(harness, [
        observingPort(bindingId, () => Effect.succeed(venueBatch(bindingId))),
      ]);

      expect(results.map((result) => result.kind)).toEqual(['published']);
      expect(
        await harness.query('SELECT recorded_at FROM stendar_books_cash_observations'),
      ).toEqual([{ recorded_at: iso(financialStart - 600_000) }]);
      expect(
        (await auditsOf(harness, 'books.startup-observation.published')).map(
          (row) => row.recorded_at,
        ),
      ).toEqual([iso(financialStart - 600_000)]);
    });
  });
});
