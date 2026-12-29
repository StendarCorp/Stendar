import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanDraft, StoredPlan } from '@stendar/control/actions';
import { createActionsOwner } from '@stendar/control/actions/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  CapabilityControlsDocumentSchema,
  type CapabilityControlField,
  type CapabilityControlsDocument,
  type LiveControlFacts,
} from '@stendar/control/authority/capability-controls';
import {
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  CapabilityControlsStoredFactError,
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
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  ValuationSettingsStoredFactError,
  disableValuationParity,
} from '@stendar/control/authority/valuation-settings/assembly';
import { DecimalSchema, EffectFactsSchema } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import {
  makeProposalAcceptance,
  type ProposalAcceptanceBody,
  type ProposalAcceptanceDependencies,
} from '@stendar/control/coordination/proposal-acceptance';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  markTrustedTimeBehind,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { claimScheduled, holdWaitingWork, startWorker } from './support/emergency-stop-fixtures.js';
import { damageStopFacts, restrictionsTable } from './support/stop-check.js';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';
import { matching } from '../../tests/matchers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;

const agentCredentialId = `ncr_${'a'.repeat(32)}`;

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: agentCredentialId,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose'],
});

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-proposal-acceptance',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-08T11:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const runtimeInstanceId = 'runtime-proposal-acceptance';
const operationContractDigest = 'e'.repeat(64);
const validUntil = iso(financialStart + 900_000);

const tenUnits = {
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
};

const twentyUnits = {
  envelope: { side: 'buy', quantity: '20', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"20","side":"buy"}'),
};

const draft = (order: typeof tenUnits, worstCaseNotional = '100.5'): PlanDraft => ({
  effectType: 'exchange',
  envelope: order.envelope,
  digest: order.digest,
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'default',
    accountId: 'venue-account-1',
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'verification-venue',
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional,
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil,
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

const exchangeMaterialDigest = sha256(
  '{"consequences":"Debits venue-account-1","effectType":"exchange","expiresAt":"2026-10-08T12:15:00.000Z","feeExplanation":"No fee","lines":[{"disclosureClass":"identifier","label":"Account","value":"venue-account-1"}],"revision":"decision-material.v1","title":"Buy VTK"}',
);

const storeDraft = async (
  harness: FinancialHarness,
  principal: unknown,
  planDraft: PlanDraft,
): Promise<StoredPlan> => {
  const result = await Effect.runPromise(
    makePlanStorage({ resource: harness.resource, access: harness.access, clock: harness.clock })(
      principal,
      () => ({ kind: 'plan', draft: planDraft }),
    ),
  );
  if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
  return result.plan;
};

const storedPlan = (
  harness: FinancialHarness,
  principal: unknown,
  order: typeof tenUnits = tenUnits,
  worstCaseNotional = '100.5',
): Promise<StoredPlan> => storeDraft(harness, principal, draft(order, worstCaseNotional));

const proposalBody = (
  plan: StoredPlan,
  overrides: Partial<ProposalAcceptanceBody> = {},
): ProposalAcceptanceBody => ({
  planId: plan.id,
  planDigest: plan.digest,
  idempotencyKey: 'proposal-key-1',
  callerRequestId: 'caller-proposal-1',
  explanation: { reason: 'rebalance' },
  operationContractDigest,
  ...overrides,
});

type LiveControls = NonNullable<ProposalAcceptanceDependencies['liveControls']>;

const attemptAcceptance = (
  harness: FinancialHarness,
  principal: unknown,
  body: ProposalAcceptanceBody,
  materialBuilders: Readonly<Record<string, DecisionMaterialBuilder>> = {
    exchange: exchangeMaterial,
  },
  liveControls?: LiveControls,
) =>
  Effect.runPromise(
    Effect.result(
      makeProposalAcceptance({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
        materialBuilders,
        runtimeInstanceId,
        ...(liveControls === undefined ? {} : { liveControls }),
      }).acceptProposal({ principal, body }),
    ),
  );

const accept = async (
  harness: FinancialHarness,
  principal: unknown,
  body: ProposalAcceptanceBody,
) => {
  const result = await attemptAcceptance(harness, principal, body);
  if (result._tag !== 'Success') throw new Error('expected proposal acceptance to complete');
  return result.success;
};

const accepted = async (
  harness: FinancialHarness,
  principal: unknown,
  body: ProposalAcceptanceBody,
) => {
  const result = await accept(harness, principal, body);
  if (result.kind !== 'accepted') throw new Error(`expected an accepted proposal ${result.reason}`);
  return result;
};

const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'proposal-acceptance-route',
    }),
  );

