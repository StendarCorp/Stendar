import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanDraft } from '@stendar/control/actions';
import { type ActionRow, transitionAction } from '@stendar/control/actions/assembly';
import { setApprovalSetting } from '@stendar/control/authority/approval-settings/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import {
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import { invalidateProposalAssignments } from '@stendar/control/authority/proposals/assembly';
import { EffectFactsSchema } from '@stendar/control/contracts';
import type { ProposalDecisionResult } from '@stendar/control/coordination/proposal-decision';
import {
  createCredentialOwner,
  credentialId,
} from '@stendar/control/identity/credentials/assembly';
import {
  defaultSessionLifetimeMinutes,
  maximumOutstandingChallengesPerHuman,
} from '@stendar/control/identity/sessions/assembly';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  markTrustedTimeBehind,
  removeFinancialDatabases,
  type DecisionHarness,
  humanPrincipal,
  withDecisions,
  materialFor,
  proofFor,
  beginFor,
  signChallenge,
  type SignedChallenge,
  type DecisionChoice,
  decisionRequest,
  decide,
  proposeForDecision,
} from './support/coordination-financial-harness.js';
import { holdWaitingWork } from './support/emergency-stop-fixtures.js';
import { decisionsInAuditRead, shownDecision } from './support/shown-decision.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const planValidUntil = iso(financialStart + 900_000);

const order = {
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
};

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

const draft = (validUntil: string): PlanDraft => ({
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
    worstCaseNotional: '100.5',
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil,
});

const routedProposal = (
  harness: DecisionHarness,
  input: { readonly key?: string; readonly validUntil?: string } = {},
) =>
  proposeForDecision(
    harness,
    draft(input.validUntil ?? planValidUntil),
    exchangeMaterial,
    input.key ?? 'proposal-key-1',
  );

const challengeFor = async (harness: DecisionHarness, action: ActionRow) => {
  const begun = await beginFor(harness, action, harness.human);
  if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
  return signChallenge(harness, begun, await materialFor(harness, action));
};

const attemptDecision = (
  harness: DecisionHarness,
  action: ActionRow,
  signed: SignedChallenge,
  choice: DecisionChoice = {},
) =>
  Effect.runPromise(
    Effect.result(
      harness.programs.decideProposal(decisionRequest(harness, action, signed, choice)),
    ),
  );

const acceptPolicyDocument = (harness: DecisionHarness, document: unknown) =>
  harness.financial.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document,
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: harness.financial.access,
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

const setGlobalApprovalValidity = (harness: DecisionHarness, milliseconds: number) =>
  harness.financial.write((context) => {
    const result = setApprovalSetting(context, {
      access: harness.financial.access,
      humanId: enrolledHuman,
      settingKey: 'global',
      value: { kind: 'milliseconds', milliseconds },
      expectedVersion: 0,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    });
    if (result.kind !== 'set') throw new Error(`expected the setting to be set ${result.kind}`);
  });

const withdrawAsCreator = (harness: DecisionHarness, action: ActionRow) =>
  harness.financial.write((context) => {
    transitionAction(context, {
      access: harness.financial.access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: { state: 'cancelled', terminalCause: 'requester_withdrawn', pendingReason: null },
      recordedAt: iso(financialStart),
    });
    invalidateProposalAssignments(context, {
      access: harness.financial.access,
      actionId: action.record.id,
      recordedAt: iso(financialStart),
    });
  });

const actionRow = async (harness: DecisionHarness, action: ActionRow) => {
  const rows = await harness.financial.query(
    'SELECT version, state, terminal_cause, coverage_kind, approval_valid_until, approval_no_expiry, pinned_policy_revision FROM stendar_actions_records WHERE id = ?',
    [action.record.id],
  );
  return rows[0];
};

const assignmentStatuses = (harness: DecisionHarness, action: ActionRow) =>
  harness.financial.query(
    'SELECT assignment_version, status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
    [action.record.id],
  );

