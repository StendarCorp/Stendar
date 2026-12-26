import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { transitionAction, type ActionRow } from '@stendar/control/actions/assembly';
import type { PlanDraft } from '@stendar/control/actions';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import { invalidateProposalAssignments } from '@stendar/control/authority/proposals/assembly';
import { EffectFactsSchema } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import { makeProposalRoutingRetry } from '@stendar/control/coordination/proposal-decision';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  seedAgentInWorkspace,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { resume, selfScope } from './support/emergency-stop-fixtures.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const runtimeInstanceId = 'runtime-routing-retry';
const operationContractDigest = 'e'.repeat(64);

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

const humanIn = (workspaceId: string) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-1',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId,
    sessionId: 'session-1',
    authenticatedAt: '2026-10-08T11:00:00.000Z',
    authorityEpoch: 1,
    workspaceId,
    scopes: [],
  });

const human = humanIn('default');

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

const draft: PlanDraft = {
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
    bindingId: 'verification-venue',
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '100.5',
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: iso(financialStart + 900_000),
};

const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'routing-retry-route',
    }),
  );

const deactivateHuman = (harness: FinancialHarness) =>
  harness.execute(
    "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
  );

const proposal = async (harness: FinancialHarness): Promise<ActionRow> => {
  const stored = await Effect.runPromise(
    makePlanStorage({ resource: harness.resource, access: harness.access, clock: harness.clock })(
      agent,
      () => ({ kind: 'plan', draft }),
    ),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const result = await Effect.runPromise(
    makeProposalAcceptance({
      resource: harness.resource,
      access: harness.access,
      clock: harness.clock,
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId,
    }).acceptProposal({
      principal: agent,
      body: {
        planId: stored.plan.id,
        planDigest: stored.plan.digest,
        idempotencyKey: 'routing-retry-key',
        callerRequestId: 'caller-routing-retry',
        explanation: null,
        operationContractDigest,
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal awaiting approval');
  }
  return result.action;
};

const pendingProposal = async (harness: FinancialHarness): Promise<ActionRow> => {
  const action = await proposal(harness);
  if (action.record.pendingReason !== 'approval_destination_unavailable') {
    throw new Error('expected a proposal pending with approval_destination_unavailable');
  }
  return action;
};

const retryProgram = (harness: FinancialHarness) =>
  makeProposalRoutingRetry({
    resource: harness.resource,
    access: harness.access,
    clock: harness.clock,
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId,
  });

const retryInput = (
  action: ActionRow,
  choice: { readonly principal?: unknown; readonly expectedActionVersion?: number } = {},
) => ({
  principal: choice.principal ?? human,
  actionId: action.record.id,
  expectedActionVersion: choice.expectedActionVersion ?? action.record.version,
});

const retry = (
  harness: FinancialHarness,
  action: ActionRow,
  choice: { readonly principal?: unknown; readonly expectedActionVersion?: number } = {},
) => Effect.runPromise(retryProgram(harness).retryProposalRouting(retryInput(action, choice)));

const attemptRetry = (harness: FinancialHarness, action: ActionRow) =>
  Effect.runPromise(Effect.result(retryProgram(harness).retryProposalRouting(retryInput(action))));

const actionRow = async (harness: FinancialHarness, action: ActionRow) => {
  const rows = await harness.query(
    'SELECT version, state, pending_reason, coverage_kind FROM stendar_actions_records WHERE id = ?',
    [action.record.id],
  );
  return rows[0];
};

const assignmentRows = (harness: FinancialHarness, action: ActionRow) =>
  harness.query(
    'SELECT assignment_version, action_version, plan_digest, material_digest, assigned_human_id, cause, status, runtime_instance_id FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
    [action.record.id],
  );

const retryAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.proposal-routing.retried' ORDER BY ordinal",
  );

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const expectUnchangedPending = async (harness: FinancialHarness, action: ActionRow) => {
  expect(await actionRow(harness, action)).toStrictEqual({
    version: action.record.version,
    state: 'awaiting_approval',
    pending_reason: 'approval_destination_unavailable',
    coverage_kind: 'human_approval',
  });
  expect(await assignmentRows(harness, action)).toStrictEqual([]);
  expect(await retryAudits(harness)).toStrictEqual([]);
};

afterEach(removeFinancialDatabases);

describe('proposal routing retry assignment', () => {
  it('assigns version 1 with cause retry_routing after a global route is created and clears the pending reason in action version 2 with one audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);

      const result = await retry(harness, action);

      expect(result).toMatchObject({
        kind: 'assigned',
        action: {
          record: {
            id: action.record.id,
            version: 2,
            state: 'awaiting_approval',
            pendingReason: null,
            coverage: { kind: 'human_approval' },
          },
        },
        assignment: {
          actionId: action.record.id,
          assignmentVersion: 1,
          actionVersion: 2,
          decisionEpoch: 1,
          assignedHumanId: 'human-1',
          cause: 'retry_routing',
          status: 'active',
          assignedAt: iso(financialStart),
        },
      });
      expect(await actionRow(harness, action)).toStrictEqual({
        version: 2,
        state: 'awaiting_approval',
        pending_reason: null,
        coverage_kind: 'human_approval',
      });
      expect(await assignmentRows(harness, action)).toStrictEqual([
        {
          assignment_version: 1,
          action_version: 2,
          plan_digest: action.record.planDigest,
          material_digest: exchangeMaterialDigest,
          assigned_human_id: 'human-1',
          cause: 'retry_routing',
          status: 'active',
          runtime_instance_id: runtimeInstanceId,
        },
      ]);
      const audits = await retryAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'authority.proposal-routing.retried',
        actor_id: 'human-1',
        recorded_at: iso(financialStart),
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: action.record.id,
        result: 'assigned',
        assignmentVersion: 1,
        pendingReason: null,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
    });
  });

  it('handles a stored approval_route_conflict like approval_destination_unavailable and assigns once the global route resolves', async () => {
    await withFinancialDatabase(async (harness) => {
      const pending = await pendingProposal(harness);
      const conflicted = await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: pending.record.id,
          expectedVersion: 1,
          next: {
            state: 'awaiting_approval',
            terminalCause: null,
            pendingReason: 'approval_route_conflict',
          },
          recordedAt: iso(financialStart),
        }),
      );
      await installGlobalRoute(harness);

      const result = await retry(harness, conflicted);

      expect(result).toMatchObject({
        kind: 'assigned',
        action: { record: { version: 3, pendingReason: null } },
        assignment: { assignmentVersion: 1, actionVersion: 3, cause: 'retry_routing' },
      });
    });
  });
});