const acceptPolicyDocument = (harness: FinancialHarness, document: unknown) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document,
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'c'.repeat(32)}`),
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
        callerRequestId: 'caller-policy-change',
        assignment: null,
      },
    });
  });

const venueAccountRule = (name: string, result: 'allow' | 'deny') => ({
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'effect_rule',
      name,
      match: {
        effectTypes: { kind: 'any' },
        accounts: { kind: 'list', values: ['venue-account-1'] },
        instruments: { kind: 'any' },
        sides: { kind: 'any' },
        executionPostures: { kind: 'any' },
      },
      result,
    },
  ],
});

const agentGrant = StandingAuthorizationDocumentSchema.parse({
  subject: { principalKind: 'agent', principalId: 'agent-1' },
  workspaceId: 'default',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['venue-account-1'] },
  instruments: { kind: 'list', values: ['VTK-USD'] },
  sides: { kind: 'any' },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '1000' },
  rollingNotional: { kind: 'bounded', amount: '5000', windowMilliseconds: day },
  rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
  expiry: { kind: 'no_expiry' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

const policyAllowsVenue = (harness: FinancialHarness) =>
  acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));

const createAgentGrant = async (
  harness: FinancialHarness,
  requestDigit: string,
  document: typeof agentGrant = agentGrant,
) => {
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
        proposal: { kind: 'create_standing_authorization', document },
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
    'SELECT id, sequence, version FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [requestId],
  );
  return { id: String(rows[0]?.id), sequence: rows[0]?.sequence, version: rows[0]?.version };
};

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

const actionRows = (harness: FinancialHarness) =>
  harness.query('SELECT id, plan_id, state FROM stendar_actions_records');

const bindingRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT principal_kind, principal_id, operation_id, idempotency_key, intent_digest, target_kind, target_id FROM stendar_actions_idempotency_bindings',
  );

const assignmentRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action_id, assignment_version, action_version, plan_digest, material_digest, material_json, selector_key, assigned_human_id, cause, status, runtime_instance_id, assigned_at FROM stendar_authority_proposal_assignments',
  );

const reservationRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action_id, capacity_kind, capacity_ref, notional, count, status, limit_notional, notional_window_milliseconds, limit_count, count_window_milliseconds FROM stendar_authority_reservations ORDER BY rowid',
  );

const acceptanceAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = 'action.proposal.accepted' ORDER BY ordinal",
  );

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const stateOutsideBindings = async (harness: FinancialHarness) => ({
  actions: await harness.query(
    'SELECT id, plan_id, state, version, updated_at FROM stendar_actions_records ORDER BY id',
  ),
  assignments: await assignmentRows(harness),
  audits: await harness.query('SELECT COUNT(*) AS records FROM stendar_audit_records'),
  reservations: await reservationRows(harness),
});

const expectNothingAccepted = async (harness: FinancialHarness) => {
  expect(await actionRows(harness)).toStrictEqual([]);
  expect(await bindingRows(harness)).toStrictEqual([]);
  expect(await assignmentRows(harness)).toStrictEqual([]);
  expect(await acceptanceAudits(harness)).toStrictEqual([]);
};

afterEach(removeFinancialDatabases);

describe('proposal acceptance coordinated transition', () => {
  it('routes a proposal with no policy rule, no grant, and a global route to human approval with an active version 1 assignment carrying the builder material digest', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.replayed).toBe(false);
      expect(result.action).toMatchObject({
        record: {
          version: 1,
          planId: plan.id,
          planDigest: tenUnits.digest,
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'human_approval' },
        },
        principalKind: 'agent',
        principalId: 'agent-1',
        coverageCutoff: 0,
        acceptedPolicyRevision: 1,
        blocker: null,
        explanation: { reason: 'rebalance' },
        callerRequestId: 'caller-proposal-1',
        createdAt: iso(financialStart),
      });
      const assignments = await assignmentRows(harness);
      expect(assignments).toHaveLength(1);
      expect(assignments[0]).toMatchObject({
        action_id: result.action.record.id,
        assignment_version: 1,
        action_version: 1,
        plan_digest: tenUnits.digest,
        material_digest: exchangeMaterialDigest,
        selector_key: 'global',
        assigned_human_id: 'human-1',
        cause: 'proposal_accepted',
        status: 'active',
        runtime_instance_id: runtimeInstanceId,
        assigned_at: iso(financialStart),
      });
      expect(JSON.parse(String(assignments[0]?.material_json))).toStrictEqual({
        revision: 'decision-material.v1',
        effectType: 'exchange',
        title: 'Buy VTK',
        lines: [{ label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' }],
        consequences: 'Debits venue-account-1',
        feeExplanation: 'No fee',
        expiresAt: validUntil,
      });
    });
  });

  it('commits exactly one action.proposal.accepted audit record with the full evidence and the plan posture together with the action', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      const audits = await acceptanceAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'action.proposal.accepted',
        actor_id: 'agent-1',
        recorded_at: iso(financialStart),
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: result.action.record.id,
        planId: plan.id,
        planDigest: tenUnits.digest,
        state: 'awaiting_approval',
        coverageKind: 'human_approval',
        standingAuthorizationId: null,
        pendingReason: null,
        assignmentVersion: 1,
        policy: {
          revision: 1,
          decision: 'approval_required',
          ruleName: null,
          control: 'default_decision',
        },
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'agent-1', subjectCredentialIds: [] },
      });
      expect(await bindingRows(harness)).toStrictEqual([
        {
          principal_kind: 'agent',
          principal_id: 'agent-1',
          operation_id: 'action.propose',
          idempotency_key: 'proposal-key-1',
          intent_digest: tenUnits.digest,
          target_kind: 'action',
          target_id: result.action.record.id,
        },
      ]);
    });
  });

  it('yields one action for two concurrent proposals with one key and one digest, and exactly one result is not a replay', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const results = await Promise.all([
        accepted(harness, agent, proposalBody(plan)),
        accepted(harness, agent, proposalBody(plan)),
      ]);

      const actions = await actionRows(harness);
      expect(actions).toHaveLength(1);
      expect(results.map((result) => result.action.record.id)).toStrictEqual([
        actions[0]?.id,
        actions[0]?.id,
      ]);
      expect(results.filter((result) => !result.replayed)).toHaveLength(1);
      expect(await bindingRows(harness)).toHaveLength(1);
      expect(await assignmentRows(harness)).toHaveLength(1);
      expect(await acceptanceAudits(harness)).toHaveLength(1);
    });
  });

  it('returns the stored action as a replay for a repeated key and digest without writing again', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const first = await accepted(harness, agent, proposalBody(plan));

      const repeated = await accepted(
        harness,
        agent,
        proposalBody(plan, { callerRequestId: 'caller-proposal-2' }),
      );

      expect(repeated).toStrictEqual({ kind: 'accepted', action: first.action, replayed: true });
      expect(await actionRows(harness)).toHaveLength(1);
      expect(await acceptanceAudits(harness)).toHaveLength(1);
    });
  });

  it('returns the stored action as a replay for a repeated key and digest while trusted time is uncertain, without writing again', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const first = await accepted(harness, agent, proposalBody(plan));
      const bindings = await bindingRows(harness);
      const state = await stateOutsideBindings(harness);
      await markTrustedTimeBehind(harness);

      const repeated = await accept(
        harness,
        agent,
        proposalBody(plan, { callerRequestId: 'caller-proposal-2' }),
      );

      expect(repeated).toStrictEqual({ kind: 'accepted', action: first.action, replayed: true });
      expect(await bindingRows(harness)).toStrictEqual(bindings);
      expect(await stateOutsideBindings(harness)).toStrictEqual(state);
    });
  });

  it('rejects a reused key with another stored plan digest as idempotency-mismatch and creates no second action, binding, or audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const first = await storedPlan(harness, agent, tenUnits);
      const second = await storedPlan(harness, agent, twentyUnits);
      const original = await accepted(harness, agent, proposalBody(first));

      const result = await accept(harness, agent, proposalBody(second));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect((await actionRows(harness)).map((row) => row.id)).toStrictEqual([
        original.action.record.id,
      ]);
      expect(await bindingRows(harness)).toHaveLength(1);
      expect(await assignmentRows(harness)).toHaveLength(1);
      expect(await acceptanceAudits(harness)).toHaveLength(1);
    });
  });

  it('answers a second proposal of one plan under a fresh key with the existing action as a replay, binds the fresh key to it, and writes no second action, assignment, or audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const first = await accepted(harness, agent, proposalBody(plan));

      const second = await accepted(
        harness,
        agent,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2', callerRequestId: 'caller-2' }),
      );

      expect(second).toStrictEqual({ kind: 'accepted', action: first.action, replayed: true });
      expect(await actionRows(harness)).toHaveLength(1);
      expect(await assignmentRows(harness)).toHaveLength(1);
      expect(await acceptanceAudits(harness)).toHaveLength(1);
      expect(
        (await bindingRows(harness)).map((row) => [row.idempotency_key, row.target_id]),
      ).toStrictEqual([
        ['proposal-key-1', first.action.record.id],
        ['proposal-key-2', first.action.record.id],
      ]);
    });
  });

  it('shows the stop that holds the action whenever its plan is proposed again, and to whoever reads it', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const { action } = await accepted(harness, agent, proposalBody(plan));
      const restrictionId = await holdWaitingWork(harness);
      const shown = {
        ...action,
        blocker: {
          code: 'EMERGENCY_STOP',
          message: 'an emergency stop at global holds this action, so it will not start',
          details: { restrictionId, scopeKey: 'global' },
        },
      };

      expect(await accepted(harness, agent, proposalBody(plan))).toStrictEqual({
        kind: 'accepted',
        action: shown,
        replayed: true,
      });
      expect(
        await accepted(harness, agent, proposalBody(plan, { idempotencyKey: 'proposal-key-2' })),
      ).toStrictEqual({ kind: 'accepted', action: shown, replayed: true });
      const owner = createActionsOwner(harness);
      expect(await Effect.runPromise(owner.read(agent, action.record.id))).toStrictEqual({
        kind: 'visible',
        action: shown,
      });
      expect(await Effect.runPromise(owner.list(agent, { cursor: null }))).toMatchObject({
        actions: [shown],
      });
      expect(
        await harness.query('SELECT blocker_json, version FROM stendar_actions_records'),
      ).toStrictEqual([{ blocker_json: null, version: 1 }]);
    });
  });

  it('answers the existing action, not plan-expired, when a plan that already has an action is proposed under a fresh key after it expired', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const first = await accepted(harness, agent, proposalBody(plan));
      harness.readings.wallClockMilliseconds = Date.parse(validUntil);
      harness.readings.monotonicMilliseconds = Date.parse(validUntil);

      const late = await accept(
        harness,
        agent,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(late).toStrictEqual({ kind: 'accepted', action: first.action, replayed: true });
      expect(await actionRows(harness)).toHaveLength(1);
    });
  });

  it('answers a denied action as a replay when its plan is proposed again under a fresh key, without evaluating policy again', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await acceptPolicyDocument(harness, venueAccountRule('deny-venue', 'deny'));
      const plan = await storedPlan(harness, agent);
      const first = await accepted(harness, agent, proposalBody(plan));

      const again = await accepted(
        harness,
        agent,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(first.action.record.state).toBe('denied');
      expect(again).toStrictEqual({ kind: 'accepted', action: first.action, replayed: true });
      expect(await actionRows(harness)).toHaveLength(1);
      expect(await acceptanceAudits(harness)).toHaveLength(1);
    });
  });

  it('rejects a repeated key under a changed operation contract digest as an idempotency mismatch and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      await accepted(harness, agent, proposalBody(plan));
      const before = {
        actions: await actionRows(harness),
        bindings: await bindingRows(harness),
        audits: await acceptanceAudits(harness),
      };

      const upgraded = await accept(
        harness,
        agent,
        proposalBody(plan, { operationContractDigest: 'd'.repeat(64) }),
      );

      expect(upgraded).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect({
        actions: await actionRows(harness),
        bindings: await bindingRows(harness),
        audits: await acceptanceAudits(harness),
      }).toStrictEqual(before);
    });
  });

  it('still answers unknown-plan to another principal for a plan that already has an action, and binds nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      await accepted(harness, agent, proposalBody(plan));

      const result = await accept(
        harness,
        human,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      expect((await bindingRows(harness)).map((row) => row.idempotency_key)).toStrictEqual([
        'proposal-key-1',
      ]);
    });
  });

  it('answers unknown-plan, not the action, to the same agent identity in another workspace for a plan that already has an action, and binds nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      await accepted(harness, agent, proposalBody(plan));
      const otherWorkspaceAgent = NonHumanCredentialPrincipalContextSchema.parse({
        ...agent,
        workspaceId: 'workspace-other',
      });

      const result = await accept(
        harness,
        otherWorkspaceAgent,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      expect((await bindingRows(harness)).map((row) => row.idempotency_key)).toStrictEqual([
        'proposal-key-1',
      ]);
    });
  });

  it('still answers unknown-plan to a wrong digest for a plan that already has an action, and binds nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent, tenUnits);
      await accepted(harness, agent, proposalBody(plan));

      const result = await accept(
        harness,
        agent,
        proposalBody(plan, { idempotencyKey: 'proposal-key-2', planDigest: twentyUnits.digest }),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      expect((await bindingRows(harness)).map((row) => row.idempotency_key)).toStrictEqual([
        'proposal-key-1',
      ]);
    });
  });

  it('gives each plan at most one action, and every accepted answer for a plan names that action, over any order of proposals with fresh and reused keys', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      let run = 0;
      const proposal = fc.record({
        plan: fc.constantFrom(0, 1),
        key: fc.constantFrom('a', 'b', 'c', 'd'),
      });
      await fc.assert(
        fc.asyncProperty(fc.array(proposal, { minLength: 1, maxLength: 8 }), async (proposals) => {
          run += 1;
          const plans = [
            await storedPlan(harness, agent, tenUnits),
            await storedPlan(harness, agent, twentyUnits),
          ];
          const keyPlan = new Map<string, number>();
          const planAction = new Map<number, string>();
          for (const { plan: index, key } of proposals) {
            const plan = plans[index];
            if (plan === undefined) throw new Error('expected a stored plan');
            const idempotencyKey = `run-${run}-key-${key}`;
            const before = await stateOutsideBindings(harness);
            const result = await accept(harness, agent, proposalBody(plan, { idempotencyKey }));
            const boundPlan = keyPlan.get(idempotencyKey) ?? index;
            keyPlan.set(idempotencyKey, boundPlan);
            if (boundPlan !== index) {
              expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
              continue;
            }
            if (result.kind !== 'accepted') throw new Error(`expected acceptance ${result.reason}`);
            const known = planAction.get(index);
            expect(result.replayed).toBe(known !== undefined);
            if (known !== undefined) {
              expect(await stateOutsideBindings(harness)).toStrictEqual(before);
            }
            expect(result.action.record.id).toBe(known ?? result.action.record.id);
            planAction.set(index, result.action.record.id);
          }
          const stored = await harness.query(
            'SELECT plan_id, COUNT(*) AS actions FROM stendar_actions_records WHERE plan_id IN (?, ?) GROUP BY plan_id',
            plans.map((plan) => plan.id),
          );
          expect(stored.map((row) => row.actions)).toStrictEqual(
            [...planAction.keys()].map(() => 1),
          );
        }),
        propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { seeded: 40, random: 200 }),
      );
    });
  }, 120_000);

  it('returns unknown-plan for a plan stored by another principal and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const humanPlan = await storedPlan(harness, human);

      const result = await accept(harness, agent, proposalBody(humanPlan));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      await expectNothingAccepted(harness);
    });
  });

  it('returns unknown-plan for a digest that differs from the stored plan and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent, tenUnits);

      const result = await accept(
        harness,
        agent,
        proposalBody(plan, { planDigest: twentyUnits.digest }),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      await expectNothingAccepted(harness);
    });
  });

  it('returns unknown-plan for a malformed plan identity and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const result = await accept(harness, agent, proposalBody(plan, { planId: 'not-a-plan' }));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'unknown-plan' });
      await expectNothingAccepted(harness);
    });
  });

  it('returns plan-expired when the trusted clock equals the plan validUntil and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      harness.readings.wallClockMilliseconds = Date.parse(validUntil);
      harness.readings.monotonicMilliseconds = Date.parse(validUntil);

      const result = await accept(harness, agent, proposalBody(plan));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'plan-expired' });
      await expectNothingAccepted(harness);
    });
  });

  it('returns the clock report as a clock-uncertain rejection and writes nothing when trusted time is uncertain', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;

      const result = await accept(harness, agent, proposalBody(plan));

      expect(result).toStrictEqual({
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 600_000 },
      });
      await expectNothingAccepted(harness);
    });
  });

  it('schedules a proposal that policy allows with policy_allow coverage and no assignment', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action).toMatchObject({
        record: {
          state: 'scheduled',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'policy_allow' },
        },
        acceptedPolicyRevision: 2,
        blocker: null,
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(auditEvidence((await acceptanceAudits(harness))[0])).toMatchObject({
        state: 'scheduled',
        coverageKind: 'policy_allow',
        assignmentVersion: null,
        policy: {
          revision: 2,
          decision: 'allow',
          ruleName: 'allow-venue-account',
          control: 'policy_rule',
        },
      });
    });
  });

  it('does not schedule a second notional-80 proposal as policy_allow after a rolling budget of 100 holds the first, and reserves the matched budget and velocity', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await acceptPolicyDocument(harness, {
        defaultDecision: 'approval_required',
        rules: [
          {
            kind: 'effect_rule',
            name: 'allow-venue-account',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'list', values: ['venue-account-1'] },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            result: 'allow',
          },
          {
            kind: 'rolling_budget',
            name: 'rolling-notional-100',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'list', values: ['venue-account-1'] },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            windowMilliseconds: day,
            maximumNotional: '100',
            onExceed: 'deny',
          },
          {
            kind: 'velocity',
            name: 'rolling-count-10',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'list', values: ['venue-account-1'] },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            windowMilliseconds: day,
            maximumCount: 10,
            onExceed: 'deny',
          },
        ],
      });
      const plan = await storedPlan(harness, agent, tenUnits, '80');
      const secondPlan = await storedPlan(harness, agent, twentyUnits, '80');

      const first = await accepted(harness, agent, proposalBody(plan));
      const second = await accepted(
        harness,
        agent,
        proposalBody(secondPlan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(first.action.record).toMatchObject({
        state: 'scheduled',
        coverage: { kind: 'policy_allow' },
      });
      expect(second.action.record).toMatchObject({
        state: 'denied',
        terminalCause: 'policy_denied',
        coverage: { kind: 'pending_selection' },
      });
      expect(second.action.blocker).toMatchObject({
        code: 'POLICY_DENIED',
        details: { ruleName: 'rolling-notional-100', control: 'raise_limit' },
      });
      expect(await reservationRows(harness)).toStrictEqual([
        {
          action_id: first.action.record.id,
          capacity_kind: 'policy_rule',
          capacity_ref: 'rolling-notional-100',
          notional: '80',
          count: 1,
          status: 'active',
          limit_notional: null,
          notional_window_milliseconds: null,
          limit_count: null,
          count_window_milliseconds: null,
        },
        {
          action_id: first.action.record.id,
          capacity_kind: 'policy_rule',
          capacity_ref: 'rolling-count-10',
          notional: '80',
          count: 1,
          status: 'active',
          limit_notional: null,
          notional_window_milliseconds: null,
          limit_count: null,
          count_window_milliseconds: null,
        },
      ]);
    });
  });

  it('schedules an approval-required proposal under the matching standing authorization of sequence 1 and records that grant', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const grant = await createAgentGrant(harness, '1');
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(grant).toMatchObject({ sequence: 1, version: 1 });
      expect(result.action).toMatchObject({
        record: {
          state: 'scheduled',
          pendingReason: null,
          coverage: {
            kind: 'standing_authorization',
            standingAuthorizationId: grant.id,
            standingAuthorizationVersion: 1,
          },
        },
        coverageCutoff: 1,
        acceptedPolicyRevision: 1,
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(auditEvidence((await acceptanceAudits(harness))[0])).toMatchObject({
        state: 'scheduled',
        coverageKind: 'standing_authorization',
        standingAuthorizationId: grant.id,
        assignmentVersion: null,
      });
    });
  });

  it('schedules only one notional-80 proposal under a rolling-count-1 grant and holds that grant capacity', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const grant = await createAgentGrant(
        harness,
        '2',
        StandingAuthorizationDocumentSchema.parse({
          ...agentGrant,
          perActionNotional: { kind: 'bounded', amount: '100' },
          rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
          rollingCount: { kind: 'bounded', count: 1, windowMilliseconds: day },
        }),
      );
      const plan = await storedPlan(harness, agent, tenUnits, '80');
      const secondPlan = await storedPlan(harness, agent, twentyUnits, '80');

      const first = await accepted(harness, agent, proposalBody(plan));
      const second = await accepted(
        harness,
        agent,
        proposalBody(secondPlan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(first.action.record).toMatchObject({
        state: 'scheduled',
        coverage: {
          kind: 'standing_authorization',
          standingAuthorizationId: grant.id,
          standingAuthorizationVersion: 1,
        },
      });
      expect(second.action.record).toMatchObject({
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval' },
      });
      expect(await reservationRows(harness)).toStrictEqual([
        {
          action_id: first.action.record.id,
          capacity_kind: 'standing_authorization',
          capacity_ref: grant.id,
          notional: '80',
          count: 1,
          status: 'active',
          limit_notional: '100',
          notional_window_milliseconds: day,
          limit_count: 1,
          count_window_milliseconds: day,
        },
      ]);
    });
  });

  it('keeps the capacity of a scheduled action that a stop held before its first start, so the next proposal waits for approval', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await createAgentGrant(
        harness,
        '2',
        StandingAuthorizationDocumentSchema.parse({
          ...agentGrant,
          perActionNotional: { kind: 'bounded', amount: '100' },
          rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
          rollingCount: { kind: 'bounded', count: 1, windowMilliseconds: day },
        }),
      );
      const fence = await startWorker(harness);
      const held = await accepted(
        harness,
        agent,
        proposalBody(await storedPlan(harness, agent, tenUnits, '80')),
      );
      const reserved = await reservationRows(harness);
      await holdWaitingWork(harness);

      await expect(claimScheduled(harness, fence, held.action)).rejects.toThrow(
        'expected a reserved start held',
      );
      const next = await accepted(
        harness,
        agent,
        proposalBody(await storedPlan(harness, agent, twentyUnits, '80'), {
          idempotencyKey: 'proposal-key-2',
        }),
      );

      expect(held.action.record.state).toBe('scheduled');
      expect(next.action.record.state).toBe('awaiting_approval');
      expect(reserved).toMatchObject([{ action_id: held.action.record.id, status: 'active' }]);
      expect(await reservationRows(harness)).toStrictEqual(reserved);
    });
  });

  it('never covers an accepted action with a grant created after its coverage cutoff was read', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);
      const pending = await accepted(harness, agent, proposalBody(plan));
      const grant = await createAgentGrant(harness, '1');
      const laterPlan = await storedPlan(harness, agent, twentyUnits);

      const repeated = await accepted(harness, agent, proposalBody(plan));
      const later = await accepted(
        harness,
        agent,
        proposalBody(laterPlan, { idempotencyKey: 'proposal-key-2' }),
      );

      expect(pending.action).toMatchObject({
        record: { state: 'awaiting_approval', coverage: { kind: 'human_approval' } },
        coverageCutoff: 0,
      });
      expect(repeated).toStrictEqual({
        kind: 'accepted',
        action: pending.action,
        replayed: true,
      });
      expect(later.action).toMatchObject({
        record: {
          state: 'scheduled',
          coverage: { kind: 'standing_authorization', standingAuthorizationId: grant.id },
        },
        coverageCutoff: 1,
      });
    });
  });

  it('durably denies a proposal under an active emergency stop with the stop blocker even when policy allows it', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));
      const stop = await stopAgentSelf(harness);
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action).toMatchObject({
        record: {
          state: 'denied',
          terminalCause: 'emergency_stop',
          pendingReason: null,
          coverage: { kind: 'pending_selection' },
        },
        acceptedPolicyRevision: 2,
        blocker: {
          code: 'EMERGENCY_STOP',
          message: 'emergency stop at self:agent:agent-1 is active',
          details: { restrictionId: stop.id, scopeKey: 'self:agent:agent-1' },
        },
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(await bindingRows(harness)).toHaveLength(1);
      expect(auditEvidence((await acceptanceAudits(harness))[0])).toMatchObject({
        state: 'denied',
        coverageKind: 'pending_selection',
        assignmentVersion: null,
      });
    });
  });

  it.each([
    ['a policy that allows it', policyAllowsVenue],
    ['a standing authorization', (harness: FinancialHarness) => createAgentGrant(harness, '1')],
    ['a person who could approve it', () => Promise.resolve()],
  ])(
    'fails a proposal under a stop with an unreadable event beside %s, and stores no action, budget or question for it',
    async (_, prepare) => {
      await withFinancialDatabase(async (harness) => {
        await installGlobalRoute(harness);
        await prepare(harness);
        await stopAgentSelf(harness);
        await damageStopFacts(harness, `UPDATE ${restrictionsTable} SET event = 'x'`, []);
        const plan = await storedPlan(harness, agent);

        expect(await attemptAcceptance(harness, agent, proposalBody(plan))).toMatchObject({
          _tag: 'Failure',
          failure: { cause: { _tag: 'EmergencyStoredFactError', fact: 'restriction' } },
        });

        expect(await harness.query('SELECT id FROM stendar_actions_records')).toStrictEqual([]);
        expect(await reservationRows(harness)).toStrictEqual([]);
        expect(await assignmentRows(harness)).toStrictEqual([]);
        expect(await acceptanceAudits(harness)).toStrictEqual([]);
      });
    },
  );

  it('durably denies a proposal that a deny rule matches with the policy blocker naming the rule', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await acceptPolicyDocument(harness, venueAccountRule('deny-venue-account', 'deny'));
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action).toMatchObject({
        record: {
          state: 'denied',
          terminalCause: 'policy_denied',
          pendingReason: null,
          coverage: { kind: 'pending_selection' },
        },
        acceptedPolicyRevision: 2,
        blocker: {
          code: 'POLICY_DENIED',
          message: 'policy revision 2 denied this proposal',
          details: { revision: 2, ruleName: 'deny-venue-account', control: 'policy_rule' },
        },
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
    });
  });

  it('leaves a proposal routed to an inactive human pending with approval_destination_unavailable and writes no assignment', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await harness.execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
      );
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action.record).toMatchObject({
        state: 'awaiting_approval',
        pendingReason: 'approval_destination_unavailable',
        coverage: { kind: 'human_approval' },
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(auditEvidence((await acceptanceAudits(harness))[0])).toMatchObject({
        pendingReason: 'approval_destination_unavailable',
        assignmentVersion: null,
      });
    });
  });

  it('leaves a proposal pending with approval_destination_unavailable and writes no assignment when no global route exists', async () => {
    await withFinancialDatabase(async (harness) => {
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action.record).toMatchObject({
        state: 'awaiting_approval',
        pendingReason: 'approval_destination_unavailable',
        coverage: { kind: 'human_approval' },
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
    });
  });

  it.each([
    ['createActionRecord', 'stendar_actions_records'],
    ['insertProposalAssignment', 'stendar_authority_proposal_assignments'],
    ['insertIdempotencyBinding', 'stendar_actions_idempotency_bindings'],
    ['the audit append', 'stendar_audit_records'],
  ])(
    'leaves no action, assignment, binding, or audit record when a storage fault hits %s',
    async (_participant, table) => {
      await withFinancialDatabase(async (harness) => {
        await installGlobalRoute(harness);
        const plan = await storedPlan(harness, agent);
        await harness.execute(
          `CREATE TRIGGER inject_storage_fault BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        const result = await attemptAcceptance(harness, agent, proposalBody(plan));

        if (result._tag !== 'Failure') throw new Error('expected proposal acceptance to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        await expectNothingAccepted(harness);
      });
    },
  );

  it('leaves no action, assignment, binding, audit record, or reservation when a storage fault hits the capacity reservation insert', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await createAgentGrant(harness, '3');
      const plan = await storedPlan(harness, agent);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_authority_reservations BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await attemptAcceptance(harness, agent, proposalBody(plan));

      if (result._tag !== 'Failure') throw new Error('expected proposal acceptance to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      await expectNothingAccepted(harness);
      expect(await reservationRows(harness)).toStrictEqual([]);
    });
  });

  it('fails with a TypeError and writes nothing when a routed proposal has no decision material builder for its effect type', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const result = await attemptAcceptance(harness, agent, proposalBody(plan), {});

      if (result._tag !== 'Failure') throw new Error('expected proposal acceptance to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(result.failure.cause).toBeInstanceOf(TypeError);
      await expectNothingAccepted(harness);
    });
  });

  it('stores the proposer credential ID and revocation version on an agent action', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, agent);

      const result = await accepted(harness, agent, proposalBody(plan));

      expect(result.action.proposerCredential).toStrictEqual({
        credentialId: agentCredentialId,
        revocationVersion: 1,
      });
    });
  });

  it('stores no proposer credential on a human action and attributes its audit record to the human', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const plan = await storedPlan(harness, human);

      const result = await accepted(harness, human, proposalBody(plan));

      expect(result.action).toMatchObject({
        principalKind: 'human',
        principalId: 'human-1',
        proposerCredential: null,
        record: { state: 'awaiting_approval', coverage: { kind: 'human_approval' } },
      });
      expect((await acceptanceAudits(harness))[0]).toMatchObject({ actor_id: 'human-1' });
    });
  });
});

