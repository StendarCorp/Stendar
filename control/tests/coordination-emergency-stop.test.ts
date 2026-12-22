import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim, ActionCoverage, ActionState, PlanDraft } from '@stendar/control/actions';
import {
  createActionRecord,
  readActionRow,
  transitionAction,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  applyAcceptedEmergencyAuthority,
  listActiveRestrictions,
  resumeScope,
  revokeEmergencyGrants,
} from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { canonicalJsonSha256, EffectFactsSchema } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import {
  makeEmergencyStop,
  type EmergencyStopInput,
  type EmergencyStopResult,
} from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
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
  readableOnly,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { ownerGrant } from './support/owner-decision.js';
import { matching } from '../../tests/matchers.js';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const venueA = 'venue-a';
const venueB = 'venue-b';
const runtime = 'runtime-emergency-stop';
const operationContractDigest = 'c'.repeat(64);
const planValidUntil = iso(financialStart + 900_000);
const globalScope: EmergencyScope = { kind: 'global' };

const agentPrincipal = (principalId: string): NonHumanCredentialPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `ncr_${'a'.repeat(32)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose'],
  });

const agent = agentPrincipal('agent-1');
const otherAgent = agentPrincipal('agent-2');

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: runtime,
  sessionId: 'session-human-1',
  authenticatedAt: iso(financialStart),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const selfScope = (principalId: string): EmergencyScope => ({
  kind: 'self',
  principalKind: 'agent',
  principalId,
});

const draft = (bindingId: string): PlanDraft => ({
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
    worstCaseNotional: '6',
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: planValidUntil,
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

const stopInput = (
  principal: unknown,
  scope: unknown,
  idempotencyKey: string,
): EmergencyStopInput => ({
  principal,
  scope,
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationContractDigest,
});

const stop = (harness: FinancialHarness, input: EmergencyStopInput) =>
  Effect.runPromise(makeEmergencyStop(dependencies(harness)).emergencyStop(input));

const attemptStop = (harness: FinancialHarness, input: EmergencyStopInput) =>
  Effect.runPromise(Effect.result(makeEmergencyStop(dependencies(harness)).emergencyStop(input)));

const acceptanceDependencies = (harness: FinancialHarness) => ({
  ...dependencies(harness),
  materialBuilders: { exchange: exchangeMaterial },
  runtimeInstanceId: runtime,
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

const storedPlan = async (
  harness: FinancialHarness,
  principal: NonHumanCredentialPrincipalContext,
  bindingId: string,
) => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(principal, () => ({
      kind: 'plan',
      draft: draft(bindingId),
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return stored.plan;
};

const storedAction = async (
  harness: FinancialHarness,
  input: {
    readonly principal?: NonHumanCredentialPrincipalContext;
    readonly bindingId?: string;
    readonly state: 'scheduled' | 'awaiting_approval';
    readonly coverage: ActionCoverage;
  },
): Promise<ActionRow> => {
  const principal = input.principal ?? agent;
  const plan = await storedPlan(harness, principal, input.bindingId ?? venueA);
  return harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan,
      principal,
      callerRequestId: 'caller-emergency-stop',
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: input.state,
        coverage: input.coverage,
        terminalCause: null,
        pendingReason: null,
      },
      recordedAt: iso(financialStart),
    }),
  );
};

const pendingAction = (
  harness: FinancialHarness,
  input: {
    readonly principal?: NonHumanCredentialPrincipalContext;
    readonly bindingId?: string;
  } = {},
) =>
  storedAction(harness, {
    ...input,
    state: 'awaiting_approval',
    coverage: { kind: 'human_approval' },
  });

const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'emergency-stop-route',
    }),
  );

const propose = async (
  harness: FinancialHarness,
  principal: NonHumanCredentialPrincipalContext,
  idempotencyKey: string,
) => {
  const plan = await storedPlan(harness, principal, venueA);
  const result = await Effect.runPromise(
    makeProposalAcceptance(acceptanceDependencies(harness)).acceptProposal({
      principal,
      body: {
        planId: plan.id,
        planDigest: plan.digest,
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
        explanation: null,
        operationContractDigest: 'e'.repeat(64),
      },
    }),
  );
  if (result.kind !== 'accepted') throw new Error(`expected an accepted proposal ${result.kind}`);
  return result.action;
};

const routedProposal = async (harness: FinancialHarness) => {
  await installGlobalRoute(harness);
  const action = await propose(harness, agent, 'proposal-key-1');
  if (action.record.state !== 'awaiting_approval') {
    throw new Error(`expected a routed proposal ${action.record.state}`);
  }
  return action;
};

const grantDocument = StandingAuthorizationDocumentSchema.parse({
  subject: { principalKind: 'agent', principalId: 'agent-1' },
  workspaceId: 'default',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['venue-account-1'] },
  instruments: { kind: 'list', values: ['VTK-USD'] },
  sides: { kind: 'any' },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '10' },
  rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
  rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
  expiry: { kind: 'no_expiry' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

const createStandingGrant = async (harness: FinancialHarness) => {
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
        proposal: { kind: 'create_standing_authorization', document: grantDocument },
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
  return standingAuthorizationId(String(rows[0]?.id));
};

const grantHumanResume = (harness: FinancialHarness, scope: EmergencyScope) =>
  harness.write((context) =>
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'3'.repeat(32)}`),
        requester: { kind: 'human', id: 'human-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: { kind: 'grant_emergency_authority', capability: 'resume', scope },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-emergency-resume-grant-1',
        assignment: null,
      },
    }),
  );

const resumeAnswer = (harness: FinancialHarness, scope: EmergencyScope, idempotencyKey: string) =>
  harness.write((context) =>
    resumeScope(context, {
      access: harness.access,
      principal: { principalKind: 'human', principalId: enrolledHuman },
      scope,
      idempotency: {
        workspaceId: 'default',
        operationContractDigest,
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
      },
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
      listHeld: () => ({ waitingActionIds: [], unreadableActionIds: [] }),
    }),
  );

const resume = async (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
): Promise<void> => {
  await grantHumanResume(harness, scope);
  const result = await resumeAnswer(harness, scope, idempotencyKey);
  if (result.kind !== 'resumed') throw new Error(`expected a resume ${result.kind}`);
};

