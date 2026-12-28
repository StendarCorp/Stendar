import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim, ActionCoverage, PlanDraft, StoredPlan } from '@stendar/control/actions';
import { createActionRecord, type ActionRow } from '@stendar/control/actions/assembly';
import {
  CapabilityControlsDocumentSchema,
  type CapabilityControlField,
  type CapabilityControlsDocument,
  type LiveControlFacts,
} from '@stendar/control/authority/capability-controls';
import {
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  narrowCapabilityControls,
} from '@stendar/control/authority/capability-controls/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import {
  applyAcceptedStandingAuthorization,
  revokeStandingAuthorization,
} from '@stendar/control/authority/standing-authorizations/assembly';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  disableValuationParity,
} from '@stendar/control/authority/valuation-settings/assembly';
import { DecimalSchema, EffectFactsSchema } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  makeCommitment,
  type CommitmentDependencies,
  type CommitmentInput,
} from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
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
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const bindingId = 'verification-venue';
const validUntil = financialStart + 900_000;

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'a'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose'],
});

const draft = (worstCaseNotional: string): PlanDraft => ({
  effectType: 'exchange',
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'default',
    accountId: 'venue-account-1',
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId,
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional,
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: iso(validUntil),
});

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const dependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const executionStart = (harness: FinancialHarness) =>
  makeExecutionStart({
    ...dependencies(harness),
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId: 'runtime-commitment',
  });

const attemptCommit = (harness: FinancialHarness, input: CommitmentInput) =>
  Effect.runPromise(Effect.result(makeCommitment(dependencies(harness)).commitAttempt(input)));

const commit = async (harness: FinancialHarness, input: CommitmentInput) => {
  const result = await attemptCommit(harness, input);
  if (result._tag !== 'Success') throw new Error('expected commitment to complete');
  return result.success;
};

const abandon = (harness: FinancialHarness, input: { actionId: string; claim: ActionClaim }) =>
  Effect.runPromise(makeCommitment(dependencies(harness)).abandonBeforeAttempt(input));

const setClock = (harness: FinancialHarness, wallClock: number, monotonic = wallClock): void => {
  harness.readings.wallClockMilliseconds = wallClock;
  harness.readings.monotonicMilliseconds = monotonic;
};

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

const startWorker = (harness: FinancialHarness): Promise<Fence> =>
  harness.write((context) => ({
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

const advanceGeneration = (harness: FinancialHarness) =>
  harness.write((context) =>
    advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  );

const scheduledAction = async (
  harness: FinancialHarness,
  input: { readonly coverage: ActionCoverage; readonly coverageCutoff: number },
) => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({ kind: 'plan', draft: draft('6') })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: 'caller-commitment',
      coverageCutoff: input.coverageCutoff,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: input.coverage,
      },
      recordedAt: iso(financialStart),
    }),
  );
};