const connectionBinding = 'con_0123456789abcdef0123456789abcdef';

const parityBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const satisfiedFacts: LiveControlFacts = {
  bindingId: connectionBinding,
  bindingWorkspaceId: 'default',
  connectorId: 'coinbase-advanced-trade',
  orderType: 'market',
  instrumentId: 'BTC-USD',
  quoteAsset: 'USD',
  feeAsset: 'USDC',
  worstCaseNotional: DecimalSchema.parse('100.5'),
  requiredRecoveryStrength: 'none',
  valuation: { quote: { kind: 'control_currency' }, fee: parityBasis },
};

const permittingControls = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '100.5' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: day },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: day },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
});

const capabilityControlFieldsInOrder: readonly CapabilityControlField[] = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
  'limits.rollingNotional',
  'limits.rollingOrderCount',
  'weakRecovery',
];

const connectionDraft = (): PlanDraft => {
  const venue = draft(tenUnits);
  return {
    ...venue,
    effectFacts: EffectFactsSchema.parse({
      ...venue.effectFacts,
      instrumentIds: ['BTC-USD'],
      bindingId: connectionBinding,
      recoveryStrength: 'none',
    }),
  };
};

const readerFailure = new Error('facts reader failed');

const recordingFactsReader = (facts: LiveControlFacts | null) => {
  const plans: StoredPlan[] = [];
  const liveControls: LiveControls = {
    factsFor: (plan) => {
      plans.push(plan);
      return facts;
    },
  };
  return { plans, liveControls };
};