const decisionRows = (harness: DecisionHarness) =>
  harness.financial.query(
    'SELECT action_id, outcome, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, proof_kind, session_id, method_class, pinned_policy_revision, approval_valid_until, approval_no_expiry, recorded_at FROM stendar_authority_proposal_decisions ORDER BY action_id',
  );

const decisionAudits = (harness: DecisionHarness) =>
  harness.financial.query(
    "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.proposal-decision.decided' ORDER BY ordinal",
  );

const reservationCount = async (harness: DecisionHarness) => {
  const rows = await harness.financial.query(
    'SELECT COUNT(*) AS count FROM stendar_authority_reservations',
  );
  return Number(rows[0]?.count);
};

const stopAgentSelf = (harness: DecisionHarness) =>
  harness.financial.write((context) =>
    recordStopEvent(context, {
      access: harness.financial.access,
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

const revokeProposerCredential = (harness: DecisionHarness) =>
  harness.financial.write((context) => {
    const revoked = createCredentialOwner({
      access: harness.financial.access,
      scopes: ['actions:propose'],
    }).revokeCredential(context, {
      credentialId: credentialId(harness.agent.credentialId),
      actor: { kind: 'human', humanId: enrolledHuman },
      revokedAt: iso(financialStart + 1_000),
    });
    if (revoked.kind !== 'revoked') throw new Error(`expected revocation ${revoked.kind}`);
  });

const replaceProposerCredential = (harness: DecisionHarness) =>
  harness.financial.execute(
    'UPDATE stendar_identity_credentials SET revocation_version = revocation_version + 1 WHERE id = ?',
    [harness.agent.credentialId],
  );

const expireProposerCredential = async (harness: DecisionHarness) => {
  const expiresAt = financialStart + 60_000;
  await harness.financial.execute(
    'UPDATE stendar_identity_credentials SET expires_at = ? WHERE id = ?',
    [iso(expiresAt), harness.agent.credentialId],
  );
  harness.advance(60_000);
};

const ephemeralCounts = async (
  harness: DecisionHarness,
): Promise<{ readonly sessions: number; readonly challenges: number }> => {
  const ephemeral = await Effect.runPromise(harness.sessions.readEphemeralState());
  if (ephemeral.kind !== 'ephemeral') throw new Error(`expected ephemeral state ${ephemeral.kind}`);
  return { sessions: ephemeral.sessionCount, challenges: ephemeral.challengeCount };
};

const openChallenges = async (harness: DecisionHarness): Promise<number> =>
  (await ephemeralCounts(harness)).challenges;

type RefusedDecision = Exclude<ProposalDecisionResult['kind'], 'decided'>;

type DecisionRefusal = {
  readonly cause: string;
  readonly refuse: (harness: DecisionHarness, action: ActionRow) => Promise<unknown>;
  readonly choice: (harness: DecisionHarness) => DecisionChoice;
} & ({ readonly spends: true } | { readonly spends: false; readonly holdsIt: string });

type DecisionRefusalCauses = Readonly<
  Record<RefusedDecision, readonly [DecisionRefusal, ...DecisionRefusal[]]>
>;

const missingSession = `hse_${'ab'.repeat(16)}`;
const nothing = () => Promise.resolve(undefined);

const retireAssignment = (harness: DecisionHarness, action: ActionRow) =>
  harness.financial.write((context) => {
    invalidateProposalAssignments(context, {
      access: harness.financial.access,
      actionId: action.record.id,
      recordedAt: iso(financialStart + 1_000),
    });
  });

const decisionRefusals: DecisionRefusalCauses = {
  unknown: [
    {
      cause: 'an agent credential decides for a human',
      refuse: nothing,
      choice: (harness) => ({ principal: harness.agent }),
      spends: false,
      holdsIt: 'an agent credential never holds a human decision challenge',
    },
  ],
  forbidden: [
    {
      cause: 'the assignment was retired before the decision arrived',
      refuse: retireAssignment,
      choice: () => ({}),
      spends: true,
    },
  ],
  action_stale: [
    {
      cause: 'the creator withdrew the proposal',
      refuse: withdrawAsCreator,
      choice: () => ({}),
      spends: true,
    },
  ],
  assignment_stale: [
    {
      cause: 'the client named an assignment version the daemon does not hold',
      refuse: nothing,
      choice: () => ({ expectedAssignmentVersion: 2 }),
      spends: true,
    },
  ],
  authentication_required: [
    {
      cause: 'the client named a session the daemon does not hold',
      refuse: nothing,
      choice: () => ({ sessionId: missingSession }),
      spends: false,
      holdsIt: 'a session the daemon does not hold cannot present the challenge',
    },
    {
      cause: 'the client named another login of the same human',
      refuse: nothing,
      choice: (harness) => ({ sessionId: harness.otherSession.sessionId }),
      spends: false,
      holdsIt: 'only the login that began the challenge presents it',
    },
  ],
  clock_uncertain: [
    {
      cause: 'the trusted time checkpoint fell behind the readings',
      refuse: (harness) => markTrustedTimeBehind(harness.financial),
      choice: () => ({}),
      spends: false,
      holdsIt: 'the daemon refuses on its own clock before it reads the challenge',
    },
  ],
  emergency_stop: [
    {
      cause: 'the agent stopped itself before the decision arrived',
      refuse: stopAgentSelf,
      choice: () => ({}),
      spends: true,
    },
  ],
  policy_denied: [
    {
      cause: 'an accepted policy document denies the venue account',
      refuse: (harness) =>
        acceptPolicyDocument(harness, venueAccountRule('deny-venue-account', 'deny')),
      choice: () => ({}),
      spends: true,
    },
  ],
  challenge_expired: [
    {
      cause: 'the client sent a signature the challenge does not carry',
      refuse: nothing,
      choice: () => ({ signature: new Uint8Array(64) }),
      spends: false,
      holdsIt: 'the caller did not prove it holds the challenge',
    },
  ],
};

const refusalCauses = Object.entries(decisionRefusals).flatMap(([kind, causes]) =>
  causes.map((refusal) => ({ kind, ...refusal })),
);

const expectUndecided = async (harness: DecisionHarness, action: ActionRow) => {
  expect(await decisionRows(harness)).toStrictEqual([]);
  expect(await decisionAudits(harness)).toStrictEqual([]);
  expect(await assignmentStatuses(harness, action)).toStrictEqual([
    { assignment_version: 1, status: 'active' },
  ]);
  expect(await actionRow(harness, action)).toMatchObject({
    version: action.record.version,
    state: 'awaiting_approval',
  });
};

afterEach(removeFinancialDatabases);

describe('proposal decision begin', () => {
  it('begins a decision for the assigned human with the stored disclosure material and the expected action, plan, and assignment versions', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);

      const begun = await beginFor(harness, action, harness.human);

      if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
      expect(begun.expected).toStrictEqual({
        actionVersion: 1,
        planDigest: order.digest,
        assignmentVersion: 1,
      });
      expect(begun.expiresAt).toBe(iso(financialStart + 120_000));
      expect(begun.prompt).toMatchObject({
        revision: 'proposal-decision-prompt.v1',
        requestId: action.record.id,
        requestKind: 'exchange',
        requestVersion: 1,
        actor: { kind: 'agent', id: 'agent-1' },
        route: { selectorKey: 'global', assignedHumanId: 'human-1', assignmentVersion: 1 },
        expiresAt: planValidUntil,
        challengeExpiresAt: iso(financialStart + 120_000),
        disclosureDigest: exchangeMaterialDigest,
        revisionDigest: order.digest,
        authorityRequested: 'financial_authority',
        allowedDecisions: ['approved_once', 'changes_requested', 'rejected'],
        material: { title: 'Buy VTK', consequences: 'Debits venue-account-1' },
      });
    });
  });

  it('rejects a begin whose proof names another session as authentication_required before reading the action', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);

      const begun = await Effect.runPromise(
        harness.programs.beginProposalDecision({
          principal: harness.human,
          actionId: action.record.id,
          sessionId: `hse_${'0'.repeat(32)}`,
          proof: proofFor(harness, await materialFor(harness, action)),
        }),
      );

      expect(begun).toStrictEqual({ kind: 'authentication_required' });
    });
  });

  it('refuses a begin past the open decision challenge limit as challenge_limit', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      for (let open = 0; open < maximumOutstandingChallengesPerHuman; open += 1) {
        expect(await beginFor(harness, action, harness.human)).toMatchObject({ kind: 'begun' });
      }

      const refused = await beginFor(harness, action, harness.human);

      expect(refused).toStrictEqual({ kind: 'challenge_limit' });
    });
  });

  it('refuses a begin whose proof signs material the assignment does not hold as material_changed', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const otherMaterial = proposalDecisionChallengeMaterial({
        actionId: action.record.id,
        actionVersion: action.record.version + 1,
        planDigest: action.record.planDigest,
        materialDigest: exchangeMaterialDigest,
        assignmentVersion: 1,
        decisionEpoch: 1,
        humanAuthorityEpoch: 1,
      });

      const refused = await Effect.runPromise(
        harness.programs.beginProposalDecision({
          principal: harness.human,
          actionId: action.record.id,
          sessionId: harness.session.sessionId,
          proof: proofFor(harness, otherMaterial),
        }),
      );

      expect(refused).toStrictEqual({ kind: 'material_changed' });
    });
  });
});