const grantHumanStop = (harness: FinancialHarness, scope: EmergencyScope, digit = '2') =>
  harness.write((context) =>
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${digit.repeat(32)}`),
        requester: { kind: 'human', id: 'human-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: { kind: 'grant_emergency_authority', capability: 'stop', scope },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-emergency-grant-1',
        assignment: null,
      },
    }),
  );

const claimScheduled = async (harness: FinancialHarness, fence: Fence, action: ActionRow) => {
  const result = await Effect.runPromise(
    makeExecutionStart(acceptanceDependencies(harness)).startExecution({
      actionId: action.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (result.kind !== 'reserved') throw new Error(`expected a reserved start ${result.kind}`);
  return result.claim;
};

const scheduledAction = async (
  harness: FinancialHarness,
  grant: Awaited<ReturnType<typeof createStandingGrant>>,
) =>
  storedAction(harness, {
    state: 'scheduled',
    coverage: {
      kind: 'standing_authorization',
      standingAuthorizationId: grant,
      standingAuthorizationVersion: 1,
    },
  });

const commitAttempt = async (harness: FinancialHarness, action: ActionRow, claim: ActionClaim) => {
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(harness)).commitAttempt({
      actionId: action.record.id,
      claim,
      bindingId: venueA,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
};

const issueAgentThroughM2 = async (harness: FinancialHarness) => {
  const credential = await harness.write((context) => {
    const issued = createCredentialOwner({
      access: harness.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Trading agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-agent'),
      scopes: ['actions:propose'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
    return issued.credential;
  });
  return NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: credential.principalId,
    principalKind: 'agent',
    credentialId: credential.id,
    expiresAt: iso(financialStart + day),
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose'],
  });
};

const setClock = (harness: FinancialHarness, wallClock: number, monotonic = wallClock): void => {
  harness.readings.wallClockMilliseconds = wallClock;
  harness.readings.monotonicMilliseconds = monotonic;
};

const actionRecord = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, version FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];

const storedTerminalCause = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT terminal_cause FROM stendar_actions_records WHERE id = ?', [
      actionId,
    ])
  )[0]?.terminal_cause;

const activeReservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY rowid",
    [actionId],
  );

const claimStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_actions_claims WHERE action_id = ? ORDER BY rowid',
      [actionId],
    )
  ).map((row) => row.status);

const assignmentStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
      [actionId],
    )
  ).map((row) => row.status);

const attemptRows = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    'SELECT kind, ordinal, status FROM stendar_actions_attempts WHERE action_id = ? ORDER BY rowid',
    [actionId],
  );

const restrictionRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_authority_emergency_restrictions ORDER BY sequence, rowid');

const stopAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped' ORDER BY ordinal",
  );

const endedAudits = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended' ORDER BY ordinal",
    )
  ).map((row) => {
    const { stendarAttribution, ...evidence } = z
      .record(z.string(), z.unknown())
      .parse(auditEvidence(row));
    expect(stendarAttribution).toStrictEqual({ actorId: 'kernel', subjectCredentialIds: [] });
    return evidence;
  });

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const durableState = async (harness: FinancialHarness) => ({
  actions: await harness.query(
    'SELECT id, state, terminal_cause, version FROM stendar_actions_records ORDER BY id',
  ),
  reservations: await harness.query(
    'SELECT action_id, status FROM stendar_authority_reservations ORDER BY rowid',
  ),
  claims: await harness.query(
    'SELECT action_id, status FROM stendar_actions_claims ORDER BY rowid',
  ),
  assignments: await harness.query(
    'SELECT action_id, assignment_version, status FROM stendar_authority_proposal_assignments ORDER BY rowid',
  ),
  restrictions: await restrictionRows(harness),
  audits: await harness.query(
    'SELECT event_type, evidence_json FROM stendar_audit_records ORDER BY ordinal',
  ),
});

const sortedIds = (actions: readonly ActionRow[]): string[] =>
  actions.map((action) => action.record.id).sort();

afterEach(removeFinancialDatabases);

describe('emergency stop transition', () => {
  it('cancels an awaiting_approval and a claimed scheduled action with emergency_stop under a global stop by the human holding a global stop grant, releasing their reservation and claim, invalidating the assignment, and auditing the cancellations', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const routed = await routedProposal(harness);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const scheduled = await scheduledAction(harness, grant);
      await claimScheduled(harness, fence, scheduled);
      expect(await assignmentStatuses(harness, routed.record.id)).toStrictEqual(['active']);
      expect(await activeReservations(harness, scheduled.record.id)).toHaveLength(1);
      expect(await claimStatuses(harness, scheduled.record.id)).toStrictEqual(['active']);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      const expectedIds = sortedIds([routed, scheduled]);
      if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
      expect(result.replayed).toBe(false);
      expect(result.cancelledActionIds).toStrictEqual(expectedIds);
      expect(result.restriction).toMatchObject({
        event: 'stop',
        scope: globalScope,
        scopeKey: 'global',
        actor: { principalKind: 'human', principalId: 'human-1' },
        authority: { kind: 'emergency_grant' },
        recordedAt: iso(financialStart),
      });
      for (const action of [routed, scheduled]) {
        expect(await actionRecord(harness, action.record.id)).toMatchObject({
          state: 'cancelled',
          terminal_cause: 'emergency_stop',
        });
        expect(await storedTerminalCause(harness, action.record.id)).toBe('emergency_stop');
        expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      }
      expect(await claimStatuses(harness, scheduled.record.id)).toStrictEqual(['released']);
      expect(await assignmentStatuses(harness, routed.record.id)).toStrictEqual(['invalidated']);
      const audits = await stopAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'authority.emergency.stopped',
        actor_id: 'human-1',
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        restrictionId: result.restriction.id,
        scopeKey: 'global',
        authoritySource: 'emergency_grant',
        stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
      });
      expect(await endedAudits(harness)).toStrictEqual(
        expectedIds.map((actionId) => ({
          actionId,
          state: 'cancelled',
          terminalCause: 'emergency_stop',
          restrictionId: result.restriction.id,
          executionPosture: 'verification_fixture',
        })),
      );
    });
  });

  it('leaves an executing and a reconciliation_required action with their state, submission attempt, and reservation unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const executing = await scheduledAction(harness, grant);
      await commitAttempt(harness, executing, await claimScheduled(harness, fence, executing));
      const reconciling = await scheduledAction(harness, grant);
      await commitAttempt(harness, reconciling, await claimScheduled(harness, fence, reconciling));
      const committedVersion = Number(
        (await actionRecord(harness, reconciling.record.id))?.version,
      );
      await harness.write((context) =>
        transitionAction(context, {
          access: harness.access,
          actionId: reconciling.record.id,
          expectedVersion: committedVersion,
          next: { state: 'reconciliation_required', terminalCause: null, pendingReason: null },
          recordedAt: iso(financialStart),
        }),
      );
      const snapshot = async (actionId: string) => ({
        record: await actionRecord(harness, actionId),
        attempts: await attemptRows(harness, actionId),
        reservations: await activeReservations(harness, actionId),
      });
      const before = [await snapshot(executing.record.id), await snapshot(reconciling.record.id)];
      expect(before.map((entry) => entry.record?.state)).toStrictEqual([
        'executing',
        'reconciliation_required',
      ]);
      expect(before.map((entry) => entry.attempts.length)).toStrictEqual([1, 1]);
      expect(before.map((entry) => entry.reservations.length)).toStrictEqual([1, 1]);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({ kind: 'stopped', cancelledActionIds: [], replayed: false });
      expect([
        await snapshot(executing.record.id),
        await snapshot(reconciling.record.id),
      ]).toStrictEqual(before);
      expect(await endedAudits(harness)).toStrictEqual([]);
    });
  });

  it('cancels only the action on the stopped connector binding and leaves the action on another binding unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const onA = await pendingAction(harness, { bindingId: venueA });
      const onB = await pendingAction(harness, { bindingId: venueB });
      const untouched = await actionRecord(harness, onB.record.id);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: `connector:${venueA}` },
        cancelledActionIds: [onA.record.id],
      });
      expect(await actionRecord(harness, onA.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, onB.record.id)).toStrictEqual(untouched);
      expect((await stopAudits(harness))[0]).toMatchObject({ scope: 'default' });
    });
  });

  it('audits a workspace stop in the stopped workspace', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'workspace', workspaceId: 'workspace-beta' }, 'stop-key-1'),
      );

      expect(result).toMatchObject({ kind: 'stopped' });
      expect(await stopAudits(harness)).toMatchObject([
        { scope: 'workspace-beta', actor_id: 'human-1' },
      ]);
    });
  });

  it('audits a human stop of an agent self scope in the workspace of that agent, not the workspace of the human', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-beta');

      const result = await stop(harness, stopInput(human, selfScope('agent-beta'), 'stop-key-1'));

      expect(result).toMatchObject({ kind: 'stopped' });
      expect(await stopAudits(harness)).toMatchObject([
        { scope: 'workspace-beta', actor_id: 'human-1' },
      ]);
    });
  });

  it('refuses a global stop grant holder stopping the self scope of a principal that no identity record knows with unknown, writing no restriction, cancellation, or audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness, { principal: agentPrincipal('agent-unknown') });
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(human, selfScope('agent-unknown'), 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('refuses an agent stopping its own self scope with unknown and writes nothing when no identity record knows it', async () => {
    await withFinancialDatabase(async (harness) => {
      const unrecorded = agentPrincipal('agent-unknown');
      await pendingAction(harness, { principal: unrecorded });
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(unrecorded, selfScope('agent-unknown'), 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('refuses a self stop with unknown and writes nothing when its principal identifier is recorded only under another principal kind', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-beta', 'workspace-beta');
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(
          human,
          { kind: 'self', principalKind: 'automation', principalId: 'agent-beta' },
          'stop-key-1',
        ),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('cancels only the stopping agent unstarted actions under its self-stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const own = await pendingAction(harness, { principal: agent });
      const others = await pendingAction(harness, { principal: otherAgent });
      const untouched = await actionRecord(harness, others.record.id);

      const result = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: {
          scopeKey: 'self:agent:agent-1',
          authority: { kind: 'derived_self_stop' },
        },
        cancelledActionIds: [own.record.id],
      });
      expect(await actionRecord(harness, own.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, others.record.id)).toStrictEqual(untouched);
      expect((await stopAudits(harness))[0]).toMatchObject({ actor_id: 'agent-1' });
    });
  });

  it('returns unknown and writes nothing when an agent stops the workspace it holds no stop authority over', async () => {
    await withFinancialDatabase(async (harness) => {
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(agent, { kind: 'workspace', workspaceId: 'default' }, 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns forbidden and writes nothing when the enrolled human holds no stop grant', async () => {
    await withFinancialDatabase(async (harness) => {
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toStrictEqual({ kind: 'forbidden' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns unknown and writes nothing for a principal or scope that does not parse', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      const before = await durableState(harness);

      const anonymous = await stop(harness, stopInput({ kind: 'anonymous' }, globalScope, 'k-1'));
      const malformed = await stop(
        harness,
        stopInput(human, { kind: 'global', bindingId: venueA }, 'k-2'),
      );

      expect(anonymous).toStrictEqual({ kind: 'unknown' });
      expect(malformed).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('lets a credential issued through the M2 path stop its own self scope by default with authority source derived_self_stop and no stored self-stop setting', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentThroughM2(harness);
      const action = await pendingAction(harness, { principal: issued });

      const result = await stop(
        harness,
        stopInput(issued, selfScope(issued.principalId), 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { authority: { kind: 'derived_self_stop' } },
        cancelledActionIds: [action.record.id],
      });
      expect(await restrictionRows(harness)).toMatchObject([
        {
          event: 'stop',
          scope_key: `self:agent:${issued.principalId}`,
          actor_kind: 'agent',
          actor_id: issued.principalId,
          authority_source: 'derived_self_stop',
          emergency_grant_id: null,
        },
      ]);
      expect(auditEvidence((await stopAudits(harness))[0])).toMatchObject({
        authoritySource: 'derived_self_stop',
      });
      expect(
        await harness.query('SELECT principal_id FROM stendar_authority_self_stop_settings'),
      ).toStrictEqual([]);
    });
  });

  it('durably denies the agent next accepted proposal with emergency_stop and the stop blocker after the stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const stopped = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));
      if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);

      const action = await propose(harness, agent, 'proposal-key-1');

      expect(action).toMatchObject({
        record: {
          state: 'denied',
          terminalCause: 'emergency_stop',
          coverage: { kind: 'pending_selection' },
        },
        blocker: {
          code: 'EMERGENCY_STOP',
          message: 'emergency stop at self:agent:agent-1 is active',
          details: { restrictionId: stopped.restriction.id, scopeKey: 'self:agent:agent-1' },
        },
      });
    });
  });

  it('commits the stop and its cancellations while trusted time is uncertain and records the checkpoint time', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const action = await pendingAction(harness);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      setClock(harness, financialStart - 600_000, financialStart + 1_000);

      const result = await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { recordedAt: iso(financialStart - 600_000) },
        cancelledActionIds: [action.record.id],
      });
      expect(await restrictionRows(harness)).toMatchObject([
        { recorded_at: iso(financialStart - 600_000) },
      ]);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
    });
  });

  it('replays a repeated key as the recorded restriction with replayed true and null cancelled IDs and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      const written = await durableState(harness);

      const replay = await stop(harness, input);

      expect(replay).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(written);
    });
  });

  it('replays a repeated key as the recorded restriction after the stop grant that made it is revoked, writing nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      await harness.write((context) =>
        revokeEmergencyGrants(context, {
          access: harness.access,
          holderHumanId: enrolledHuman,
          capability: 'stop',
          scope: globalScope,
          humanId: enrolledHuman,
          workspaceId: 'default',
          recordedAt: iso(financialStart),
          appendAudit: () => undefined,
        }),
      );
      const written = await durableState(harness);

      const replay = await stop(harness, input);

      expect(replay).toStrictEqual({
        kind: 'stopped',
        restriction: first.restriction,
        cancelledActionIds: null,
        replayed: true,
      });
      expect(await durableState(harness)).toStrictEqual(written);
    });
  });

  it('stops again on a key the person already resumed instead of replaying the resumed restriction', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const input = stopInput(human, globalScope, 'stop-key-1');
      const first = await stop(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stop ${first.kind}`);
      await resume(harness, globalScope, 'resume-key-1');
      const waiting = await pendingAction(harness);

      const again = await stop(harness, input);

      expect(again).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [waiting.record.id],
        replayed: false,
      });
      if (again.kind !== 'stopped') throw new Error(`expected a stop ${again.kind}`);
      expect(again.restriction.id).not.toBe(first.restriction.id);
      expect((await restrictionRows(harness)).map((row) => row.event)).toStrictEqual([
        'stop',
        'resume',
        'stop',
      ]);
      expect(await actionRecord(harness, waiting.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is reused for another scope', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is reused for another scope after a human lifted a stop at either scope', async () => {
    await withFinancialDatabase(async (harness) => {
      const lifted: EmergencyScope = { kind: 'connector', bindingId: venueA };
      const neverLifted: EmergencyScope = { kind: 'connector', bindingId: venueB };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, lifted, 'stop-key-0'));
      await resume(harness, lifted, 'resume-key-0');
      await stop(harness, stopInput(human, lifted, 'stop-key-1'));
      await stop(harness, stopInput(human, neverLifted, 'stop-key-2'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const reusedFromLifted = await stop(harness, stopInput(human, neverLifted, 'stop-key-1'));
      const reusedAtLifted = await stop(harness, stopInput(human, lifted, 'stop-key-2'));

      expect([reusedFromLifted, reusedAtLifted]).toStrictEqual([
        { kind: 'rejected', reason: 'idempotency-mismatch' },
        { kind: 'rejected', reason: 'idempotency-mismatch' },
      ]);
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('records a new stop when the key was never used at another scope, though another scope holds a stop whose plain key equals this key bound to a lift elsewhere', async () => {
    await withFinancialDatabase(async (harness) => {
      const liftedElsewhere: EmergencyScope = { kind: 'connector', bindingId: venueA };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, liftedElsewhere, 'stop-key-0'));
      await resume(harness, liftedElsewhere, 'resume-key-0');
      const lift = (await restrictionRows(harness)).find((row) => row['event'] === 'resume');
      await stop(
        harness,
        stopInput(
          human,
          { kind: 'connector', bindingId: venueB },
          canonicalJsonSha256({ idempotencyKey: 'stop-key-1', resumedBy: lift?.['id'] }),
        ),
      );

      const result = await stop(
        harness,
        stopInput(human, { kind: 'workspace', workspaceId: 'workspace-beta' }, 'stop-key-1'),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: 'workspace:workspace-beta' },
        replayed: false,
      });
    });
  });

  it('records a new stop when another agent reuses a key that an agent used at its own scope after a human lifted it', async () => {
    await withFinancialDatabase(async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      await seedAgentInWorkspace(harness, 'agent-2', 'default');
      await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-0'));
      await resume(harness, selfScope('agent-1'), 'resume-key-0');
      await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1'));

      const results = await Promise.all(
        ['stop-key-0', 'stop-key-1'].map((key) =>
          stop(harness, stopInput(otherAgent, selfScope('agent-2'), key)),
        ),
      );

      expect(results).toMatchObject([
        { kind: 'stopped', restriction: { scopeKey: 'self:agent:agent-2' } },
        { kind: 'stopped', restriction: { scopeKey: 'self:agent:agent-2' } },
      ]);
    });
  });

  it('records a new stop when a human in another workspace reuses a key used at another scope after a human lifted it', async () => {
    await withFinancialDatabase(async (harness) => {
      const lifted: EmergencyScope = { kind: 'connector', bindingId: venueA };
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, lifted, 'stop-key-0'));
      await resume(harness, lifted, 'resume-key-0');
      await stop(harness, stopInput(human, lifted, 'stop-key-1'));

      const result = await stop(
        harness,
        stopInput(
          { ...human, workspaceId: 'workspace-beta' },
          { kind: 'connector', bindingId: venueB },
          'stop-key-1',
        ),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        restriction: { scopeKey: `connector:${venueB}` },
        replayed: false,
      });
    });
  });

  it('returns idempotency-mismatch and writes nothing when a repeated stop finds a recorded stop whose stored intent does not match its scope', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await harness.execute(
        `UPDATE stendar_authority_emergency_restrictions SET intent_digest = ? WHERE event = 'stop'`,
        ['e'.repeat(64)],
      );
      const before = await durableState(harness);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is repeated for the same scope under a changed operation contract digest', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await pendingAction(harness);
      const before = await durableState(harness);

      const result = await stop(harness, {
        ...stopInput(human, globalScope, 'stop-key-1'),
        operationContractDigest: 'f'.repeat(64),
      });

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });

  it('keeps the stop and its other cancellations when a storage fault hits one of two actions, and leaves that action unchanged', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const cancelled = await pendingAction(harness);
      const faulted = await pendingAction(harness);
      await harness.execute(
        `CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records WHEN NEW.id = '${faulted.record.id}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const untouched = await actionRecord(harness, faulted.record.id);

      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: null,
      });
      expect(await restrictionRows(harness)).toHaveLength(1);
      expect(await actionRecord(harness, cancelled.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
      expect(await actionRecord(harness, faulted.record.id)).toStrictEqual(untouched);
      expect(await endedAudits(harness)).toMatchObject([{ actionId: cancelled.record.id }]);
    });
  });

  it('fails a self stop with a storage error and writes no restriction, cancellation, or audit record when the identity lookup fails', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await pendingAction(harness);
      await harness.execute(
        'ALTER TABLE stendar_identity_non_human_principals RENAME TO unavailable_principals',
      );
      const before = await durableState(harness);

      const result = await attemptStop(harness, stopInput(human, selfScope('agent-1'), 'k-1'));

      if (result._tag !== 'Failure') throw new Error('expected the stop to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });
});

type ReplayChange = 'stop' | 'resume';
type ReplayCall = { change: ReplayChange; binding: string; key: string };
type ReplayAnswer = 'stopped' | 'resumed' | 'not_stopped' | 'rejected' | 'idempotency_conflict';

interface ReplayModel {
  readonly events: Map<string, ReplayChange[]>;
  readonly lastResume: Map<string, number>;
  readonly stopScopes: Map<string, string>;
  readonly stopKeys: Set<string>;
  readonly resumeKeys: Map<string, string>;
}

const emptyReplayModel = (): ReplayModel => ({
  events: new Map(),
  lastResume: new Map(),
  stopScopes: new Map(),
  stopKeys: new Set(),
  resumeKeys: new Map(),
});

const modelStopped = (model: ReplayModel, scope: string): boolean =>
  model.events.get(scope)?.at(-1) === 'stop';

const modelRecord = (model: ReplayModel, scope: string, change: ReplayChange): void => {
  const events = model.events.get(scope) ?? [];
  events.push(change);
  model.events.set(scope, events);
};

const modelCall = (
  model: ReplayModel,
  call: { readonly change: ReplayChange; readonly scope: string; readonly key: string },
): { readonly answer: ReplayAnswer; readonly writes: boolean } => {
  const { change, scope, key } = call;
  if (change === 'stop') {
    const keyScope = model.stopScopes.get(key);
    if (keyScope !== undefined && keyScope !== scope) return { answer: 'rejected', writes: false };
    const resumed = model.lastResume.get(scope);
    const bound = resumed === undefined ? key : `${key} after resume ${String(resumed)}`;
    if (model.stopKeys.has(bound)) return { answer: 'stopped', writes: false };
    model.stopScopes.set(key, scope);
    model.stopKeys.add(bound);
    modelRecord(model, scope, 'stop');
    return { answer: 'stopped', writes: true };
  }
  const boundScope = model.resumeKeys.get(key);
  if (boundScope !== undefined) {
    return {
      answer:
        boundScope === scope && !modelStopped(model, scope) ? 'resumed' : 'idempotency_conflict',
      writes: false,
    };
  }
  if (!modelStopped(model, scope)) return { answer: 'not_stopped', writes: false };
  modelRecord(model, scope, 'resume');
  model.resumeKeys.set(key, scope);
  model.lastResume.set(scope, model.resumeKeys.size);
  return { answer: 'resumed', writes: true };
};

describe('emergency stop and resume replays', () => {
  it('answers every stop and resume as a reference model that replays a reused resume key while its scope is not stopped now does, holds the stops the model holds, and writes only when the model records an event, over any order of stops and resumes with fresh and reused keys', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      let run = 0;
      const call = fc.record({
        change: fc.constantFrom<ReplayChange>('stop', 'resume'),
        binding: fc.constantFrom('a', 'b'),
        key: fc.constantFrom('k0', 'k1'),
      });
      await fc.assert(
        fc.asyncProperty(
          fc.array(call, { minLength: 1, maxLength: 10, size: 'max' }),
          async (calls) => {
            run += 1;
            const model = emptyReplayModel();
            const bindingIds = ['a', 'b'].map((binding) => `run-${run}-binding-${binding}`);
            for (const { change, binding, key } of calls) {
              const bindingId = `run-${run}-binding-${binding}`;
              const scope: EmergencyScope = { kind: 'connector', bindingId };
              const idempotencyKey = `run-${run}-${key}`;
              const before = await restrictionRows(harness);
              const answer =
                change === 'stop'
                  ? (await stop(harness, stopInput(human, scope, idempotencyKey))).kind
                  : (await resumeAnswer(harness, scope, idempotencyKey)).kind;
              const expected = modelCall(model, { change, scope: bindingId, key: idempotencyKey });
              const stopped = (
                await harness.write((context) =>
                  listActiveRestrictions(context, { access: harness.access }),
                )
              ).flatMap((restriction) =>
                restriction.scope.kind === 'connector' ? [restriction.scope.bindingId] : [],
              );

              expect(answer).toBe(expected.answer);
              const after = await restrictionRows(harness);
              expect(after.length - before.length).toBe(expected.writes ? 1 : 0);
              if (!expected.writes) expect(after).toStrictEqual(before);
              expect(bindingIds.filter((id) => stopped.includes(id))).toStrictEqual(
                bindingIds.filter((id) => modelStopped(model, id)),
              );
            }
          },
        ),
        {
          ...propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { seeded: 60, random: 300 }),
          examples: [
            ...[2, 3, 4].map((lifts): [ReplayCall[]] => {
              const history: ReplayCall[] = [];
              for (let index = 0; index < lifts; index++) {
                history.push({ change: 'stop', binding: 'a', key: `stop-${index}` });
                history.push({ change: 'resume', binding: 'a', key: `lift-${index}` });
              }
              return [
                [
                  ...history,
                  { change: 'stop', binding: 'b', key: 'stop-1' },
                  { change: 'stop', binding: 'a', key: 'stop-1' },
                  { change: 'stop', binding: 'a', key: 'stop-1' },
                ],
              ];
            }),
            [
              [
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k1' },
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k1' },
              ],
            ],
            [
              [
                { change: 'stop', binding: 'a', key: 'k0' },
                { change: 'resume', binding: 'a', key: 'k0' },
                { change: 'stop', binding: 'a', key: 'k1' },
                { change: 'stop', binding: 'b', key: 'k1' },
              ],
            ],
          ],
        },
      );
    });
  }, 120_000);
});

describe('work held by a stop', () => {
  const stopRoutes = [
    ['a human stops everything', human, globalScope],
    ['a human stops one connector', human, { kind: 'connector', bindingId: venueA }],
    ['an agent stops itself', agent, selfScope('agent-1')],
  ] as const;

  const withWaitingWork = (
    count: number,
    run: (harness: FinancialHarness, waiting: readonly ActionRow[]) => Promise<void>,
  ) =>
    withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      await seedAgentInWorkspace(harness, 'agent-1', 'default');
      const waiting: ActionRow[] = [];
      for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
      await run(
        harness,
        waiting.toSorted((left, right) => (left.record.id < right.record.id ? -1 : 1)),
      );
    });

  const actionStates = async (harness: FinancialHarness) =>
    (await harness.query('SELECT state FROM stendar_actions_records ORDER BY id')).map(
      (row) => row['state'],
    );

  const storageFailure = () =>
    new StorageTransactionError({ kind: 'operation-failed', cause: new Error('write refused') });

  const withWrites = (harness: FinancialHarness, allowed: number) => {
    let left = allowed;
    const resource: FinancialHarness['resource'] = {
      ...harness.resource,
      write: (operation) => {
        left -= 1;
        return left < 0 ? Effect.fail(storageFailure()) : harness.resource.write(operation);
      },
    };
    return { ...dependencies(harness), resource };
  };

  const interruptedStop = async (
    harness: FinancialHarness,
    input = stopInput(human, globalScope, 'stop-key-1'),
  ) => {
    const stopped = await Effect.runPromise(
      makeEmergencyStop(withWrites(harness, 1)).emergencyStop(input),
    );
    if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
    return stopped;
  };

  const stopWithStepAfterWrite = (
    harness: FinancialHarness,
    input: EmergencyStopInput,
    { write, step }: { readonly write: number; readonly step: () => Promise<unknown> },
  ) => {
    let writes = 0;
    const resource: FinancialHarness['resource'] = {
      ...harness.resource,
      write: (operation) =>
        Effect.tap(harness.resource.write(operation), () => {
          writes += 1;
          return writes === write ? Effect.promise(step) : Effect.void;
        }),
    };
    return Effect.runPromise(
      makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(input),
    );
  };

  const cancelledIds = (result: EmergencyStopResult) => {
    if (result.kind !== 'stopped' || result.cancelledActionIds === null) {
      throw new Error('expected a stop that says what it cancelled');
    }
    return result.cancelledActionIds.toSorted();
  };

  const auditedIds = async (harness: FinancialHarness, result: EmergencyStopResult) => {
    if (result.kind !== 'stopped') throw new Error(`expected a stop ${result.kind}`);
    return z
      .array(z.object({ actionId: z.string(), restrictionId: z.string() }))
      .parse(await endedAudits(harness))
      .filter(({ restrictionId }) => restrictionId === result.restriction.id)
      .map(({ actionId }) => actionId)
      .toSorted();
  };

  const resumeWork = (harness: FinancialHarness, scope: EmergencyScope = globalScope) =>
    Effect.runPromise(
      makeFinancialAuthorityPrograms(dependencies(harness)).resumeScope({
        principal: human,
        scope,
        idempotencyKey: 'resume-key-1',
        callerRequestId: 'caller-resume-key-1',
        operationContractDigest,
        grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
      }),
    );

  const activeScopes = async (harness: FinancialHarness) =>
    (
      await harness.write((context) => listActiveRestrictions(context, { access: harness.access }))
    ).map((restriction) => restriction.scopeKey);

  it.each(stopRoutes)(
    'cancels every waiting action when %s, with an audit record for each',
    async (_route, principal, scope) => {
      await withWaitingWork(1_000, async (harness, waiting) => {
        const stopped = await stop(harness, stopInput(principal, scope, 'stop-key-1'));

        expect(stopped).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: waiting.map((action) => action.record.id),
        });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        const [stopAudit, ...others] = await stopAudits(harness);
        expect(others).toStrictEqual([]);
        const { restrictionId } = z
          .object({ restrictionId: z.string() })
          .parse(auditEvidence(stopAudit));
        expect(await endedAudits(harness)).toMatchObject(
          waiting.map((action) => ({ actionId: action.record.id, restrictionId })),
        );
      });
    },
    60_000,
  );

  it.each(stopRoutes)(
    'refuses to resume after %s until what an interrupted stop left waiting is cancelled by the same stop sent again',
    async (_route, principal, scope) => {
      await withWaitingWork(3, async (harness, waiting) => {
        const request = stopInput(principal, scope, 'stop-key-1');
        const stopped = await interruptedStop(harness, request);

        expect(stopped.cancelledActionIds).toBeNull();
        expect(await resumeWork(harness, scope)).toStrictEqual({
          kind: 'work_waiting',
          scopeKey: stopped.restriction.scopeKey,
          waitingActionIds: waiting.map((action) => action.record.id),
          unreadableActionIds: [],
        });
        expect(await activeScopes(harness)).toStrictEqual([stopped.restriction.scopeKey]);
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));

        expect(await stop(harness, request)).toMatchObject({
          replayed: true,
          cancelledActionIds: null,
        });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
        expect(await activeScopes(harness)).toStrictEqual([]);
      });
    },
  );

  it('starts nothing between a stop and the cancellations it could not finish', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const claimed = await scheduledAction(harness, grant);
      const claim = await claimScheduled(harness, fence, claimed);
      const scheduled = await scheduledAction(harness, grant);

      await interruptedStop(harness);

      expect(await actionStates(harness)).toStrictEqual(['scheduled', 'scheduled']);
      const ended = {
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
      };
      expect(
        await Effect.runPromise(
          makeCommitment(dependencies(harness)).commitAttempt({
            actionId: claimed.record.id,
            claim,
            bindingId: venueA,
          }),
        ),
      ).toMatchObject(ended);
      expect(
        await Effect.runPromise(
          makeExecutionStart(acceptanceDependencies(harness)).startExecution({
            actionId: scheduled.record.id,
            ...fence,
            instanceId: workerInstance,
          }),
        ),
      ).toMatchObject(ended);
      expect(await attemptRows(harness, claimed.record.id)).toStrictEqual([]);
    });
  });

  it.each(stopRoutes)(
    'cancels the rest after %s, and holds an action whose connector cannot be read with its reservation and claim until a person cancels it',
    async (_route, principal, scope) => {
      await withWaitingWork(2, async (harness, waiting) => {
        const fence = await startWorker(harness);
        const held = await scheduledAction(harness, await createStandingGrant(harness));
        await claimScheduled(harness, fence, held);
        await harness.execute(
          "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = ?",
          [String(held.record.planId)],
        );
        const heldRecords = async () => [
          await actionRecord(harness, held.record.id),
          await activeReservations(harness, held.record.id),
          await claimStatuses(harness, held.record.id),
        ];
        const before = await heldRecords();

        expect(await stop(harness, stopInput(principal, scope, 'stop-key-1'))).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: null,
        });
        expect(await heldRecords()).toStrictEqual(before);
        for (const { record } of waiting) {
          expect(await actionRecord(harness, record.id)).toMatchObject({ state: 'cancelled' });
        }
        expect(await resumeWork(harness, scope)).toMatchObject({
          kind: 'work_waiting',
          waitingActionIds: [held.record.id],
          unreadableActionIds: [],
        });

        await Effect.runPromise(
          makeCancellation(dependencies(harness)).requestCancellation({
            principal: human,
            actionId: held.record.id,
            idempotencyKey: 'cancel-key-1',
            callerRequestId: 'caller-cancel-key-1',
            operationContractDigest,
          }),
        );
        expect(await resumeWork(harness, scope)).toMatchObject({ kind: 'resumed' });
      });
    },
  );

  it.each(stopRoutes)(
    'lists an action that the worker ended because of the stop when %s',
    async (_route, principal, scope) => {
      await withWaitingWork(2, async (harness, waiting) => {
        const fence = await startWorker(harness);
        const scheduled = await scheduledAction(harness, await createStandingGrant(harness));

        const stopped = await stopWithStepAfterWrite(
          harness,
          stopInput(principal, scope, 'stop-key-1'),
          {
            write: 1,
            step: () =>
              Effect.runPromise(
                makeExecutionStart(acceptanceDependencies(harness)).startExecution({
                  actionId: scheduled.record.id,
                  ...fence,
                  instanceId: workerInstance,
                }),
              ),
          },
        );

        expect(cancelledIds(stopped)).toStrictEqual(sortedIds([...waiting, scheduled]));
        expect(await auditedIds(harness, stopped)).toStrictEqual(cancelledIds(stopped));
      });
    },
  );

  it.each([1, 2, 3])(
    'gives two overlapping stops the actions their own audit records name when the second comes after write %i of the first',
    async (write) => {
      await withWaitingWork(4, async (harness, waiting) => {
        const second: EmergencyStopResult[] = [];
        const first = await stopWithStepAfterWrite(
          harness,
          stopInput(human, globalScope, 'stop-key-1'),
          {
            write,
            step: async () => {
              second.push(await stop(harness, stopInput(human, globalScope, 'stop-key-2')));
            },
          },
        );

        const answers = [first, ...second];
        expect(answers).toHaveLength(2);
        for (const answer of answers) {
          expect(cancelledIds(answer)).toStrictEqual(await auditedIds(harness, answer));
        }
        expect(answers.flatMap(cancelledIds).toSorted()).toStrictEqual(sortedIds(waiting));
        expect(cancelledIds(first)).toHaveLength(write - 1);
      });
    },
  );

  it.each([
    ['resumed', async () => undefined, []],
    [
      'resumed and stopped again',
      (harness: FinancialHarness) => stop(harness, stopInput(human, globalScope, 'stop-key-2')),
      ['global'],
    ],
  ])(
    'leaves work proposed after the resume alone when a stop goes on cancelling once its scope is %s',
    async (_name, afterwards, scopes) => {
      await withWaitingWork(0, async (harness) => {
        const proposed: ActionRow[] = [];
        const stopped = await stopWithStepAfterWrite(
          harness,
          stopInput(human, globalScope, 'stop-key-1'),
          {
            write: 1,
            step: async () => {
              expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
              await afterwards(harness);
              proposed.push(await pendingAction(harness));
            },
          },
        );

        expect(cancelledIds(stopped)).toStrictEqual([]);
        expect(await actionStates(harness)).toStrictEqual(
          proposed.map(({ record }) => record.state),
        );
        expect(await endedAudits(harness)).toStrictEqual([]);
        expect(await activeScopes(harness)).toStrictEqual(scopes);
      });
    },
  );

  it('says that the number is unknown when the audit log cannot be read after the cancelling', async () => {
    await withWaitingWork(2, async (harness) => {
      const access: FinancialHarness['access'] = {
        ...harness.access,
        queryRows: (context, sql, parameters) => {
          if (sql.includes('ordinal >')) throw new Error('the audit log cannot be read');
          return harness.access.queryRows(context, sql, parameters);
        },
      };

      expect(
        await Effect.runPromise(
          makeEmergencyStop({ ...dependencies(harness), access }).emergencyStop(
            stopInput(human, globalScope, 'stop-key-1'),
          ),
        ),
      ).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
    });
  });

  it('stops and resumes one agent although the plan of another cannot be read', async () => {
    await withWaitingWork(1, async (harness, waiting) => {
      const other = await pendingAction(harness, { principal: otherAgent });
      await harness.execute(
        "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = ?",
        [String(other.record.planId)],
      );
      const own = selfScope('agent-1');

      const stopped = await stop(harness, stopInput(agent, own, 'stop-key-1'));

      expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
      expect(await resumeWork(harness, own)).toMatchObject({ kind: 'resumed' });
      expect(await actionRecord(harness, other.record.id)).toMatchObject({
        state: 'awaiting_approval',
      });
    });
  });

  it('names an action whose own record cannot be read apart from those that wait, at every scope', async () => {
    await withWaitingWork(2, async (harness, [readable, damaged]) => {
      if (readable === undefined || damaged === undefined) throw new Error('expected two actions');
      await interruptedStop(harness);
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute('UPDATE stendar_actions_records SET version = 0 WHERE id = ?', [
        damaged.record.id,
      ]);

      expect(await resumeWork(harness)).toStrictEqual({
        kind: 'work_waiting',
        scopeKey: 'global',
        waitingActionIds: [readable.record.id],
        unreadableActionIds: [damaged.record.id],
      });
      await stop(harness, stopInput(human, globalScope, 'stop-key-2'));
      expect(await resumeWork(harness)).toMatchObject({
        waitingActionIds: [],
        unreadableActionIds: [damaged.record.id],
      });
    });
  });

  const restrictionColumns = [
    'id',
    'event',
    'scope_kind',
    'scope_key',
    'scope_json',
    'actor_kind',
    'actor_id',
    'authority_source',
    'emergency_grant_id',
    'messaging_channel_id',
    'principal_kind',
    'principal_id',
    'workspace_id',
    'operation_contract_digest',
    'idempotency_key',
    'intent_digest',
    'caller_request_id',
    'recorded_at',
  ];

  it('checks every column of the stored stops but their order', async () => {
    await withWaitingWork(0, async (harness) => {
      expect(
        (
          await harness.query(
            "SELECT name FROM pragma_table_info('stendar_authority_emergency_restrictions')",
          )
        )
          .map((row) => row['name'])
          .toSorted(),
      ).toStrictEqual([...restrictionColumns, 'sequence'].toSorted());
    });
  });

  it.each(restrictionColumns)(
    'stops everything when %s of every earlier stop and resume is damaged',
    async (column) => {
      await withWaitingWork(1, async (harness) => {
        await grantHumanStop(harness, { kind: 'connector', bindingId: venueA }, '4');
        await stop(
          harness,
          stopInput(human, { kind: 'connector', bindingId: venueB }, 'stop-key-0'),
        );
        await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
        expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
        const waiting = await pendingAction(harness);
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(
          `UPDATE stendar_authority_emergency_restrictions SET ${column} = ${column === 'emergency_grant_id' ? 'NULL' : `CAST(${column} || sequence AS BLOB)`}`,
        );

        const again = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

        expect(cancelledIds(again)).toStrictEqual([waiting.record.id]);
        expect(await actionRecord(harness, waiting.record.id)).toMatchObject({
          state: 'cancelled',
        });
      });
    },
  );

  it('stops everything when the order of a stop of another scope is damaged', async () => {
    await withWaitingWork(1, async (harness, waiting) => {
      await grantHumanStop(harness, { kind: 'connector', bindingId: venueA }, '4');
      await stop(harness, stopInput(human, { kind: 'connector', bindingId: venueB }, 'stop-key-0'));
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute("UPDATE stendar_authority_emergency_restrictions SET sequence = x'ff'");

      const stopped = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(cancelledIds(stopped)).toStrictEqual(sortedIds(waiting));
    });
  });

  it('fails rather than answer stopped when a damaged order would keep the new stop out of force', async () => {
    await withWaitingWork(1, async (harness) => {
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(
        "UPDATE stendar_authority_emergency_restrictions SET sequence = x'ff' WHERE event = 'resume'",
      );

      const attempted = await attemptStop(harness, stopInput(human, globalScope, 'stop-key-2'));

      expect(attempted._tag).toBe('Failure');
      expect(await restrictionRows(harness)).toHaveLength(2);
    });
  });

  it.each([
    [
      'the state of an action',
      "UPDATE stendar_actions_records SET state = 'unknown' WHERE id = (SELECT max(id) FROM stendar_actions_records)",
      1,
    ],
    [
      'the record of a stop of another scope',
      "UPDATE stendar_authority_emergency_restrictions SET scope_json = 'unreadable' WHERE scope_key = 'workspace:elsewhere'",
      0,
    ],
  ])(
    'cancels what it can when %s cannot be read, and counts that state as waiting',
    async (_name, damage, left) => {
      await withWaitingWork(3, async (harness, waiting) => {
        await stop(
          harness,
          stopInput(human, { kind: 'workspace', workspaceId: 'elsewhere' }, 'stop-key-1'),
        );
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(damage);

        await stop(harness, stopInput(human, globalScope, 'stop-key-2'));

        expect((await actionStates(harness)).filter((state) => state === 'cancelled')).toHaveLength(
          waiting.length - left,
        );
        expect((await resumeWork(harness)).kind).toBe(left === 0 ? 'resumed' : 'work_waiting');
      });
    },
  );

  it.each([
    ['a new stop by a human', human, globalScope, 'stop-key-2'],
    ['the same stop by a human sent again', human, globalScope, 'stop-key-1'],
    ['a new stop by an agent', agent, selfScope('agent-1'), 'stop-key-2'],
    ['the same stop by an agent sent again', agent, selfScope('agent-1'), 'stop-key-1'],
  ])('keeps %s in force when it follows a resume', async (_name, by, scope, key) => {
    await withWaitingWork(20, async (harness) => {
      await interruptedStop(harness, stopInput(by, scope, 'stop-key-1'));

      const resumed = resumeWork(harness, scope);
      const stopped = stop(harness, stopInput(by, scope, key));

      expect(await resumed).toMatchObject({ kind: 'work_waiting' });
      expect(await stopped).toMatchObject({ kind: 'stopped' });
      expect(await activeScopes(harness)).toHaveLength(1);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
    });
  });

  it.each([
    ['a human stops everything', human, globalScope, ['stendar_authority_emergency_grants']],
    [
      'an agent stops itself',
      agent,
      selfScope('agent-1'),
      ['stendar_identity_non_human_principals', 'stendar_authority_self_stop_settings'],
    ],
  ])(
    'records the stop when %s and nothing can be read but the stops, the audit log and who may stop',
    async (_name, principal, scope, authority) => {
      await withWaitingWork(1, async (harness) => {
        const access = readableOnly(harness.access, [
          'stendar_authority_emergency_restrictions',
          'stendar_audit_records',
          'stendar_audit_chain_state',
          ...authority,
        ]);

        const stopped = await Effect.runPromise(
          makeEmergencyStop({ ...dependencies(harness), access }).emergencyStop(
            stopInput(principal, scope, 'stop-key-1'),
          ),
        );

        expect(stopped).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
        expect(await activeScopes(harness)).toHaveLength(1);
      });
    },
  );

  it.each([
    [
      'the record of the resume before it',
      "UPDATE stendar_authority_emergency_restrictions SET scope_json = 'unreadable' WHERE event = 'resume'",
    ],
    [
      'another grant of the person',
      "UPDATE stendar_authority_emergency_grants SET scope_json = 'unreadable' WHERE capability = 'stop' AND scope_kind = 'connector'",
    ],
  ])('stops everything when %s cannot be read', async (_name, damage) => {
    await withWaitingWork(0, async (harness) => {
      await grantHumanStop(harness, { kind: 'connector', bindingId: venueA }, '4');
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      expect(await resumeWork(harness)).toMatchObject({ kind: 'resumed' });
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(damage);

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-2'))).toMatchObject({
        kind: 'stopped',
        replayed: false,
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
    });
  });

  it.each([
    ['actions_records', "workspace_id = 'workspace-beta'"],
    ['actions_records', "principal_id = 'agent-2'"],
    ['actions_records', "principal_kind = 'automation'"],
    ['actions_plans', "workspace_id = 'workspace-beta'"],
    ['actions_plans', "principal_id = 'agent-2'"],
    ['actions_plans', "principal_kind = 'automation'"],
    [
      'actions_plans',
      "effect_facts_json = json_set(effect_facts_json, '$.workspaceId', 'workspace-beta')",
    ],
  ])(
    'refuses to store an action and a plan that would place it in different scopes (%s, %s)',
    async (table, change) => {
      await withWaitingWork(1, async (harness) => {
        await expect(harness.execute(`UPDATE stendar_${table} SET ${change}`)).rejects.toThrow();
        expect(
          await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1')),
        ).toMatchObject({
          cancelledActionIds: [matching.any(String)],
        });
      });
    },
  );

  it('never leaves an action with a submission attempt among the work that a stop cancels', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, action);
      const actionId = action.record.id;
      await harness.execute(
        "CREATE TRIGGER refuse_executing BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'executing' BEGIN SELECT RAISE(ABORT, 'refused'); END",
      );
      await expect(commitAttempt(harness, action, claim)).rejects.toThrow();
      expect(await attemptRows(harness, actionId)).toStrictEqual([]);
      await harness.execute('DROP TRIGGER refuse_executing');

      await commitAttempt(harness, action, claim);

      const { access } = harness;
      const move = (state: ActionState) =>
        harness.write((context) => {
          const stored = readActionRow(context, access, actionId);
          if (stored === null) throw new Error('expected the action');
          return transitionAction(context, {
            access,
            actionId,
            expectedVersion: stored.record.version,
            next: { state, terminalCause: null, pendingReason: null },
            recordedAt: iso(financialStart),
          });
        });
      for (const state of ['executing', 'reconciliation_required'] as const) {
        await move(state);
        await expect(move('scheduled')).rejects.toThrow();
        await expect(move('awaiting_approval')).rejects.toThrow();
        expect(await stop(harness, stopInput(human, globalScope, `stop-${state}`))).toMatchObject({
          cancelledActionIds: [],
        });
        expect(await actionRecord(harness, actionId)).toMatchObject({ state });
      }
    });
  });
});