const withLiveControlsDatabase = <A>(run: (harness: FinancialHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
        ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    await installGlobalRoute(harness);
    return run(harness);
  });

const seedControls = (
  harness: FinancialHarness,
  document: CapabilityControlsDocument | Readonly<Record<string, unknown>>,
  workspaceId = 'default',
) =>
  harness.execute(
    'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
    [connectionBinding, workspaceId, JSON.stringify(document), 1, iso(financialStart)],
  );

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

const acceptLive = async (
  harness: FinancialHarness,
  body: ProposalAcceptanceBody,
  liveControls: LiveControls,
) => {
  const result = await attemptAcceptance(
    harness,
    agent,
    body,
    { exchange: exchangeMaterial },
    liveControls,
  );
  if (result._tag !== 'Success') throw new Error('expected proposal acceptance to complete');
  if (result.success.kind !== 'accepted') {
    throw new Error(`expected an accepted proposal ${result.success.reason}`);
  }
  return result.success;
};

const storedBlockers = async (harness: FinancialHarness) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, coverage_kind, blocker_json FROM stendar_actions_records',
    )
  ).map(
    (row): Record<string, unknown> => ({
      state: row.state,
      terminalCause: row.terminal_cause,
      coverageKind: row.coverage_kind,
      blocker: JSON.parse(String(row.blocker_json)),
    }),
  );

