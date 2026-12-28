import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import type { ActionClaim, ActionCoverage, PlanDraft } from '@stendar/control/actions';
import { createActionRecord, type ActionRow } from '@stendar/control/actions/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  applyAcceptedEmergencyAuthority,
  recordStopEvent,
  resolveStopAuthority,
  resumeScope,
} from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { EffectFactsSchema } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import {
  makeEmergencyStop,
  type EmergencyStopInput,
} from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import { runtimeInstanceId, type TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  type FinancialHarness,
} from './coordination-financial-harness.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
export const day = 86_400_000;
const workerInstance = 'worker-instance-1';
export const venueA = 'venue-a';
export const venueB = 'venue-b';
const runtime = 'runtime-emergency-stop';
export const operationContractDigest = 'c'.repeat(64);
const planValidUntil = iso(financialStart + 900_000);
export const globalScope: EmergencyScope = { kind: 'global' };

export const agentPrincipal = (principalId: string): NonHumanCredentialPrincipalContext =>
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

export const agent = agentPrincipal('agent-1');
export const otherAgent = agentPrincipal('agent-2');

export const human = HumanSessionPrincipalContextSchema.parse({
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

export const selfScope = (principalId: string): EmergencyScope => ({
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

export const dependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

export const stopInput = (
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

export const stop = (harness: FinancialHarness, input: EmergencyStopInput) =>
  Effect.runPromise(makeEmergencyStop(dependencies(harness)).emergencyStop(input));

export const attemptStop = (harness: FinancialHarness, input: EmergencyStopInput) =>
  Effect.runPromise(Effect.result(makeEmergencyStop(dependencies(harness)).emergencyStop(input)));

export const recordStopAlone = (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
): Promise<string> =>
  harness.write((context) => {
    const { access } = harness;
    const actor = { principalKind: 'human', principalId: enrolledHuman } as const;
    const authority = resolveStopAuthority(context, { access, principal: actor, scope });
    if (authority.kind === 'none') throw new Error('expected a permission to stop');
    return recordStopEvent(context, {
      access,
      scope,
      actor,
      authority,
      idempotency: {
        workspaceId: 'default',
        operationContractDigest,
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
      },
      recordedAt: iso(financialStart),
    }).id;
  });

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

export const startWorker = (harness: FinancialHarness): Promise<Fence> =>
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

export const pendingAction = async (
  harness: FinancialHarness,
  input: {
    readonly principal?: NonHumanCredentialPrincipalContext;
    readonly bindingId?: string;
  } = {},
) => {
  const action = await storedAction(harness, {
    ...input,
    state: 'awaiting_approval',
    coverage: { kind: 'human_approval' },
  });
  if (action.record.state !== 'awaiting_approval') {
    throw new Error(`expected a waiting action ${action.record.state}`);
  }
  return action;
};

export const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'emergency-stop-route',
    }),
  );

export const propose = async (
  harness: FinancialHarness,
  principal: NonHumanCredentialPrincipalContext,
  idempotencyKey: string,
  bindingId: string = venueA,
) => {
  const plan = await storedPlan(harness, principal, bindingId);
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

export const routedProposal = async (harness: FinancialHarness) => {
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

export const createStandingGrant = async (harness: FinancialHarness) => {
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

export const grantHumanResume = (harness: FinancialHarness, scope: EmergencyScope) =>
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

export const resumeAnswer = (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
) =>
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
    }),
  );

export const resume = async (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
): Promise<void> => {
  await grantHumanResume(harness, scope);
  const result = await resumeAnswer(harness, scope, idempotencyKey);
  if (result.kind !== 'resumed') throw new Error(`expected a resume ${result.kind}`);
};

export const grantHumanStop = (harness: FinancialHarness, scope: EmergencyScope) =>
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

export const holdWaitingWork = async (harness: FinancialHarness): Promise<string> => {
  await grantHumanStop(harness, globalScope);
  const stopId = await recordStopAlone(harness, globalScope, 'hold-key-1');
  await resume(harness, globalScope, 'lift-key-1');
  return stopId;
};

export const claimScheduled = async (
  harness: FinancialHarness,
  fence: Fence,
  action: ActionRow,
) => {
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

export const scheduledAction = async (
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

export const commitAttempt = async (
  harness: FinancialHarness,
  action: ActionRow,
  claim: ActionClaim,
) => {
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(harness)).commitAttempt({
      actionId: action.record.id,
      claim,
      bindingId: venueA,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
};