describe('proposal decision outcomes', () => {
  it('approves once into a scheduled human_approval action valid for the default 900,000 milliseconds after the decision, consuming the assignment with one decision row, one audit record, and no reservation', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      harness.advance(30_000);
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed);

      if (result.kind !== 'decided') throw new Error(`expected a decision ${result.kind}`);
      expect(result.outcome).toBe('approved_once');
      expect(result.action).toMatchObject({
        record: { version: 2, state: 'scheduled', coverage: { kind: 'human_approval' } },
        approvalValidity: { kind: 'expires', validUntil: iso(financialStart + 930_000) },
        pinnedPolicyRevision: null,
      });
      expect(await actionRow(harness, action)).toStrictEqual({
        version: 2,
        state: 'scheduled',
        terminal_cause: null,
        coverage_kind: 'human_approval',
        approval_valid_until: iso(financialStart + 930_000),
        approval_no_expiry: 0,
        pinned_policy_revision: null,
      });
      expect(await assignmentStatuses(harness, action)).toStrictEqual([
        { assignment_version: 1, status: 'consumed' },
      ]);
      expect(await decisionRows(harness)).toStrictEqual([
        {
          action_id: action.record.id,
          outcome: 'approved_once',
          action_version: 1,
          plan_digest: order.digest,
          material_digest: exchangeMaterialDigest,
          assignment_version: 1,
          decision_epoch: 1,
          human_id: 'human-1',
          proof_kind: 'session',
          session_id: harness.session.sessionId,
          method_class: 'secret-knowledge',
          pinned_policy_revision: null,
          approval_valid_until: iso(financialStart + 930_000),
          approval_no_expiry: 0,
          recorded_at: iso(financialStart + 30_000),
        },
      ]);
      const audits = await decisionAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        actor_id: 'human-1',
        recorded_at: iso(financialStart + 30_000),
      });
      expect(JSON.parse(String(audits[0]?.evidence_json))).toStrictEqual({
        actionId: action.record.id,
        outcome: 'approved_once',
        actionVersion: 1,
        assignmentVersion: 1,
        planDigest: order.digest,
        materialDigest: exchangeMaterialDigest,
        approvalValidUntil: iso(financialStart + 930_000),
        approvalNoExpiry: false,
        pinnedPolicyRevision: null,
        methodClass: 'secret-knowledge',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
      expect(await reservationCount(harness)).toBe(0);
    });
  });

  it('records the secret-knowledge method class of a CLI passphrase session in the decision record and its audit evidence, and shows the owner that method but the proposing credential nothing of it', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed, { outcome: 'rejected' });

      expect(result.kind).toBe('decided');
      expect(
        await harness.financial.query(
          'SELECT proof_kind, session_id, method_class FROM stendar_authority_proposal_decisions WHERE action_id = ?',
          [action.record.id],
        ),
      ).toStrictEqual([
        {
          proof_kind: 'session',
          session_id: harness.session.sessionId,
          method_class: 'secret-knowledge',
        },
      ]);
      const audits = await decisionAudits(harness);
      expect(audits).toHaveLength(1);
      expect(JSON.parse(String(audits[0]?.evidence_json))).toMatchObject({
        actionId: action.record.id,
        outcome: 'rejected',
        methodClass: 'secret-knowledge',
      });
      expect(await shownDecision(harness.financial, action.record.id)).toMatchObject({
        auditRead: [{ actorId: 'human-1', decisionMethod: 'secret-knowledge' }],
        auditExport: [{ actorId: 'human-1', methodClass: 'secret-knowledge' }],
        actionsShow: { action: { state: 'denied' }, decisionMethod: 'secret-knowledge' },
      });
      expect(await decisionsInAuditRead(harness.financial, harness.agent)).toEqual([]);
    });
  });

  it('stores an explicit per-approval no_expiry as approval_no_expiry 1 with no deadline', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed, {
        approvalValidity: { kind: 'no_expiry' },
      });

      expect(result.kind).toBe('decided');
      expect(await actionRow(harness, action)).toMatchObject({
        approval_valid_until: null,
        approval_no_expiry: 1,
      });
      expect(await decisionRows(harness)).toMatchObject([
        { approval_valid_until: null, approval_no_expiry: 1 },
      ]);
    });
  });

  it('lets a per-approval 60,000 millisecond validity override a global 120,000 millisecond setting', async () => {
    await withDecisions(async (harness) => {
      await setGlobalApprovalValidity(harness, 120_000);
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed, {
        approvalValidity: { kind: 'milliseconds', milliseconds: 60_000 },
      });

      expect(result.kind).toBe('decided');
      expect(await actionRow(harness, action)).toMatchObject({
        approval_valid_until: iso(financialStart + 60_000),
        approval_no_expiry: 0,
      });
      expect(await decisionRows(harness)).toMatchObject([
        { approval_valid_until: iso(financialStart + 60_000), approval_no_expiry: 0 },
      ]);
    });
  });

  it('pins the active policy revision 2 on an approval that asks to pin it', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      await acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed, { pinPolicyRevision: true });

      expect(result.kind).toBe('decided');
      expect(await actionRow(harness, action)).toMatchObject({ pinned_policy_revision: 2 });
      expect(await decisionRows(harness)).toMatchObject([{ pinned_policy_revision: 2 }]);
    });
  });

  it('leaves the policy unpinned on an approval that does not ask to pin it', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      await acceptPolicyDocument(harness, venueAccountRule('allow-venue-account', 'allow'));
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed, { pinPolicyRevision: false });

      expect(result.kind).toBe('decided');
      expect(await actionRow(harness, action)).toMatchObject({ pinned_policy_revision: null });
      expect(await decisionRows(harness)).toMatchObject([{ pinned_policy_revision: null }]);
    });
  });

  it.each([{ outcome: 'changes_requested' }, { outcome: 'rejected' }] as const)(
    'ends a $outcome decision denied with cause $outcome and a consumed assignment without an approval deadline',
    async ({ outcome }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);

        const result = await decide(harness, action, signed, {
          outcome,
          pinPolicyRevision: true,
          approvalValidity: { kind: 'no_expiry' },
        });

        expect(result).toMatchObject({
          kind: 'decided',
          outcome,
          action: { record: { version: 2, state: 'denied', terminalCause: outcome } },
        });
        expect(await actionRow(harness, action)).toStrictEqual({
          version: 2,
          state: 'denied',
          terminal_cause: outcome,
          coverage_kind: 'human_approval',
          approval_valid_until: null,
          approval_no_expiry: 0,
          pinned_policy_revision: null,
        });
        expect(await assignmentStatuses(harness, action)).toStrictEqual([
          { assignment_version: 1, status: 'consumed' },
        ]);
        expect(await decisionRows(harness)).toMatchObject([
          {
            outcome,
            pinned_policy_revision: null,
            approval_valid_until: null,
            approval_no_expiry: 0,
          },
        ]);
        expect(await decisionAudits(harness)).toHaveLength(1);
      });
    },
  );
});