const blockerOfDurableDenial = async (
  harness: FinancialHarness,
  result: Awaited<ReturnType<typeof acceptLive>>,
): Promise<unknown> => {
  expect(result.action.record).toMatchObject({
    state: 'denied',
    terminalCause: 'policy_denied',
    pendingReason: null,
    coverage: { kind: 'pending_selection' },
  });
  const stored = await storedBlockers(harness);
  expect(stored).toStrictEqual([
    {
      state: 'denied',
      terminalCause: 'policy_denied',
      coverageKind: 'pending_selection',
      blocker: result.action.blocker,
    },
  ]);
  expect(await assignmentRows(harness)).toStrictEqual([]);
  expect(await reservationRows(harness)).toStrictEqual([]);
  expect(await bindingRows(harness)).toHaveLength(1);
  const audits = await acceptanceAudits(harness);
  expect(audits).toHaveLength(1);
  expect(auditEvidence(audits[0])).toMatchObject({
    actionId: result.action.record.id,
    state: 'denied',
    coverageKind: 'pending_selection',
    pendingReason: null,
    assignmentVersion: null,
  });
  return stored[0]?.blocker;
};

const capabilityControlRef = (field: CapabilityControlField) => ({
  kind: 'capability_control',
  bindingId: connectionBinding,
  field,
});