describe('proposal routing retry never replaces an assignment', () => {
  it('returns assignment-exists and writes nothing when the action already has an active assignment', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const action = await proposal(harness);

      const result = await retry(harness, action);

      expect(result).toMatchObject({
        kind: 'assignment-exists',
        action: { record: { id: action.record.id, version: 1, pendingReason: null } },
      });
      expect(await actionRow(harness, action)).toMatchObject({ version: 1 });
      expect(await assignmentRows(harness, action)).toMatchObject([
        { assignment_version: 1, cause: 'proposal_accepted', status: 'active' },
      ]);
      expect(await retryAudits(harness)).toStrictEqual([]);
    });
  });

  it('returns assignment-exists and writes nothing after the only assignment was invalidated', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const action = await proposal(harness);
      await harness.write((context) =>
        invalidateProposalAssignments(context, {
          access: harness.access,
          actionId: action.record.id,
          recordedAt: iso(financialStart),
        }),
      );

      const result = await retry(harness, action);

      expect(result).toMatchObject({
        kind: 'assignment-exists',
        action: { record: { id: action.record.id, version: 1 } },
      });
      expect(await actionRow(harness, action)).toMatchObject({ version: 1 });
      expect(await assignmentRows(harness, action)).toMatchObject([
        { assignment_version: 1, cause: 'proposal_accepted', status: 'invalidated' },
      ]);
      expect(await retryAudits(harness)).toStrictEqual([]);
    });
  });
});

describe('proposal routing retry while the destination stays unavailable', () => {
  it('returns pending with approval_destination_unavailable and writes no version or audit while the routed human is still inactive', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await deactivateHuman(harness);
      const action = await pendingProposal(harness);

      const result = await retry(harness, action);

      expect(result).toMatchObject({
        kind: 'pending',
        reason: 'approval_destination_unavailable',
        action: { record: { id: action.record.id, version: 1 } },
      });
      await expectUnchangedPending(harness, action);
    });
  });

  it('moves a stored approval_route_conflict to approval_destination_unavailable in a new version with one pending audit record when no route resolves', async () => {
    await withFinancialDatabase(async (harness) => {
      const pending = await pendingProposal(harness);
      const conflicted = await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: pending.record.id,
          expectedVersion: 1,
          next: {
            state: 'awaiting_approval',
            terminalCause: null,
            pendingReason: 'approval_route_conflict',
          },
          recordedAt: iso(financialStart),
        }),
      );

      const result = await retry(harness, conflicted);

      expect(result).toMatchObject({
        kind: 'pending',
        reason: 'approval_destination_unavailable',
        action: { record: { version: 3, pendingReason: 'approval_destination_unavailable' } },
      });
      expect(await actionRow(harness, pending)).toMatchObject({
        version: 3,
        state: 'awaiting_approval',
        pending_reason: 'approval_destination_unavailable',
      });
      expect(await assignmentRows(harness, pending)).toStrictEqual([]);
      const audits = await retryAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ scope: 'default', actor_id: 'human-1' });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: pending.record.id,
        result: 'pending',
        assignmentVersion: null,
        pendingReason: 'approval_destination_unavailable',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
    });
  });
});