describe('proposal decision authority', () => {
  it('answers an agent begin and decide with unknown, identical to an unknown action ID', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      const missingActionId = `act_${'f'.repeat(32)}`;

      const agentBegin = await beginFor(harness, action, harness.agent);
      const agentDecision = await decide(harness, action, signed, { principal: harness.agent });
      const missingBegin = await Effect.runPromise(
        harness.programs.beginProposalDecision({
          principal: harness.human,
          actionId: missingActionId,
          sessionId: harness.session.sessionId,
          proof: proofFor(harness, await materialFor(harness, action)),
        }),
      );
      const missingDecision = await Effect.runPromise(
        harness.programs.decideProposal({
          ...decisionRequest(harness, action, signed),
          actionId: missingActionId,
        }),
      );

      expect(agentBegin).toStrictEqual({ kind: 'unknown' });
      expect(agentDecision).toStrictEqual({ kind: 'unknown' });
      expect(missingBegin).toStrictEqual(agentBegin);
      expect(missingDecision).toStrictEqual(agentDecision);
      await expectUndecided(harness, action);
    });
  });

  it('answers a human without the active assignment with forbidden on begin and decide', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      const otherHuman = humanPrincipal('human-2', 'session-human-2');

      const begun = await beginFor(harness, action, otherHuman);
      const decided = await decide(harness, action, signed, { principal: otherHuman });

      expect(begun).toStrictEqual({ kind: 'forbidden' });
      expect(decided).toStrictEqual({ kind: 'forbidden' });
      await expectUndecided(harness, action);
    });
  });
});