const capabilityControlDenial = (field: CapabilityControlField) => {
  const control = capabilityControlRef(field);
  return {
    code: 'CAPABILITY_CONTROL_DENIED',
    message: `${field} does not permit this order`,
    details: { control, controls: [control] },
  };
};

const failingFieldDocuments: ReadonlyArray<
  readonly [CapabilityControlField, CapabilityControlsDocument]
> = [
  ['liveExecutionEnabled', { ...permittingControls, liveExecutionEnabled: false }],
  ['allowLiveTrading', { ...permittingControls, allowLiveTrading: false }],
  ['liveOrderTypes', { ...permittingControls, liveOrderTypes: ['limit'] }],
  [
    'instruments',
    { ...permittingControls, instruments: { kind: 'list', instrumentIds: ['ETH-USD'] } },
  ],
  [
    'limits.perOrderNotional',
    {
      ...permittingControls,
      limits: {
        ...permittingControls.limits,
        perOrderNotional: { kind: 'value', notional: DecimalSchema.parse('100.49') },
      },
    },
  ],
  [
    'limits.rollingNotional',
    {
      ...permittingControls,
      limits: { ...permittingControls.limits, rollingNotional: { kind: 'unset' } },
    },
  ],
  [
    'limits.rollingOrderCount',
    {
      ...permittingControls,
      limits: { ...permittingControls.limits, rollingOrderCount: { kind: 'unset' } },
    },
  ],
  ['weakRecovery', { ...permittingControls, weakRecovery: 'refused' }],
];