const started = async (harness: FinancialHarness, action: ActionRow, fence: Fence) => {
  const result = await Effect.runPromise(
    executionStart(harness).startExecution({
      actionId: action.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (result.kind !== 'reserved') throw new Error(`expected a reserved start ${result.kind}`);
  return result.claim;
};

const commitInput = (action: ActionRow, claim: ActionClaim): CommitmentInput => ({
  actionId: action.record.id,
  claim,
  bindingId,
});

const acceptPolicyDocument = (
  harness: FinancialHarness,
  input: { readonly expectedRevision: number; readonly document: unknown },
) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: input.expectedRevision,
      document: input.document,
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${String(input.expectedRevision).repeat(32)}`),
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
        callerRequestId: `caller-policy-${String(input.expectedRevision)}`,
        assignment: null,
      },
    });
  });

const venueAccountMatch = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'list', values: ['venue-account-1'] },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const venueAccountRule = (name: string, result: 'allow' | 'deny') => ({
  kind: 'effect_rule',
  name,
  match: venueAccountMatch,
  result,
});

const rollingBudgetRule = {
  kind: 'rolling_budget',
  name: 'venue-budget',
  match: venueAccountMatch,
  windowMilliseconds: day,
  maximumNotional: '1000',
  onExceed: 'approval_required',
};

const allowVenueAccount = (harness: FinancialHarness, rules: readonly unknown[] = []) =>
  acceptPolicyDocument(harness, {
    expectedRevision: 1,
    document: {
      defaultDecision: 'approval_required',
      rules: [venueAccountRule('allow-venue-account', 'allow'), ...rules],
    },
  });

const grantDocument = (amount: string) =>
  StandingAuthorizationDocumentSchema.parse({
    subject: { principalKind: 'agent', principalId: 'agent-1' },
    workspaceId: 'default',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['venue-account-1'] },
    instruments: { kind: 'list', values: ['VTK-USD'] },
    sides: { kind: 'any' },
    executionPostures: { kind: 'list', values: ['verification_fixture'] },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount },
    rollingNotional: { kind: 'bounded', amount, windowMilliseconds: day },
    rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  });

const createGrant = async (harness: FinancialHarness, requestDigit: string, amount: string) => {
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
        proposal: { kind: 'create_standing_authorization', document: grantDocument(amount) },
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

const revokeGrant = (harness: FinancialHarness, id: ReturnType<typeof standingAuthorizationId>) =>
  harness.write((context) =>
    revokeStandingAuthorization(context, {
      access: harness.access,
      id,
      expectedVersion: 1,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );

const stopAgentSelf = (harness: FinancialHarness) =>
  harness.write((context) =>
    recordStopEvent(context, {
      access: harness.access,
      scope: { kind: 'self', principalKind: 'agent', principalId: 'agent-1' },
      actor: { principalKind: 'agent', principalId: 'agent-1' },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: 'self-stop-1',
        callerRequestId: 'caller-self-stop-1',
      },
      recordedAt: iso(financialStart),
    }),
  );

const grantAction = async (harness: FinancialHarness) => {
  const fence = await startWorker(harness);
  const grant = await createGrant(harness, '1', '10');
  const action = await scheduledAction(harness, {
    coverage: grantCoverage(grant),
    coverageCutoff: 1,
  });
  return { fence, grant, action, claim: await started(harness, action, fence) };
};

const actionRecord = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, version, coverage_kind, standing_authorization_id FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];

const attemptRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT id, action_id, kind, ordinal, correlation_id, admission_epoch, execution_generation, execution_posture, status FROM stendar_actions_attempts',
  );

const activeReservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY rowid",
    [actionId],
  );

const claimRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action_id, admission_epoch, execution_generation, instance_id, status FROM stendar_actions_claims',
  );

const actionAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type LIKE 'action.%' ORDER BY ordinal",
  );

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const durableState = async (harness: FinancialHarness, actionId: string) => ({
  action: await actionRecord(harness, actionId),
  attempts: await attemptRows(harness),
  reservations: await activeReservations(harness, actionId),
  claims: await claimRows(harness),
  audits: await actionAudits(harness),
});

const releaseReservationByHand = (
  harness: FinancialHarness,
  actionId: string,
  capacityKind: 'standing_authorization' | 'policy_rule',
) =>
  harness.execute(
    "UPDATE stendar_authority_reservations SET status = 'released', resolved_at = ? WHERE action_id = ? AND capacity_kind = ? AND status = 'active'",
    [iso(financialStart), actionId, capacityKind],
  );

afterEach(removeFinancialDatabases);

const claimIdentityChanges = [
  ['instance', { instanceId: 'worker-instance-2' }],
  ['claim time', { claimedAt: iso(financialStart + 1) }],
] as const;

describe('commitment permission and submission attempt transition', () => {
  it('records submission attempt 0 correlated by the action ID, moves the action to executing with its reservation held, and mints access correlated by the action ID', async () => {
    await withFinancialDatabase(async (harness) => {
      const { fence, grant, action, claim } = await grantAction(harness);

      const result = await commit(harness, commitInput(action, claim));

      if (result.kind !== 'committed') throw new Error(`expected a commitment ${result.kind}`);
      expect(result.attempt).toMatchObject({
        actionId: action.record.id,
        kind: 'submission',
        ordinal: 0,
        correlationId: action.record.id,
        admissionEpoch: fence.admissionEpoch,
        executionGeneration: fence.executionGeneration,
        executionPosture: 'verification_fixture',
      });
      expect(result.action.record).toMatchObject({ state: 'executing', version: 2 });
      expect({ ...result.access }).toStrictEqual({
        actionId: action.record.id,
        bindingId,
        correlationId: action.record.id,
      });
      expect(await attemptRows(harness)).toHaveLength(1);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        { capacity_kind: 'standing_authorization', capacity_ref: grant, notional: '6', count: 1 },
      ]);
      const audits = await actionAudits(harness);
      expect(audits.map((audit) => audit.event_type)).toStrictEqual([
        'action.plan.stored',
        'action.execution.started',
        'action.attempt.recorded',
      ]);
      expect(audits[2]).toMatchObject({ scope: 'default', actor_id: 'kernel' });
      expect(auditEvidence(audits[2])).toStrictEqual({
        actionId: action.record.id,
        attemptId: result.attempt.id,
        kind: 'submission',
        admissionEpoch: fence.admissionEpoch,
        executionGeneration: fence.executionGeneration,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('lets a stop committed before the attempt record win: the action ends cancelled with emergency_stop, no attempt exists, and its reservation and claim are released', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      const { id: restrictionId } = await stopAgentSelf(harness);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect((await claimRows(harness)).map((row) => row.status)).toStrictEqual(['released']);
      expect(auditEvidence((await actionAudits(harness)).at(-1))).toStrictEqual({
        actionId: action.record.id,
        state: 'cancelled',
        terminalCause: 'emergency_stop',
        restrictionId,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('lets a revocation committed before the attempt record win: the action returns to scheduled pending_selection with no reservation, claim, or attempt, and records the release', async () => {
    await withFinancialDatabase(async (harness) => {
      const { grant, action, claim } = await grantAction(harness);
      await revokeGrant(harness, grant);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'restart_execution',
        action: {
          record: {
            id: action.record.id,
            state: 'scheduled',
            terminalCause: null,
            coverage: { kind: 'pending_selection' },
          },
        },
      });
      expect(await actionRecord(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminal_cause: null,
        version: 2,
        coverage_kind: 'pending_selection',
        standing_authorization_id: null,
      });
      const released = (await actionAudits(harness)).at(-1);
      expect(released).toMatchObject({ scope: 'default', event_type: 'action.execution.released' });
      expect(auditEvidence(released)).toStrictEqual({
        actionId: action.record.id,
        releasedCoverage: grantCoverage(grant),
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect((await claimRows(harness)).map((row) => row.status)).toStrictEqual(['released']);
      expect(await attemptRows(harness)).toStrictEqual([]);
    });
  });

  it('lets the next start of a restarted action fall back to the next grant under the same action ID and then commit', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const revoked = await createGrant(harness, '1', '10');
      const fallback = await createGrant(harness, '2', '50');
      const action = await scheduledAction(harness, {
        coverage: grantCoverage(revoked),
        coverageCutoff: 2,
      });
      const claim = await started(harness, action, fence);
      await revokeGrant(harness, revoked);
      await commit(harness, commitInput(action, claim));

      const restartedClaim = await started(harness, action, fence);
      const result = await commit(harness, commitInput(action, restartedClaim));

      expect(result).toMatchObject({
        kind: 'committed',
        action: { record: { id: action.record.id, state: 'executing' } },
      });
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        coverage_kind: 'standing_authorization',
        standing_authorization_id: fallback,
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        {
          capacity_kind: 'standing_authorization',
          capacity_ref: fallback,
          notional: '6',
          count: 1,
        },
      ]);
    });
  });

  it('restarts a policy_allow action when a policy change committed before the attempt record removes its allow rule', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await allowVenueAccount(harness);
      const action = await scheduledAction(harness, {
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      const claim = await started(harness, action, fence);
      await acceptPolicyDocument(harness, {
        expectedRevision: 2,
        document: { defaultDecision: 'approval_required', rules: [] },
      });

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'restart_execution',
        action: { record: { state: 'scheduled', coverage: { kind: 'pending_selection' } } },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect((await claimRows(harness)).map((row) => row.status)).toStrictEqual(['released']);
    });
  });

  it('ends an action denied with policy_denied and the policy blocker when a policy change committed before the attempt record denies it', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await allowVenueAccount(harness, [rollingBudgetRule]);
      const action = await scheduledAction(harness, {
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      const claim = await started(harness, action, fence);
      await acceptPolicyDocument(harness, {
        expectedRevision: 2,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('deny-venue-account', 'deny')],
        },
      });

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'ended',
        action: {
          record: { state: 'denied', terminalCause: 'policy_denied' },
          blocker: {
            code: 'POLICY_DENIED',
            message: 'policy revision 3 denied this proposal',
            details: { revision: 3, ruleName: 'deny-venue-account', control: 'policy_rule' },
          },
        },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
    });
  });

  it('returns stale_claim and writes nothing when the execution generation advances between start and commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await advanceGeneration(harness);
      const before = await durableState(harness, action.record.id);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(before.attempts).toStrictEqual([]);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('returns stale_claim and writes no restart, release, or audit when the execution generation advances and the grant is revoked between start and commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { grant, action, claim } = await grantAction(harness);
      await advanceGeneration(harness);
      await revokeGrant(harness, grant);
      const before = await durableState(harness, action.record.id);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(before.reservations).toHaveLength(1);
      expect(before.claims.map((row) => row.status)).toStrictEqual(['active']);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('returns stale_claim and writes no ending, release, or audit when the execution generation advances and a stop commits between start and commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await advanceGeneration(harness);
      await stopAgentSelf(harness);
      const before = await durableState(harness, action.record.id);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(before.action).toMatchObject({ state: 'scheduled' });
      expect(before.claims.map((row) => row.status)).toStrictEqual(['active']);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it.each(claimIdentityChanges)(
    'returns stale_claim and writes nothing for a claim at the current fence whose %s differs from the active claim',
    async (_field, change) => {
      await withFinancialDatabase(async (harness) => {
        const { action, claim } = await grantAction(harness);
        await stopAgentSelf(harness);
        const before = await durableState(harness, action.record.id);

        const result = await commit(harness, commitInput(action, { ...claim, ...change }));

        expect(result).toStrictEqual({ kind: 'stale_claim' });
        expect(await durableState(harness, action.record.id)).toStrictEqual(before);
      });
    },
  );

  it('returns stale_claim and writes nothing when the claim was released before commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await Effect.runPromise(
        executionStart(harness).releaseExecutionStart({ actionId: action.record.id }),
      );
      const before = await durableState(harness, action.record.id);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('restarts an action whose grant reservation was released by hand before commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await releaseReservationByHand(harness, action.record.id, 'standing_authorization');

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'restart_execution',
        action: { record: { state: 'scheduled', coverage: { kind: 'pending_selection' } } },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
    });
  });

  it('restarts a policy_allow action whose matched rolling-budget reservation was released by hand before commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await allowVenueAccount(harness, [rollingBudgetRule]);
      const action = await scheduledAction(harness, {
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      const claim = await started(harness, action, fence);
      await releaseReservationByHand(harness, action.record.id, 'policy_rule');

      const result = await commit(harness, commitInput(action, claim));

      expect(result.kind).toBe('restart_execution');
      expect(await attemptRows(harness)).toStrictEqual([]);
    });
  });

  it('ends an action plan_stale with plan_expired when the plan validUntil passes between start and commitment', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      setClock(harness, validUntil);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'plan_stale', terminalCause: 'plan_expired' } },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
    });
  });

  it('keeps the attempt and the executing state when a stop and a revocation commit after the attempt record', async () => {
    await withFinancialDatabase(async (harness) => {
      const { grant, action, claim } = await grantAction(harness);
      const committed = await commit(harness, commitInput(action, claim));
      const before = await attemptRows(harness);

      await stopAgentSelf(harness);
      await revokeGrant(harness, grant);

      expect(committed.kind).toBe('committed');
      expect(await attemptRows(harness)).toStrictEqual(before);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'executing',
        version: 2,
      });
    });
  });

  it('returns not_eligible and records no second attempt when commitment runs again for an executing action', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await commit(harness, commitInput(action, claim));
      const before = await durableState(harness, action.record.id);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'not_eligible' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('leaves no attempt and the action scheduled with its reservation and claim when a storage fault hits transitionAction after recordSubmissionAttempt', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'executing' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const before = await durableState(harness, action.record.id);

      const result = await attemptCommit(harness, commitInput(action, claim));

      if (result._tag !== 'Failure') throw new Error('expected commitment to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(before.action).toMatchObject({ state: 'scheduled' });
      expect(before.reservations).toHaveLength(1);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('leaves no attempt and the action scheduled with its reservation and claim when a storage fault hits the attempt audit append', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.attempt.recorded' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const before = await durableState(harness, action.record.id);

      const result = await attemptCommit(harness, commitInput(action, claim));

      if (result._tag !== 'Failure') throw new Error('expected commitment to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(before.attempts).toStrictEqual([]);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('returns clock_uncertain and writes no attempt, action version, release, or audit record when trusted time is uncertain', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      const before = await durableState(harness, action.record.id);
      setClock(harness, financialStart - 600_000, financialStart + 1_000);

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'clock_uncertain' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });
});

describe('preparation abandonment before the attempt record', () => {
  it('ends the action plan_stale with plan_out_of_envelope and releases its reservations and claim', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);

      const result = await abandon(harness, { actionId: action.record.id, claim });

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'plan_stale', terminalCause: 'plan_out_of_envelope' } },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect((await claimRows(harness)).map((row) => row.status)).toStrictEqual(['released']);
      const audits = await actionAudits(harness);
      expect(audits.at(-1)).toMatchObject({
        scope: 'default',
        event_type: 'action.execution.ended',
        actor_id: 'kernel',
      });
      expect(auditEvidence(audits.at(-1))).toStrictEqual({
        actionId: action.record.id,
        state: 'plan_stale',
        terminalCause: 'plan_out_of_envelope',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('returns stale_claim for a claim superseded by a later generation and not_eligible after the attempt record, writing nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      const first = await grantAction(harness);
      await commit(harness, commitInput(first.action, first.claim));
      const second = await scheduledAction(harness, {
        coverage: grantCoverage(await createGrant(harness, '2', '50')),
        coverageCutoff: 2,
      });
      const secondClaim = await started(harness, second, first.fence);
      const executionGeneration = await advanceGeneration(harness);
      await started(harness, second, { ...first.fence, executionGeneration });
      const before = {
        first: await durableState(harness, first.action.record.id),
        second: await durableState(harness, second.record.id),
      };

      const executing = await abandon(harness, {
        actionId: first.action.record.id,
        claim: first.claim,
      });
      const stale = await abandon(harness, { actionId: second.record.id, claim: secondClaim });

      expect(executing).toStrictEqual({ kind: 'not_eligible' });
      expect(stale).toStrictEqual({ kind: 'stale_claim' });
      expect({
        first: await durableState(harness, first.action.record.id),
        second: await durableState(harness, second.record.id),
      }).toStrictEqual(before);
    });
  });

  it.each(claimIdentityChanges)(
    'returns stale_claim and writes nothing for a claim at the current fence whose %s differs from the active claim',
    async (_field, change) => {
      await withFinancialDatabase(async (harness) => {
        const { action, claim } = await grantAction(harness);
        const before = await durableState(harness, action.record.id);

        const result = await abandon(harness, {
          actionId: action.record.id,
          claim: { ...claim, ...change },
        });

        expect(result).toStrictEqual({ kind: 'stale_claim' });
        expect(await durableState(harness, action.record.id)).toStrictEqual(before);
      });
    },
  );

  it('returns stale_claim and writes no ending, release, or audit when the execution generation advances while the old claim is still active', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await grantAction(harness);
      await advanceGeneration(harness);
      const before = await durableState(harness, action.record.id);

      const result = await abandon(harness, { actionId: action.record.id, claim });

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(before.claims.map((row) => row.status)).toStrictEqual(['active']);
      expect(before.reservations).toHaveLength(1);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });
});

type LiveControls = NonNullable<CommitmentDependencies['liveControls']>;

const connectionBinding = 'con_0123456789abcdef0123456789abcdef';

const parityBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const permittingControls = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '1000' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: day },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: day },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
});

const liveFactsFor = (plan: StoredPlan): LiveControlFacts | null =>
  plan.effectFacts.bindingId === connectionBinding
    ? {
        bindingId: connectionBinding,
        bindingWorkspaceId: 'default',
        connectorId: 'coinbase-advanced-trade',
        orderType: 'market',
        instrumentId: 'BTC-USD',
        quoteAsset: 'USD',
        feeAsset: 'USDC',
        worstCaseNotional: DecimalSchema.parse(plan.effectFacts.worstCaseNotional),
        requiredRecoveryStrength: 'none',
        valuation: { quote: { kind: 'control_currency' }, fee: parityBasis },
      }
    : null;

const liveControls: LiveControls = { factsFor: liveFactsFor };

const liveDependencies = (harness: FinancialHarness) => ({
  ...dependencies(harness),
  liveControls,
});

const liveExecutionStart = (harness: FinancialHarness) =>
  makeExecutionStart({
    ...liveDependencies(harness),
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId: 'runtime-commitment',
  });

const attemptLiveCommit = (harness: FinancialHarness, input: CommitmentInput) =>
  Effect.runPromise(Effect.result(makeCommitment(liveDependencies(harness)).commitAttempt(input)));

const liveCommit = async (harness: FinancialHarness, input: CommitmentInput) => {
  const result = await attemptLiveCommit(harness, input);
  if (result._tag !== 'Success') throw new Error('expected commitment to complete');
  return result.success;
};

const liveStarted = async (harness: FinancialHarness, action: ActionRow, fence: Fence) => {
  const result = await Effect.runPromise(
    liveExecutionStart(harness).startExecution({
      actionId: action.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  return result;
};

const withLiveControlsDatabase = <A>(
  run: (harness: FinancialHarness) => Promise<A>,
  seeded: CapabilityControlsDocument = permittingControls,
): Promise<A> =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
        ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    await harness.execute(
      'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
      [connectionBinding, 'default', JSON.stringify(seeded), 1, iso(financialStart)],
    );
    return run(harness);
  });

const narrowControls = (harness: FinancialHarness, document: CapabilityControlsDocument) =>
  harness.write((context) => {
    const result = narrowCapabilityControls(context, {
      access: harness.access,
      bindingId: connectionBinding,
      workspaceId: 'default',
      document,
      expectedVersion: 1,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    });
    if (result.kind !== 'narrowed') throw new Error(`expected a narrowing ${result.kind}`);
  });

const disableParity = (harness: FinancialHarness) =>
  harness.write((context) =>
    disableValuationParity(context, {
      access: harness.access,
      humanId: enrolledHuman,
      expectedVersion: 0,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );

const recordApprovalWithoutExpiry = async (
  harness: FinancialHarness,
  action: ActionRow,
): Promise<ActionRow> => {
  await harness.execute('UPDATE stendar_actions_records SET approval_no_expiry = 1 WHERE id = ?', [
    action.record.id,
  ]);
  return { ...action, approvalValidity: { kind: 'no_expiry' } };
};

const startedConnectionAction = async (harness: FinancialHarness) => {
  const fence = await startWorker(harness);
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => {
      const venue = draft('100');
      return {
        kind: 'plan',
        draft: {
          ...venue,
          effectFacts: EffectFactsSchema.parse({
            ...venue.effectFacts,
            instrumentIds: ['BTC-USD'],
            bindingId: connectionBinding,
            recoveryStrength: 'none',
            executionPosture: 'live_rail',
          }),
          executionPosture: 'live_rail',
        },
      };
    }),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const scheduled = await harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: 'caller-live-commitment',
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'human_approval' },
      },
      recordedAt: iso(financialStart),
    }),
  );
  const action = await recordApprovalWithoutExpiry(harness, scheduled);
  const result = await liveStarted(harness, action, fence);
  if (result.kind !== 'reserved') throw new Error(`expected a reserved start ${result.kind}`);
  return { fence, action, claim: result.claim };
};

const liveCommitInput = (action: ActionRow, claim: ActionClaim): CommitmentInput => ({
  actionId: action.record.id,
  claim,
  bindingId: connectionBinding,
});

const parsedBlocker = (value: unknown): unknown => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError('blocker_json must be text or null');
  return JSON.parse(value);
};

const blockerState = async (harness: FinancialHarness, actionId: string) => {
  const row = (
    await harness.query(
      'SELECT state, terminal_cause, version, blocker_json FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];
  return {
    state: row?.state,
    terminalCause: row?.terminal_cause,
    version: row?.version,
    blocker: parsedBlocker(row?.blocker_json),
  };
};

const activeClaims = (harness: FinancialHarness) =>
  harness.query("SELECT action_id FROM stendar_actions_claims WHERE status = 'active'");

const reservationStatuses = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT capacity_ref, status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY capacity_ref',
    [actionId],
  );

const controlRef = (field: CapabilityControlField) => ({
  kind: 'capability_control',
  bindingId: connectionBinding,
  field,
});

const withdrawnControl = (field: CapabilityControlField) => ({
  code: 'CAPABILITY_CONTROL_WITHDRAWN',
  message: `${field} no longer permits this order`,
  details: { control: controlRef(field), controls: [controlRef(field)] },
});

const exhaustedLimit = (field: 'limits.rollingNotional' | 'limits.rollingOrderCount') => ({
  code: 'CAPABILITY_CONTROL_WITHDRAWN',
  message: `${field} has no room for this order`,
  details: { control: controlRef(field), controls: [controlRef(field)] },
});

const rollingNotionalOf = (notional: string): CapabilityControlsDocument => ({
  ...permittingControls,
  limits: {
    ...permittingControls.limits,
    rollingNotional: {
      kind: 'value',
      notional: DecimalSchema.parse(notional),
      windowMilliseconds: day,
    },
  },
});

const unboundedOrderCount: CapabilityControlsDocument = {
  ...permittingControls,
  limits: { ...permittingControls.limits, rollingOrderCount: { kind: 'unbounded' } },
};

describe('commitment live controls', () => {
  it('blocks the commitment with CAPABILITY_CONTROL_WITHDRAWN, records no attempt, and releases the claim and every active reservation with the blocker when a narrowing commits after execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      expect(await activeReservations(harness, action.record.id)).toHaveLength(2);
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false });

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      expect(result).toMatchObject({
        kind: 'blocked',
        action: { record: { id: action.record.id, state: 'scheduled', version: 2 } },
      });
      expect(await blockerState(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 2,
        blocker: withdrawnControl('liveExecutionEnabled'),
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await reservationStatuses(harness, action.record.id)).toStrictEqual([
        { capacity_ref: `${connectionBinding}:rollingNotional`, status: 'released' },
        { capacity_ref: `${connectionBinding}:rollingOrderCount`, status: 'released' },
      ]);
      expect(await activeClaims(harness)).toStrictEqual([]);
      const audits = await actionAudits(harness);
      expect(audits.map((audit) => audit.event_type)).toStrictEqual([
        'action.plan.stored',
        'action.execution.started',
        'action.execution.blocked',
      ]);
      expect(audits[2]).toMatchObject({ scope: 'default', actor_id: 'kernel' });
      expect(auditEvidence(audits[2])).toStrictEqual({
        actionId: action.record.id,
        blocker: withdrawnControl('liveExecutionEnabled'),
        executionPosture: 'live_rail',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('blocks the commitment with VALUATION_WITHDRAWN naming USDC and records no attempt when parity is turned off after execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      await disableParity(harness);

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      const control = { kind: 'valuation_rule', asset: 'USDC' };
      expect(result.kind).toBe('blocked');
      expect(await blockerState(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 2,
        blocker: {
          code: 'VALUATION_WITHDRAWN',
          message: 'the valuation rule for USDC is no longer enabled',
          details: { control, controls: [control] },
        },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await activeClaims(harness)).toStrictEqual([]);
    });
  });

  it('blocks the commitment naming limits.rollingNotional and releases its reservations when the rolling notional limit narrows below the held worst case after execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      await narrowControls(harness, rollingNotionalOf('50'));

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      expect(result.kind).toBe('blocked');
      expect((await blockerState(harness, action.record.id)).blocker).toStrictEqual(
        exhaustedLimit('limits.rollingNotional'),
      );
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await activeClaims(harness)).toStrictEqual([]);
    });
  });

  it('ends an action whose approval validity disappears after execution start, naming the missing validity, with no attempt and its claim and reservations released', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      const held = await activeReservations(harness, action.record.id);
      await harness.execute(
        'UPDATE stendar_actions_records SET approval_no_expiry = 0 WHERE id = ?',
        [action.record.id],
      );

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      expect(held).not.toStrictEqual([]);
      expect(result).toMatchObject({
        kind: 'ended',
        action: {
          record: { state: 'cancelled', terminalCause: 'approval_expired' },
          blocker: { code: 'APPROVAL_VALIDITY_MISSING' },
        },
      });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await activeClaims(harness)).toStrictEqual([]);
      expect(auditEvidence((await actionAudits(harness)).at(-1))).toMatchObject({
        actionId: action.record.id,
        state: 'cancelled',
        terminalCause: 'approval_expired',
        blocker: { code: 'APPROVAL_VALIDITY_MISSING' },
      });
    });
  });

  it('returns stale_claim and writes no blocker, release, or audit when the execution generation advances and a narrowing commits between start and commitment', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      await advanceGeneration(harness);
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false });
      const before = await durableState(harness, action.record.id);

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'stale_claim' });
      expect(before.reservations).toHaveLength(2);
      expect(before.claims.map((row) => row.status)).toStrictEqual(['active']);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
      expect(await blockerState(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 1,
        blocker: null,
      });
      expect((await actionAudits(harness)).map((audit) => audit.event_type)).toStrictEqual([
        'action.plan.stored',
        'action.execution.started',
      ]);
    });
  });

  it('commits an action whose held worst case still fits when the rolling notional limit narrows after execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { action, claim } = await startedConnectionAction(harness);
      await narrowControls(harness, rollingNotionalOf('100'));

      const result = await liveCommit(harness, liveCommitInput(action, claim));

      expect(result.kind).toBe('committed');
      expect((await blockerState(harness, action.record.id)).blocker).toBeNull();
      expect(await attemptRows(harness)).toHaveLength(1);
    });
  });

  it('blocks the commitment naming limits.rollingOrderCount when a count limit is set after start on an unbounded limit, and lets the next start reserve under it and clear the blocker', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { fence, action, claim } = await startedConnectionAction(harness);
      await narrowControls(harness, {
        ...permittingControls,
        limits: {
          ...permittingControls.limits,
          rollingOrderCount: { kind: 'value', count: 5, windowMilliseconds: day },
        },
      });

      const committed = await liveCommit(harness, liveCommitInput(action, claim));
      const blocked = await blockerState(harness, action.record.id);
      const restarted = await liveStarted(harness, action, fence);

      expect(committed.kind).toBe('blocked');
      expect(blocked.blocker).toStrictEqual(withdrawnControl('limits.rollingOrderCount'));
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(restarted).toMatchObject({ kind: 'reserved', action: { blocker: null } });
      expect(await blockerState(harness, action.record.id)).toMatchObject({
        state: 'scheduled',
        version: 3,
        blocker: null,
      });
      expect(
        await harness.query(
          "SELECT capacity_ref, limit_count FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' AND capacity_ref LIKE '%rollingOrderCount'",
          [action.record.id],
        ),
      ).toStrictEqual([{ capacity_ref: `${connectionBinding}:rollingOrderCount`, limit_count: 5 }]);
    }, unboundedOrderCount);
  });

  it('changes nothing for an action whose attempt is recorded when a narrowing commits after the attempt record', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const { fence, action, claim } = await startedConnectionAction(harness);
      const committed = await liveCommit(harness, liveCommitInput(action, claim));
      if (committed.kind !== 'committed')
        throw new Error(`expected a commitment ${committed.kind}`);
      const before = await durableState(harness, action.record.id);
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false });

      const again = await liveCommit(harness, liveCommitInput(action, claim));
      const restarted = await liveStarted(harness, action, fence);

      expect(again).toStrictEqual({ kind: 'not_eligible' });
      expect(restarted).toStrictEqual({ kind: 'not_eligible' });
      expect(before.action).toMatchObject({ state: 'executing' });
      expect(before.reservations).toHaveLength(2);
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
      expect((await blockerState(harness, action.record.id)).blocker).toBeNull();
    });
  });

  it.each([
    [
      'the blocker write',
      'BEFORE UPDATE ON stendar_actions_records WHEN NEW.blocker_json IS NOT NULL',
    ],
    [
      'the audit append',
      "BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.execution.blocked'",
    ],
  ])(
    'leaves the action scheduled with its claim and reservations and no attempt or blocker when a storage fault hits %s',
    async (_participant, trigger) => {
      await withLiveControlsDatabase(async (harness) => {
        const { action, claim } = await startedConnectionAction(harness);
        await narrowControls(harness, { ...permittingControls, allowLiveTrading: false });
        await harness.execute(
          `CREATE TRIGGER inject_storage_fault ${trigger} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
        const before = await durableState(harness, action.record.id);

        const result = await attemptLiveCommit(harness, liveCommitInput(action, claim));

        if (result._tag !== 'Failure') throw new Error('expected commitment to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expect(before.reservations).toHaveLength(2);
        expect(before.claims).toHaveLength(1);
        expect(await durableState(harness, action.record.id)).toStrictEqual(before);
        expect((await blockerState(harness, action.record.id)).blocker).toBeNull();
      });
    },
  );
});