describe('proposal decision staleness', () => {
  it.each([
    { name: 'action version', choice: { expectedActionVersion: 2 }, kind: 'action_stale' },
    { name: 'plan digest', choice: { expectedPlanDigest: 'f'.repeat(64) }, kind: 'action_stale' },
    {
      name: 'assignment version',
      choice: { expectedAssignmentVersion: 2 },
      kind: 'assignment_stale',
    },
  ] as const)(
    'returns $kind for a stale expected $name and writes nothing',
    async ({ choice, kind }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);

        const result = await decide(harness, action, signed, choice);

        expect(result.kind).toBe(kind);
        await expectUndecided(harness, action);
      });
    },
  );

  it('returns action_stale with the withdrawn action when the creator withdrew before the decision and writes no decision', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await withdrawAsCreator(harness, action);

      const result = await decide(harness, action, signed);

      expect(result).toMatchObject({
        kind: 'action_stale',
        action: {
          record: { version: 2, state: 'cancelled', terminalCause: 'requester_withdrawn' },
        },
      });
      expect(await decisionRows(harness)).toStrictEqual([]);
      expect(await decisionAudits(harness)).toStrictEqual([]);
      expect(await assignmentStatuses(harness, action)).toStrictEqual([
        { assignment_version: 1, status: 'invalidated' },
      ]);
    });
  });

  it('returns action_stale once the clock reaches the plan validUntil and writes nothing', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness, {
        validUntil: iso(financialStart + 60_000),
      });
      const signed = await challengeFor(harness, action);
      harness.advance(60_000);

      const result = await decide(harness, action, signed);

      expect(result).toMatchObject({ kind: 'action_stale', action: { record: { version: 1 } } });
      await expectUndecided(harness, action);
    });
  });

  it('returns policy_denied naming the rule after a stricter policy denies the account, leaving the action unchanged and taking a fresh challenge for the rejection', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await acceptPolicyDocument(harness, venueAccountRule('deny-venue-account', 'deny'));

      const denied = await decide(harness, action, signed);

      expect(denied).toStrictEqual({
        kind: 'policy_denied',
        revision: 2,
        ruleName: 'deny-venue-account',
        control: 'policy_rule',
      });
      await expectUndecided(harness, action);
      expect(await decide(harness, action, signed, { outcome: 'rejected' })).toStrictEqual({
        kind: 'challenge_expired',
      });
      const rejected = await decide(harness, action, await challengeFor(harness, action), {
        outcome: 'rejected',
      });
      expect(rejected).toMatchObject({ kind: 'decided', outcome: 'rejected' });
    });
  });

  it('returns challenge_expired for a consumed challenge reused on another proposal and writes nothing for it', async () => {
    await withDecisions(async (harness) => {
      const first = await routedProposal(harness, { key: 'proposal-key-1' });
      const second = await routedProposal(harness, { key: 'proposal-key-2' });
      const signed = await challengeFor(harness, first.action);
      expect(await decide(harness, first.action, signed)).toMatchObject({ kind: 'decided' });
      const replayed = signChallenge(harness, signed, await materialFor(harness, second.action));

      const result = await decide(harness, second.action, replayed);

      expect(result).toStrictEqual({ kind: 'challenge_expired' });
      expect(await decisionRows(harness)).toMatchObject([{ action_id: first.action.record.id }]);
      expect(await assignmentStatuses(harness, second.action)).toStrictEqual([
        { assignment_version: 1, status: 'active' },
      ]);
      expect(await actionRow(harness, second.action)).toMatchObject({
        version: 1,
        state: 'awaiting_approval',
      });
    });
  });
});