describe('proposal acceptance live controls', () => {
  it('routes a proposal whose facts satisfy every capability control and valuation basis to human approval as in M3, after reading facts for the stored plan', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const plan = await storeDraft(harness, agent, connectionDraft());
      const reader = recordingFactsReader(satisfiedFacts);

      const result = await acceptLive(harness, proposalBody(plan), reader.liveControls);

      expect(reader.plans).toStrictEqual([plan]);
      expect(result.action).toMatchObject({
        record: {
          state: 'awaiting_approval',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'human_approval' },
        },
        acceptedPolicyRevision: 1,
        blocker: null,
      });
      expect(await assignmentRows(harness)).toHaveLength(1);
      expect(auditEvidence((await acceptanceAudits(harness))[0])).toMatchObject({
        state: 'awaiting_approval',
        coverageKind: 'human_approval',
        assignmentVersion: 1,
      });
    });
  });

  it('schedules a policy-allowed proposal with policy_allow coverage when every live control passes', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));
      await seedControls(harness, permittingControls);
      const plan = await storeDraft(harness, agent, connectionDraft());

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      expect(result.action).toMatchObject({
        record: { state: 'scheduled', coverage: { kind: 'policy_allow' } },
        blocker: null,
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
    });
  });

  it.each(failingFieldDocuments)(
    'durably denies with policy_denied and a CAPABILITY_CONTROL_DENIED blocker naming only %s when that capability control alone fails',
    async (field, document) => {
      await withLiveControlsDatabase(async (harness) => {
        await seedControls(harness, document);
        const plan = await storeDraft(harness, agent, connectionDraft());

        const result = await acceptLive(
          harness,
          proposalBody(plan),
          recordingFactsReader(satisfiedFacts).liveControls,
        );

        expect(await blockerOfDurableDenial(harness, result)).toStrictEqual(
          capabilityControlDenial(field),
        );
      });
    },
  );

  it('durably denies with a VALUATION_UNAVAILABLE blocker naming USDC when parity is disabled after a plan bound the parity fee basis', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const plan = await storeDraft(harness, agent, connectionDraft());
      await disableParity(harness);

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      const control = { kind: 'valuation_rule', asset: 'USDC' };
      expect(await blockerOfDurableDenial(harness, result)).toStrictEqual({
        code: 'VALUATION_UNAVAILABLE',
        message: 'the valuation rule for USDC is not enabled',
        details: { control, controls: [control] },
      });
    });
  });

  it('names every failing capability control in field order and then the withdrawn valuation rule, with the first as the control, when the binding has only defaults and parity is disabled', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const plan = await storeDraft(harness, agent, connectionDraft());
      await disableParity(harness);

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      const controls = [
        ...capabilityControlFieldsInOrder.map(capabilityControlRef),
        { kind: 'valuation_rule', asset: 'USDC' },
      ];
      expect(await blockerOfDurableDenial(harness, result)).toStrictEqual({
        code: 'CAPABILITY_CONTROL_DENIED',
        message: 'liveExecutionEnabled does not permit this order',
        details: { control: controls[0], controls },
      });
    });
  });

  it('names USDC once when the quote and fee assets are both USDC on parity and parity is disabled', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, {
        ...permittingControls,
        instruments: { kind: 'list', instrumentIds: ['BTC-USDC'] },
      });
      const plan = await storeDraft(harness, agent, connectionDraft());
      await disableParity(harness);

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader({
          ...satisfiedFacts,
          instrumentId: 'BTC-USDC',
          quoteAsset: 'USDC',
          valuation: { quote: parityBasis, fee: parityBasis },
        }).liveControls,
      );

      expect(result.action.blocker).toStrictEqual({
        code: 'VALUATION_UNAVAILABLE',
        message: 'the valuation rule for USDC is not enabled',
        details: {
          control: { kind: 'valuation_rule', asset: 'USDC' },
          controls: [{ kind: 'valuation_rule', asset: 'USDC' }],
        },
      });
    });
  });

  it('denies naming the quote asset when the valuation contract no longer returns the basis the plan bound for it, with parity still enabled', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const plan = await storeDraft(harness, agent, connectionDraft());

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader({ ...satisfiedFacts, quoteAsset: 'EUR' }).liveControls,
      );

      const control = { kind: 'valuation_rule', asset: 'EUR' };
      expect(await blockerOfDurableDenial(harness, result)).toStrictEqual({
        code: 'VALUATION_UNAVAILABLE',
        message: 'the valuation rule for EUR is not enabled',
        details: { control, controls: [control] },
      });
    });
  });

  it('keeps the M3 policy blocker when a deny rule matches a proposal that also fails every live control', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await acceptPolicyDocument(harness, venueAccountRule('deny-venue-account', 'deny'));
      const plan = await storeDraft(harness, agent, connectionDraft());
      await disableParity(harness);

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      expect(result.action).toMatchObject({
        record: { state: 'denied', terminalCause: 'policy_denied' },
        blocker: {
          code: 'POLICY_DENIED',
          message: 'policy revision 2 denied this proposal',
          details: { revision: 2, ruleName: 'deny-venue-account', control: 'policy_rule' },
        },
      });
    });
  });

  it('keeps the M3 emergency stop denial when an active stop covers a proposal that also fails every live control', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const stop = await stopAgentSelf(harness);
      const plan = await storeDraft(harness, agent, connectionDraft());

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      expect(result.action).toMatchObject({
        record: { state: 'denied', terminalCause: 'emergency_stop' },
        blocker: { code: 'EMERGENCY_STOP', details: { restrictionId: stop.id } },
      });
    });
  });

  it("evaluates the defaults for the owning workspace's plan, not the permitting row another workspace claimed first for the binding, and denies naming every capability control", async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls, 'other-workspace');
      const plan = await storeDraft(harness, agent, connectionDraft());

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader(satisfiedFacts).liveControls,
      );

      const controls = capabilityControlFieldsInOrder.map(capabilityControlRef);
      expect(await blockerOfDurableDenial(harness, result)).toStrictEqual({
        code: 'CAPABILITY_CONTROL_DENIED',
        message: 'liveExecutionEnabled does not permit this order',
        details: { control: controls[0], controls },
      });
    });
  });

  it.each([
    ['another workspace owns the binding', 'owner-workspace'],
    ['no workspace is known to own the binding', null],
  ])(
    "never permits a live order when %s, denying every capability control and nothing else, without evaluating any document, even though the plan's workspace holds a permitting row for the binding",
    async (_case, bindingWorkspaceId) => {
      await withLiveControlsDatabase(async (harness) => {
        await seedControls(harness, permittingControls);
        const plan = await storeDraft(harness, agent, connectionDraft());
        await disableParity(harness);

        const result = await acceptLive(
          harness,
          proposalBody(plan),
          recordingFactsReader({
            ...satisfiedFacts,
            bindingWorkspaceId,
            requiredRecoveryStrength: 'conclusive_lookup',
          }).liveControls,
        );

        const controls = capabilityControlFieldsInOrder.map(capabilityControlRef);
        expect(await blockerOfDurableDenial(harness, result)).toStrictEqual({
          code: 'CAPABILITY_CONTROL_DENIED',
          message: 'liveExecutionEnabled does not permit this order',
          details: { control: controls[0], controls },
        });
      });
    },
  );

  it("evaluates the binding's capability controls in the owning workspace, so a plan from the second workspace that owns the binding uses that workspace's document and never the default workspace's", async () => {
    await withLiveControlsDatabase(async (harness) => {
      const secondWorkspace = 'workspace-2';
      const secondAgent = NonHumanCredentialPrincipalContextSchema.parse({
        ...agent,
        workspaceId: secondWorkspace,
      });
      const secondDraft = (): PlanDraft => {
        const base = connectionDraft();
        return {
          ...base,
          effectFacts: EffectFactsSchema.parse({
            ...base.effectFacts,
            workspaceId: secondWorkspace,
          }),
        };
      };
      await seedControls(harness, permittingControls);
      const deniedPlan = await storeDraft(harness, secondAgent, secondDraft());

      const denied = await attemptAcceptance(
        harness,
        secondAgent,
        proposalBody(deniedPlan),
        { exchange: exchangeMaterial },
        recordingFactsReader({ ...satisfiedFacts, bindingWorkspaceId: secondWorkspace })
          .liveControls,
      );
      await harness.execute(
        'UPDATE stendar_authority_capability_controls SET workspace_id = ? WHERE binding_id = ?',
        [secondWorkspace, connectionBinding],
      );
      const permittedPlan = await storeDraft(harness, secondAgent, secondDraft());
      const permitted = await attemptAcceptance(
        harness,
        secondAgent,
        proposalBody(permittedPlan, { idempotencyKey: 'proposal-key-2' }),
        { exchange: exchangeMaterial },
        recordingFactsReader({ ...satisfiedFacts, bindingWorkspaceId: secondWorkspace })
          .liveControls,
      );

      if (denied._tag !== 'Success' || denied.success.kind !== 'accepted') {
        throw new Error('expected the first proposal to be accepted as an action');
      }
      if (permitted._tag !== 'Success' || permitted.success.kind !== 'accepted') {
        throw new Error('expected the second proposal to be accepted as an action');
      }
      expect(denied.success.action.record).toMatchObject({
        state: 'denied',
        terminalCause: 'policy_denied',
      });
      expect(denied.success.action.blocker).toMatchObject({
        code: 'CAPABILITY_CONTROL_DENIED',
        details: { controls: capabilityControlFieldsInOrder.map(capabilityControlRef) },
      });
      expect(permitted.success.action).toMatchObject({
        record: { state: 'awaiting_approval' },
        blocker: null,
      });
    });
  });

  it('leaves a plan to M3 when the facts reader returns null for it, even though its binding has only the denying defaults', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const plan = await storeDraft(harness, agent, connectionDraft());
      const reader = recordingFactsReader(null);

      const result = await acceptLive(harness, proposalBody(plan), reader.liveControls);

      expect(reader.plans).toStrictEqual([plan]);
      expect(result.action).toMatchObject({
        record: { state: 'awaiting_approval', coverage: { kind: 'human_approval' } },
        blocker: null,
      });
    });
  });

  it('accepts a conclusive_lookup plan on a binding whose document refuses weak recovery', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, { ...permittingControls, weakRecovery: 'refused' });
      const plan = await storeDraft(harness, agent, connectionDraft());

      const result = await acceptLive(
        harness,
        proposalBody(plan),
        recordingFactsReader({ ...satisfiedFacts, requiredRecoveryStrength: 'conclusive_lookup' })
          .liveControls,
      );

      expect(result.action).toMatchObject({
        record: { state: 'awaiting_approval' },
        blocker: null,
      });
    });
  });

  it.each([
    [
      'the facts reader throws',
      async () => ({
        factsFor: () => {
          throw readerFailure;
        },
      }),
      (cause: unknown) => expect(cause).toBe(readerFailure),
    ],
    [
      'the facts name a binding that carries no capability controls',
      async () =>
        recordingFactsReader({ ...satisfiedFacts, bindingId: 'verification-venue' }).liveControls,
      (cause: unknown) => expect(cause).toBeInstanceOf(TypeError),
    ],
    [
      "the binding's stored capability-control document is corrupt",
      async (harness: FinancialHarness) => {
        await seedControls(harness, { liveExecutionEnabled: true });
        return recordingFactsReader(satisfiedFacts).liveControls;
      },
      (cause: unknown) => expect(cause).toBeInstanceOf(CapabilityControlsStoredFactError),
    ],
    [
      'the stored valuation setting is corrupt',
      async (harness: FinancialHarness) => {
        await seedControls(harness, permittingControls);
        await harness.execute(
          "INSERT INTO stendar_authority_valuation_settings (asset, connector_id, enabled, version, set_by_human_id, recorded_at) VALUES ('USDC', 'coinbase-advanced-trade', 1, 9007199254740993, 'human-1', ?)",
          [iso(financialStart)],
        );
        return recordingFactsReader(satisfiedFacts).liveControls;
      },
      (cause: unknown) => expect(cause).toBeInstanceOf(ValuationSettingsStoredFactError),
    ],
    [
      'a storage fault hits the audit append of a live control denial',
      async (harness: FinancialHarness) => {
        await harness.execute(
          "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
        );
        return recordingFactsReader(satisfiedFacts).liveControls;
      },
      (cause: unknown) => {
        expect(cause).toBeInstanceOf(StorageTransactionError);
        expect(cause).toMatchObject({
          cause: { message: matching.stringContaining('injected storage fault') },
        });
      },
    ],
  ] as const)(
    'fails and leaves no action, binding, assignment, or audit record when %s',
    async (_case, arrange, expectCause) => {
      await withLiveControlsDatabase(async (harness) => {
        const plan = await storeDraft(harness, agent, connectionDraft());
        const liveControls = await arrange(harness);

        const result = await attemptAcceptance(
          harness,
          agent,
          proposalBody(plan),
          { exchange: exchangeMaterial },
          liveControls,
        );

        if (result._tag !== 'Failure') throw new Error('expected proposal acceptance to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expectCause(result.failure.cause);
        await expectNothingAccepted(harness);
      });
    },
  );
});