describe('proposal routing retry authority', () => {
  it('answers an agent with unknown and writes nothing even when a route would resolve', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);

      const result = await retry(harness, action, { principal: agent });

      expect(result).toStrictEqual({ kind: 'unknown' });
      await expectUnchangedPending(harness, action);
    });
  });

  it('answers a human from another workspace with unknown and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);

      const result = await retry(harness, action, { principal: humanIn('other-workspace') });

      expect(result).toStrictEqual({ kind: 'unknown' });
      await expectUnchangedPending(harness, action);
    });
  });
});

describe('proposal routing retry staleness', () => {
  it('returns action_stale with the current action and writes nothing for a wrong expected action version', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);

      const result = await retry(harness, action, { expectedActionVersion: 2 });

      expect(result).toMatchObject({
        kind: 'action_stale',
        action: { record: { id: action.record.id, version: 1 } },
      });
      await expectUnchangedPending(harness, action);
    });
  });

  it('returns action_stale and writes nothing once the action is no longer awaiting approval', async () => {
    await withFinancialDatabase(async (harness) => {
      const pending = await pendingProposal(harness);
      const withdrawn = await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: pending.record.id,
          expectedVersion: 1,
          next: { state: 'cancelled', terminalCause: 'requester_withdrawn', pendingReason: null },
          recordedAt: iso(financialStart),
        }),
      );
      await installGlobalRoute(harness);

      const result = await retry(harness, withdrawn);

      expect(result).toMatchObject({
        kind: 'action_stale',
        action: { record: { version: 2, state: 'cancelled' } },
      });
      expect(await actionRow(harness, pending)).toMatchObject({ version: 2 });
      expect(await assignmentRows(harness, pending)).toStrictEqual([]);
      expect(await retryAudits(harness)).toStrictEqual([]);
    });
  });

  it('assigns nobody to an action that an emergency stop holds, also while the stop cannot be read and after it is lifted', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);
      await harness.write((context) =>
        recordStopEvent(context, {
          access: harness.access,
          scope: selfScope('agent-1'),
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

      expect(await retry(harness, action)).toMatchObject({ kind: 'emergency_stop' });
      await expectUnchangedPending(harness, action);

      const standings = 'stendar_authority_emergency_standings';
      const [stored] = await harness.query(`SELECT stop_number FROM ${standings}`);
      const [trigger] = await harness.query(
        "SELECT sql FROM sqlite_schema WHERE name = 'stendar_authority_emergency_standings_follows_records'",
      );
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute('DROP TRIGGER stendar_authority_emergency_standings_follows_records');
      await harness.execute(`UPDATE ${standings} SET stop_number = 'none'`);
      expect(await retry(harness, action)).toMatchObject({ kind: 'unreadable' });
      await expectUnchangedPending(harness, action);

      await harness.execute(`UPDATE ${standings} SET stop_number = ?`, [stored?.['stop_number']]);
      await harness.execute(String(trigger?.['sql']));
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      await resume(harness, selfScope('agent-1'), 'lift');
      expect(await retry(harness, action)).toMatchObject({ kind: 'emergency_stop' });
      await expectUnchangedPending(harness, action);
    });
  });

  it('returns the clock report as clock_uncertain and writes nothing when trusted time is behind the last trusted checkpoint', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;

      const result = await retry(harness, action);

      expect(result).toStrictEqual({
        kind: 'clock_uncertain',
        clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 600_000 },
      });
      await expectUnchangedPending(harness, action);
    });
  });
});

describe('proposal routing retry atomicity', () => {
  it('leaves the action at version 1 with approval_destination_unavailable, no assignment, and no audit after a storage fault at insertProposalAssignment', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingProposal(harness);
      await installGlobalRoute(harness);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_authority_proposal_assignments BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const failed = await attemptRetry(harness, action);

      if (failed._tag !== 'Failure') throw new Error('expected the retry to fail');
      expect(failed.failure).toBeInstanceOf(StorageTransactionError);
      await expectUnchangedPending(harness, action);
    });
  });
});