describe('proposal decision emergency stop', () => {
  it('begins no decision on a proposal that a stop holds, also after the resume, and opens no challenge', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      await holdWaitingWork(harness.financial);

      expect(await beginFor(harness, action, harness.human)).toStrictEqual({
        kind: 'emergency_stop',
      });
      expect(await openChallenges(harness)).toBe(0);
    });
  });

  it('refuses approved_once while the proposer self-stop is active, keeps version 1 awaiting approval, and writes no decision or decision audit', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      const stop = await stopAgentSelf(harness);

      const result = await decide(harness, action, signed);

      expect(result).toStrictEqual({
        kind: 'emergency_stop',
        restrictionId: stop.id,
        scopeKey: 'self:agent:agent-1',
      });
      await expectUndecided(harness, action);
    });
  });

  it('still records a rejection that began before the proposer stopped itself', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await stopAgentSelf(harness);

      const result = await decide(harness, action, signed, { outcome: 'rejected' });

      expect(result).toMatchObject({
        kind: 'decided',
        outcome: 'rejected',
        action: { record: { version: 2, state: 'denied', terminalCause: 'rejected' } },
      });
    });
  });
});

describe('proposal decision refusal proof', () => {
  it('returns assignment_stale and writes nothing when the assigned human authority is inactive', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await harness.financial.execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = ?",
        [enrolledHuman],
      );

      const result = await decide(harness, action, signed);

      expect(result).toStrictEqual({ kind: 'assignment_stale' });
      await expectUndecided(harness, action);
    });
  });

  it('returns assignment_stale and writes nothing when the assignment is bound to a different authority epoch than the human', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      await harness.financial.execute(
        'UPDATE stendar_authority_proposal_assignments SET human_authority_epoch = human_authority_epoch + 1 WHERE action_id = ?',
        [action.record.id],
      );
      const signed = await challengeFor(harness, action);

      const result = await decide(harness, action, signed);

      expect(result).toStrictEqual({ kind: 'assignment_stale' });
      await expectUndecided(harness, action);
    });
  });

  it.each([
    { name: 'revoked', prepare: revokeProposerCredential },
    { name: 'replaced', prepare: replaceProposerCredential },
    { name: 'expired', prepare: expireProposerCredential },
  ])(
    'returns action_stale and writes nothing when the proposer credential is $name',
    async ({ prepare }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);
        await prepare(harness);

        const result = await decide(harness, action, signed);

        expect(result).toMatchObject({
          kind: 'action_stale',
          action: { record: { version: 1, state: 'awaiting_approval' } },
        });
        await expectUndecided(harness, action);
      });
    },
  );

  it('returns clock_uncertain and writes nothing when trusted time is behind the last trusted checkpoint', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await markTrustedTimeBehind(harness.financial);

      const result = await decide(harness, action, signed);

      expect(result).toStrictEqual({ kind: 'clock_uncertain' });
      await expectUndecided(harness, action);
    });
  });

  it('returns authentication_required and writes nothing once the session reaches its lifetime', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      harness.advance(defaultSessionLifetimeMinutes * 60_000);

      const result = await decide(harness, action, signed);

      expect(result).toStrictEqual({ kind: 'authentication_required' });
      await expectUndecided(harness, action);
    });
  });
});

