import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTION_STATES,
  ACTION_TERMINAL_CAUSES_BY_STATE,
  type ActionClaim,
  type ActionCoverage,
  type PlanDraft,
} from '@stendar/control/actions';
import {
  createActionRecord,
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
} from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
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
  removeFinancialDatabases,
  markTrustedTimeBehind,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { ownerGrant } from './support/owner-decision.js';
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

const agentPrincipal = (
  principalId: string,
  workspaceId = 'default',
): NonHumanCredentialPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `ncr_${'a'.repeat(32)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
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

const draft = (bindingId: string, workspaceId: string): PlanDraft => ({
  effectType: 'exchange',
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId,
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
      draft: draft(bindingId, principal.workspaceId),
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
      readUnstarted: () => [],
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

const grantHumanStop = (harness: FinancialHarness, scope: EmergencyScope) =>
  harness.write((context) =>
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'2'.repeat(32)}`),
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

const completions = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.cancellation-completed' ORDER BY ordinal",
    )
  ).map((row) => auditEvidence(row));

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
      expect(await completions(harness)).toMatchObject([
        { restrictionId: result.restriction.id, scopeKey: 'global', cancelledActionCount: 2 },
      ]);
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
      expect(await completions(harness)).toMatchObject([{ cancelledActionCount: 0 }]);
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
        heldActionIds: [],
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
        heldActionIds: [],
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
        cancelledActionIds: [cancelled.record.id],
        heldActionIds: [faulted.record.id],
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

  const damagePlanPage = async (harness: FinancialHarness, planId: string) => {
    const [pageSize, main] = [
      (await harness.query('PRAGMA page_size'))[0]?.['page_size'],
      (await harness.query('PRAGMA database_list'))[0]?.['file'],
    ];
    if (typeof pageSize !== 'number' || typeof main !== 'string') {
      throw new Error('expected a database file');
    }
    await Effect.runPromise(harness.resource.checkpoint());
    const stored = readFileSync(main);
    const tableLeaf = 0x0d;
    const page = Array.from({ length: stored.length / pageSize }, (_, index) => index).find(
      (index) =>
        stored[index * pageSize] === tableLeaf &&
        stored.subarray(index * pageSize, (index + 1) * pageSize).includes(`${planId}agent`),
    );
    if (page === undefined) throw new Error('expected a page that holds the plan');
    stored.fill(0xff, page * pageSize, (page + 1) * pageSize);
    writeFileSync(main, stored);
    await harness.execute('PRAGMA shrink_memory');
  };

  const restrictionOf = (evidence: unknown) =>
    z.object({ restrictionId: z.string() }).parse(evidence).restrictionId;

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

  const resumeWith = (over: ReturnType<typeof dependencies>, scope: EmergencyScope) =>
    Effect.runPromise(
      Effect.result(
        makeFinancialAuthorityPrograms(over).resumeScope({
          principal: human,
          scope,
          idempotencyKey: 'resume-key-1',
          callerRequestId: 'caller-resume-key-1',
          operationContractDigest,
          grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
        }),
      ),
    );

  const resumeAll = (harness: FinancialHarness) => resumeWith(dependencies(harness), globalScope);

  const activeScopes = async (harness: FinancialHarness) =>
    (
      await harness.write((context) => listActiveRestrictions(context, { access: harness.access }))
    ).map((restriction) => restriction.scopeKey);

  it.each(stopRoutes)(
    'cancels every waiting action when %s, with an audit record for each',
    async (_route, principal, scope) => {
      await withWaitingWork(1_000, async (harness, waiting) => {
        const result = await attemptStop(harness, stopInput(principal, scope, 'stop-key-1'));

        expect(result).toMatchObject({
          _tag: 'Success',
          success: {
            kind: 'stopped',
            cancelledActionIds: waiting.map((action) => action.record.id),
          },
        });
        expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
        const stops = await stopAudits(harness);
        expect(stops).toHaveLength(1);
        const { restrictionId } = z
          .object({ restrictionId: z.string() })
          .parse(auditEvidence(stops[0]));
        expect(await completions(harness)).toMatchObject([
          { restrictionId, cancelledActionCount: 1_000 },
        ]);
        expect(await endedAudits(harness)).toMatchObject(
          waiting.map((action) => ({ actionId: action.record.id, restrictionId })),
        );
      });
    },
    60_000,
  );

  it('cancels an action whose stored plan cannot be read, with the rest', async () => {
    await withWaitingWork(3, async (harness, waiting) => {
      await harness.execute(
        "UPDATE stendar_actions_plans SET valid_until = 'unreadable' WHERE id = ?",
        [String(waiting[1]?.record.planId)],
      );

      const result = await attemptStop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({ _tag: 'Success', success: { kind: 'stopped' } });
      expect(await actionStates(harness)).toStrictEqual(['cancelled', 'cancelled', 'cancelled']);
    });
  });

  it('cancels the rest when one action cannot be cancelled, reports it, and keeps the stop until that action can end', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const damaged = await scheduledAction(harness, grant);
      const claim = await claimScheduled(harness, fence, damaged);
      const waiting = await pendingAction(harness);
      await harness.execute(
        "UPDATE stendar_authority_reservations SET created_at = 'unreadable' WHERE action_id = ?",
        [damaged.record.id],
      );

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [waiting.record.id],
        heldActionIds: [damaged.record.id],
      });
      expect(await actionRecord(harness, damaged.record.id)).toMatchObject({ state: 'scheduled' });

      expect(await resumeAll(harness)).toMatchObject({
        _tag: 'Success',
        success: {
          kind: 'work_held',
          scopeKey: 'global',
          unstartedActionIds: [damaged.record.id],
        },
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
      const committed = await Effect.runPromise(
        Effect.result(
          makeCommitment(dependencies(harness)).commitAttempt({
            actionId: damaged.record.id,
            claim,
            bindingId: venueA,
          }),
        ),
      );
      expect(committed).toMatchObject({ _tag: 'Failure' });
      expect(await attemptRows(harness, damaged.record.id)).toStrictEqual([]);
    });
  });

  it('records every stop, and keeps it through a resume, while the work it holds is damaged', async () => {
    await withWaitingWork(300, async (harness, waiting) => {
      await damagePlanPage(harness, waiting[150]?.record.planId ?? '');

      const results = [
        await attemptStop(harness, stopInput(human, globalScope, 'stop-key-1')),
        await attemptStop(harness, stopInput(human, selfScope('agent-1'), 'stop-key-2')),
      ];

      expect(results).toMatchObject([
        { _tag: 'Success', success: { kind: 'stopped', heldActionIds: null } },
        { _tag: 'Success', success: { kind: 'stopped', heldActionIds: null } },
      ]);
      expect(await activeScopes(harness)).toStrictEqual(['global', 'self:agent:agent-1']);
      expect(await stopAudits(harness)).toHaveLength(2);
      expect(await completions(harness)).toStrictEqual([]);
      expect(await resumeAll(harness)).toMatchObject({
        _tag: 'Success',
        success: { kind: 'work_held', scopeKey: 'global', unstartedActionIds: null },
      });
      expect(await activeScopes(harness)).toStrictEqual(['global', 'self:agent:agent-1']);
    });
  });

  it('never submits held work that is repaired after a resume was refused', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await grantHumanResume(harness, globalScope);
      const fence = await startWorker(harness);
      const held = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, held);
      const reservations = 'stendar_authority_reservations';
      const [stored] = await harness.query(`SELECT created_at FROM ${reservations}`);
      const setCreatedAt = (value: unknown) =>
        harness.execute(`UPDATE ${reservations} SET created_at = ? WHERE action_id = ?`, [
          value,
          held.record.id,
        ]);
      await setCreatedAt('unreadable');
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await resumeAll(harness);
      await setCreatedAt(stored?.['created_at']);

      await Effect.runPromise(
        Effect.result(
          makeCommitment(dependencies(harness)).commitAttempt({
            actionId: held.record.id,
            claim,
            bindingId: venueA,
          }),
        ),
      );

      expect(await attemptRows(harness, held.record.id)).toStrictEqual([]);
      expect(await actionRecord(harness, held.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'emergency_stop',
      });
    });
  });

  it('records the stop when the waiting actions cannot be listed', async () => {
    await withWaitingWork(1, async (harness) => {
      const access: FinancialHarness['access'] = {
        ...harness.access,
        queryRows: (context, sql, parameters) => {
          if (sql.includes('stendar_actions_')) throw storageFailure();
          return harness.access.queryRows(context, sql, parameters);
        },
      };

      const result = await Effect.runPromise(
        makeEmergencyStop({ ...dependencies(harness), access }).emergencyStop(
          stopInput(human, globalScope, 'stop-key-1'),
        ),
      );

      expect(result).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [],
        heldActionIds: null,
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
      expect(await stopAudits(harness)).toHaveLength(1);
      expect(await completions(harness)).toStrictEqual([]);
    });
  });

  it('starts nothing between a stop and the cancellations it could not finish', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const grant = await createStandingGrant(harness);
      const claimed = await scheduledAction(harness, grant);
      const claim = await claimScheduled(harness, fence, claimed);
      const scheduled = await scheduledAction(harness, grant);

      const stopped = await interruptedStop(harness);

      expect(stopped).toMatchObject({
        cancelledActionIds: [],
        heldActionIds: sortedIds([claimed, scheduled]),
      });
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

  it.each([
    [
      'the next expiry pass, though the clock is uncertain',
      async (harness: FinancialHarness) => {
        await markTrustedTimeBehind(harness);
        expect(await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce())).toEqual({
          kind: 'clock_uncertain',
        });
      },
    ],
    [
      'the same stop sent again',
      async (harness: FinancialHarness) => {
        expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
          replayed: true,
          cancelledActionIds: null,
          heldActionIds: [],
        });
      },
    ],
  ])('finishes interrupted cancellations with %s', async (_name, finish) => {
    await withWaitingWork(120, async (harness, waiting) => {
      const stopped = await interruptedStop(harness);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));

      await finish(harness);

      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
      expect(await endedAudits(harness)).toMatchObject(
        waiting.map((action) => ({
          actionId: action.record.id,
          terminalCause: 'emergency_stop',
          restrictionId: stopped.restriction.id,
        })),
      );
    });
  });

  it('refuses a resume by someone without resume authority before it names held work', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const damaged = await scheduledAction(harness, await createStandingGrant(harness));
      await claimScheduled(harness, fence, damaged);
      await harness.execute(
        "UPDATE stendar_authority_reservations SET created_at = 'unreadable' WHERE action_id = ?",
        [damaged.record.id],
      );
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(await resumeAll(harness)).toMatchObject({
        _tag: 'Success',
        success: { kind: 'forbidden' },
      });
    });
  });

  const recordsNaming = async (harness: FinancialHarness, actions: readonly ActionRow[]) => {
    const named = actions.flatMap(({ record }) => [record.id, record.planId]).map(String);
    const tables = await harness.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'stendar_%' ORDER BY name",
    );
    const records: Record<string, readonly unknown[]> = {};
    for (const { name } of tables) {
      const rows = await harness.query(`SELECT * FROM ${String(name)} ORDER BY rowid`);
      records[String(name)] = rows.filter((row) =>
        Object.values(row).some(
          (value) => typeof value === 'string' && named.some((id) => value.includes(id)),
        ),
      );
    }
    return records;
  };

  const damage = (
    harness: FinancialHarness,
    action: ActionRow,
    column: 'workspace_id' | 'principal_id',
  ) =>
    harness.write((context) => {
      const { execute } = harness.access;
      execute(context, 'PRAGMA ignore_check_constraints = ON');
      execute(context, 'PRAGMA defer_foreign_keys = ON');
      execute(context, `UPDATE stendar_actions_plans SET ${column} = '' WHERE id = ?`, [
        action.record.planId,
      ]);
      execute(context, `UPDATE stendar_actions_records SET ${column} = '' WHERE id = ?`, [
        action.record.id,
      ]);
      execute(context, 'PRAGMA ignore_check_constraints = OFF');
    });

  const damageConnector = (harness: FinancialHarness, action: ActionRow, facts: string) =>
    harness.execute(`UPDATE stendar_actions_plans SET effect_facts_json = ${facts} WHERE id = ?`, [
      action.record.planId,
    ]);

  const withoutConnector = "json_remove(effect_facts_json, '$.bindingId')";

  it.each([
    [
      'a workspace',
      { kind: 'workspace', workspaceId: 'workspace-beta' },
      { principal: agentPrincipal('agent-1', 'workspace-beta') },
      (harness: FinancialHarness, action: ActionRow) => damage(harness, action, 'workspace_id'),
    ],
    [
      'a connector',
      { kind: 'connector', bindingId: venueB },
      { bindingId: venueB },
      (harness: FinancialHarness, action: ActionRow) =>
        damageConnector(harness, action, withoutConnector),
    ],
    [
      'an agent',
      selfScope('agent-2'),
      { principal: otherAgent },
      (harness: FinancialHarness, action: ActionRow) => damage(harness, action, 'principal_id'),
    ],
    [
      'everything',
      globalScope,
      {},
      async (harness: FinancialHarness, action: ActionRow) => {
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute("UPDATE stendar_actions_records SET state = 'unknown' WHERE id = ?", [
          action.record.id,
        ]);
        await harness.execute('PRAGMA ignore_check_constraints = OFF');
      },
    ],
  ] as const)(
    'cancels only the waiting actions that a stop of %s surely covers, and changes no other action or money record',
    async (_name, scope, covered, makeUnreadable) => {
      await withFinancialDatabase(async (harness) => {
        await grantHumanStop(harness, globalScope);
        await grantHumanResume(harness, globalScope);
        await seedAgentInWorkspace(harness, 'agent-2', 'default');
        const fence = await startWorker(harness);
        const grant = await createStandingGrant(harness);
        const claimed = await scheduledAction(harness, grant);
        await claimScheduled(harness, fence, claimed);
        const submitted = await scheduledAction(harness, grant);
        await commitAttempt(harness, submitted, await claimScheduled(harness, fence, submitted));
        const elsewhere = [claimed, await scheduledAction(harness, grant)];
        const inside = [
          await pendingAction(harness, covered),
          await storedAction(harness, {
            ...covered,
            state: 'scheduled',
            coverage: { kind: 'human_approval' },
          }),
        ];
        const unreadable = await pendingAction(harness);
        await makeUnreadable(harness, unreadable);
        const finished: ActionRow[] = [];
        for (const state of ACTION_STATES) {
          if (state === 'awaiting_approval' || state === 'scheduled') continue;
          const action = await pendingAction(harness, covered);
          await harness.execute(
            'UPDATE stendar_actions_records SET state = ?, terminal_cause = ? WHERE id = ?',
            [state, ACTION_TERMINAL_CAUSES_BY_STATE[state][0] ?? null, action.record.id],
          );
          finished.push(action);
        }
        const everywhere = scope.kind === 'global';
        const cancelled = sortedIds(everywhere ? [...inside, ...elsewhere] : inside);
        const untouched = [submitted, unreadable, ...finished, ...(everywhere ? [] : elsewhere)];
        const before = await recordsNaming(harness, untouched);
        expect(before['stendar_authority_reservations']).toHaveLength(everywhere ? 1 : 2);

        const stopped = await stop(harness, stopInput(human, scope, 'stop-key-1'));

        expect(await recordsNaming(harness, untouched)).toStrictEqual(before);
        expect(stopped).toMatchObject({ heldActionIds: [unreadable.record.id] });
        if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
        expect(stopped.cancelledActionIds?.toSorted()).toStrictEqual(cancelled);

        expect(await stop(harness, stopInput(human, scope, 'stop-key-1'))).toMatchObject({
          replayed: true,
          heldActionIds: [unreadable.record.id],
        });
        await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
        expect(await resumeWith(dependencies(harness), scope)).toMatchObject({
          success: { kind: 'work_held', unstartedActionIds: [unreadable.record.id] },
        });
        expect(await recordsNaming(harness, untouched)).toStrictEqual(before);
        expect(await completions(harness)).toStrictEqual([]);
        expect(
          (await endedAudits(harness)).map(({ actionId, restrictionId }) => ({
            actionId,
            restrictionId,
          })),
        ).toStrictEqual(
          (stopped.cancelledActionIds ?? []).map((actionId) => ({
            actionId,
            restrictionId: stopped.restriction.id,
          })),
        );
      });
    },
  );

  it.each([
    ['is missing', withoutConnector],
    ['is empty', "json_set(effect_facts_json, '$.bindingId', '')"],
    ['is not text', "json_set(effect_facts_json, '$.bindingId', 7)"],
  ])(
    'holds an action whose connector %s under a stop of any connector until a person cancels it',
    async (_name, facts) => {
      await withWaitingWork(2, async (harness, waiting) => {
        const [unreadable, other] = waiting;
        if (unreadable === undefined || other === undefined) throw new Error('expected actions');
        await damageConnector(harness, unreadable, facts);
        const scope: EmergencyScope = { kind: 'connector', bindingId: 'other-venue' };

        const stopped = await stop(harness, stopInput(human, scope, 'stop-key-1'));

        await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
        expect(await actionStates(harness)).toStrictEqual([
          'awaiting_approval',
          'awaiting_approval',
        ]);
        expect(stopped).toMatchObject({
          cancelledActionIds: [],
          heldActionIds: [unreadable.record.id],
        });

        await Effect.runPromise(
          makeCancellation(dependencies(harness)).requestCancellation({
            principal: human,
            actionId: unreadable.record.id,
            idempotencyKey: 'cancel-key-1',
            callerRequestId: 'caller-cancel-key-1',
            operationContractDigest,
          }),
        );

        expect(await actionRecord(harness, unreadable.record.id)).toMatchObject({
          state: 'cancelled',
          terminal_cause: 'cancellation_requested',
        });
        await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
        expect(await completions(harness)).toMatchObject([{ cancelledActionCount: 0 }]);
        expect(await resumeWith(dependencies(harness), scope)).toMatchObject({
          success: { kind: 'resumed' },
        });
        expect(await actionRecord(harness, other.record.id)).toMatchObject({
          state: 'awaiting_approval',
        });
      });
    },
  );

  it('tells an agent that stops itself nothing about an action that may not be its own', async () => {
    await withWaitingWork(2, async (harness, waiting) => {
      const [unreadable, own] = waiting;
      if (unreadable === undefined || own === undefined) throw new Error('expected actions');
      await damage(harness, unreadable, 'principal_id');

      expect(
        await stop(harness, stopInput(agent, selfScope('agent-1'), 'stop-key-1')),
      ).toMatchObject({ cancelledActionIds: [own.record.id], heldActionIds: null });
    });
  });

  it('never submits a claimed action whose connector cannot be read while a stop may cover it', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      const fence = await startWorker(harness);
      const claimed = await scheduledAction(harness, await createStandingGrant(harness));
      const claim = await claimScheduled(harness, fence, claimed);
      await damageConnector(harness, claimed, withoutConnector);
      await stop(harness, stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'));

      await Effect.runPromise(
        Effect.result(
          makeCommitment(dependencies(harness)).commitAttempt({
            actionId: claimed.record.id,
            claim,
            bindingId: venueA,
          }),
        ),
      );

      expect(await attemptRows(harness, claimed.record.id)).toStrictEqual([]);
      expect(await activeReservations(harness, claimed.record.id)).toHaveLength(1);
      expect(await actionRecord(harness, claimed.record.id)).toMatchObject({ state: 'scheduled' });
    });
  });

  it('cancels an action whose connector cannot be read under the one stop that surely covers it', async () => {
    await withWaitingWork(1, async (harness, waiting) => {
      const [unreadable] = waiting;
      if (unreadable === undefined) throw new Error('expected an action');
      await damageConnector(harness, unreadable, withoutConnector);
      const connector = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-1'),
      );
      expect(connector).toMatchObject({
        cancelledActionIds: [],
        heldActionIds: [unreadable.record.id],
      });

      const everything = await stop(harness, stopInput(human, globalScope, 'stop-key-2'));

      if (everything.kind !== 'stopped') throw new Error(`expected a stop ${everything.kind}`);
      expect(everything.cancelledActionIds).toStrictEqual([unreadable.record.id]);
      expect(await endedAudits(harness)).toMatchObject([
        { actionId: unreadable.record.id, restrictionId: everything.restriction.id },
      ]);
    });
  });

  it('finishes the cancelling and records its end though the record of an older, lifted stop cannot be read', async () => {
    await withWaitingWork(1, async (harness, waiting) => {
      const older: EmergencyScope = { kind: 'connector', bindingId: venueB };
      await stop(harness, stopInput(human, older, 'stop-key-0'));
      expect(await resumeWith(dependencies(harness), older)).toMatchObject({
        success: { kind: 'resumed' },
      });
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(
        "UPDATE stendar_authority_emergency_restrictions SET scope_json = '{}' WHERE event = 'stop'",
      );
      const stopped = await interruptedStop(harness);

      await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());

      expect(await endedAudits(harness)).toMatchObject([
        { actionId: waiting[0]?.record.id, restrictionId: stopped.restriction.id },
      ]);
      expect((await completions(harness)).at(-1)).toMatchObject({
        restrictionId: stopped.restriction.id,
        cancelledActionCount: 1,
      });
    });
  });

  it('answers that the number is unknown, not zero, when the cancelled actions cannot be read back', async () => {
    await withWaitingWork(3, async (harness) => {
      let reads = 0;
      const resource: FinancialHarness['resource'] = {
        ...harness.resource,
        read: (operation) => {
          reads += 1;
          return reads === 3 ? Effect.fail(storageFailure()) : harness.resource.read(operation);
        },
      };

      const stopped = await Effect.runPromise(
        makeEmergencyStop({ ...dependencies(harness), resource }).emergencyStop(
          stopInput(human, globalScope, 'stop-key-1'),
        ),
      );

      expect(stopped).toMatchObject({ cancelledActionIds: null, heldActionIds: [] });
      expect(await endedAudits(harness)).toHaveLength(3);
      expect(await completions(harness)).toMatchObject([{ cancelledActionCount: 3 }]);
    });
  });

  it.each([
    ['a new stop by a human', human, globalScope, 'stop-key-2'],
    ['the same stop by a human sent again', human, globalScope, 'stop-key-1'],
    ['a new stop by an agent', agent, selfScope('agent-1'), 'stop-key-2'],
    ['the same stop by an agent sent again', agent, selfScope('agent-1'), 'stop-key-1'],
  ])('keeps %s in force when it follows a resume', async (_name, by, scope, key) => {
    await withWaitingWork(120, async (harness) => {
      await interruptedStop(harness, stopInput(by, scope, 'stop-key-1'));

      const resumed = resumeWith(dependencies(harness), scope);
      const stopped = stop(harness, stopInput(by, scope, key));
      await resumed;

      expect(await stopped).toMatchObject({ kind: 'stopped', heldActionIds: [] });
      expect(await activeScopes(harness)).toHaveLength(1);
    });
  });

  it('refuses a resume while work waits, ends none of it, and lifts the stop once a pass has', async () => {
    await withWaitingWork(120, async (harness, waiting) => {
      await interruptedStop(harness);

      expect(await resumeAll(harness)).toMatchObject({
        success: {
          kind: 'work_held',
          unstartedActionIds: waiting.map((action) => action.record.id),
        },
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['awaiting_approval']));

      await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
      expect(await resumeAll(harness)).toMatchObject({ success: { kind: 'resumed' } });
      expect(await activeScopes(harness)).toStrictEqual([]);
    });
  });

  it('refuses a resume and keeps the stop when the waiting work cannot be read as it would lift', async () => {
    await withWaitingWork(1, async (harness) => {
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      let lifting = false;
      const resource: FinancialHarness['resource'] = {
        ...harness.resource,
        write: (operation) => {
          lifting = true;
          return harness.resource.write(operation);
        },
      };
      const access: FinancialHarness['access'] = {
        ...harness.access,
        queryRows: (context, sql, parameters) => {
          if (lifting && sql.includes('LEFT JOIN')) throw storageFailure();
          return harness.access.queryRows(context, sql, parameters);
        },
      };

      expect(
        await resumeWith({ ...dependencies(harness), resource, access }, globalScope),
      ).toMatchObject({
        success: { kind: 'work_held', scopeKey: 'global', unstartedActionIds: null },
      });
      expect(await activeScopes(harness)).toStrictEqual(['global']);
    });
  });

  it('answers each of two stops with the actions whose audit records name it', async () => {
    await withWaitingWork(120, async (harness, waiting) => {
      const stops = await Promise.all([
        stop(harness, stopInput(human, globalScope, 'stop-key-1')),
        stop(harness, stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-2')),
      ]);

      const ended = z
        .array(z.object({ actionId: z.string(), restrictionId: z.string() }))
        .parse(await endedAudits(harness));
      expect(ended).toHaveLength(waiting.length);
      for (const stopped of stops) {
        if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
        const named = ended
          .filter((record) => record.restrictionId === stopped.restriction.id)
          .map((record) => record.actionId);
        expect(stopped.cancelledActionIds).toStrictEqual(named);
        expect(named.length).toBeGreaterThan(0);
      }
      expect(await completions(harness)).toHaveLength(2);
    });
  });

  it('records the end of the cancelling in the next pass when the stop could not, once', async () => {
    await withWaitingWork(120, async (harness) => {
      const stopped = await Effect.runPromise(
        makeEmergencyStop(withWrites(harness, 4)).emergencyStop(
          stopInput(human, globalScope, 'stop-key-1'),
        ),
      );
      expect(stopped).toMatchObject({ heldActionIds: [] });
      expect(await completions(harness)).toStrictEqual([]);
      await resumeAll(harness);

      for (const restart of [
        makeExpiry(dependencies(harness)),
        makeExpiry(dependencies(harness)),
      ]) {
        await Effect.runPromise(restart.expireOnce());
        await Effect.runPromise(restart.expireOnce());
      }

      expect(await completions(harness)).toMatchObject([
        { scopeKey: 'global', cancelledActionCount: 120 },
      ]);
    });
  });

  it('records no end for a stop from before ends were recorded', async () => {
    await withWaitingWork(1, async (harness) => {
      await interruptedStop(harness);
      await harness.execute(
        "UPDATE stendar_audit_records SET id = 'aud_1' WHERE event_type = 'authority.emergency.stopped'",
      );

      await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());

      expect(await actionStates(harness)).toStrictEqual(['cancelled']);
      expect(await completions(harness)).toStrictEqual([]);
    });
  });

  it('holds a resume back for an action whose state cannot be read', async () => {
    await withWaitingWork(2, async (harness, waiting) => {
      const unreadable = String(waiting[0]?.record.id);
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute("UPDATE stendar_actions_records SET state = 'unknown' WHERE id = ?", [
        unreadable,
      ]);

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
        cancelledActionIds: [String(waiting[1]?.record.id)],
        heldActionIds: [unreadable],
      });
      expect(await resumeAll(harness)).toMatchObject({
        success: { kind: 'work_held', unstartedActionIds: [unreadable] },
      });
    });
  });

  it('names the stop that cancelled each action when stops overlap', async () => {
    await withWaitingWork(60, async (harness, waiting) => {
      const first = await interruptedStop(harness);

      const second = await stop(
        harness,
        stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-2'),
      );

      expect(second).toMatchObject({
        cancelledActionIds: waiting.map((action) => action.record.id),
        heldActionIds: [],
      });
      if (second.kind !== 'stopped') throw new Error(`expected a stop ${second.kind}`);
      expect(new Set((await endedAudits(harness)).map(restrictionOf))).toStrictEqual(
        new Set([second.restriction.id]),
      );
      expect(second.restriction.id).not.toBe(first.restriction.id);
    });
  });

  it('finishes the interrupted work of overlapping stops, each action once', async () => {
    await withWaitingWork(60, async (harness, waiting) => {
      const first = await interruptedStop(harness);
      const second = await Effect.runPromise(
        makeEmergencyStop(withWrites(harness, 1)).emergencyStop(
          stopInput(human, { kind: 'connector', bindingId: venueA }, 'stop-key-2'),
        ),
      );
      expect(second).toMatchObject({
        kind: 'stopped',
        heldActionIds: waiting.map((action) => action.record.id),
      });

      await Effect.runPromise(makeExpiry(dependencies(harness)).expireOnce());
      expect(await resumeAll(harness)).toMatchObject({ success: { kind: 'resumed' } });

      expect(await activeScopes(harness)).toStrictEqual([`connector:${venueA}`]);
      expect(new Set(await actionStates(harness))).toStrictEqual(new Set(['cancelled']));
      expect(await endedAudits(harness)).toMatchObject(
        waiting.map((action) => ({
          actionId: action.record.id,
          restrictionId: first.restriction.id,
        })),
      );
    });
  });
});