describe('proposal decision atomicity', () => {
  it.each([
    {
      participant: 'consumeProposalAssignment',
      trigger:
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_authority_proposal_assignments BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    },
    {
      participant: 'transitionAction',
      trigger:
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    },
    {
      participant: 'the audit append',
      trigger:
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    },
  ])(
    'leaves no decision, an active assignment, the prior action version, and an unconsumed challenge after a storage fault at $participant',
    async ({ trigger }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);
        await harness.financial.execute(trigger);

        const failed = await attemptDecision(harness, action, signed);

        if (failed._tag !== 'Failure') throw new Error('expected the decision to fail');
        expect(failed.failure).toBeInstanceOf(StorageTransactionError);
        await expectUndecided(harness, action);
        await harness.financial.execute('DROP TRIGGER inject_storage_fault');
        expect(await decide(harness, action, signed)).toMatchObject({ kind: 'decided' });
      });
    },
  );
});

describe('proposal decision challenge accounting', () => {
  it.each(refusalCauses.filter((refusal) => refusal.spends))(
    'spends the decision challenge and leaves none open when $kind refuses a decision because $cause',
    async ({ kind, refuse, choice }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);
        await refuse(harness, action);

        const result = await decide(harness, action, signed, choice(harness));

        expect(result.kind).toBe(kind);
        expect(await openChallenges(harness)).toBe(0);
        expect(await decisionRows(harness)).toStrictEqual([]);
      });
    },
  );

  it.each(refusalCauses.filter((refusal) => !refusal.spends))(
    'leaves the decision challenge open when $kind refuses a decision because $cause, because $holdsIt',
    async ({ kind, refuse, choice }) => {
      await withDecisions(async (harness) => {
        const { action } = await routedProposal(harness);
        const signed = await challengeFor(harness, action);
        await refuse(harness, action);

        const result = await decide(harness, action, signed, choice(harness));

        expect(result.kind).toBe(kind);
        expect(await ephemeralCounts(harness)).toStrictEqual({ sessions: 2, challenges: 1 });
        expect(await decisionRows(harness)).toStrictEqual([]);
      });
    },
  );

  it('begins an eleventh decision challenge after ten decisions that policy refused, because a refusal holds no challenge open', async () => {
    await withDecisions(async (harness) => {
      const { action } = await routedProposal(harness);
      await acceptPolicyDocument(harness, venueAccountRule('deny-venue-account', 'deny'));
      for (let refused = 0; refused < 10; refused += 1) {
        const signed = await challengeFor(harness, action);
        expect(await decide(harness, action, signed)).toMatchObject({ kind: 'policy_denied' });
      }

      const begun = await beginFor(harness, action, harness.human);

      expect(begun).toMatchObject({ kind: 'begun' });
    });
  });
});
