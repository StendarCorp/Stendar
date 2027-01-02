import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ActionClaim,
  ActionCoverage,
  CancellationRequest,
  PlanDraft,
} from '@stendar/control/actions';
import {
  createActionRecord,
  markCancellationAttemptRecorded,
  recordCancellationAttempt,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import {
  statesOneCancellation,
  statesOneEnd,
  statesOneWithdrawal,
} from '@stendar/control/actions/operations';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import { PROPOSAL_DECISION_TABLE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { EffectFactsSchema, canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type HumanSessionPrincipalContext,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCancellation, type ActionStopInput } from '@stendar/control/coordination/cancellation';
import { makeCommitment, type CommitmentInput } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  type ProposalDecisionPrograms,
} from '@stendar/control/coordination/proposal-decision';
import { createIdentityOwner } from '@stendar/control/identity/assembly';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type HumanSession,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import {
  StorageTransactionError,
  runtimeInstanceId,
  type PassphraseDerivationResource,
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
import {
  grantHumanStop,
  stop,
  stopInput as emergencyStopInput,
} from './support/emergency-stop-fixtures.js';
import { damageStopFacts, restrictionsTable } from './support/stop-check.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const withdrawalKey = ['withdraw', 'key', '1'].join('-');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const bindingId = 'verification-venue';
const runtime = 'runtime-cancellation';
const secret = 'abcdefghijklmno';
const operationContractDigest = 'c'.repeat(64);
const planValidUntil = iso(financialStart + 900_000);

const agentPrincipal = (principalId: string): NonHumanCredentialPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `ncr_${'a'.repeat(32)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose', 'actions:cancel'],
  });

const agent = agentPrincipal('agent-1');
const otherAgent = agentPrincipal('agent-2');

const humanPrincipal = (id: string, sessionId: string): HumanSessionPrincipalContext =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: id,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId,
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

const human = humanPrincipal('human-1', 'session-human-1');

const draft = (validUntil: string): PlanDraft => ({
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

const intentDigestFor = (actionId: string): string => sha256(`{"actionId":"${actionId}"}`);

const dependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const stopInput = (
  principal: unknown,
  action: ActionRow,
  idempotencyKey: string,
): ActionStopInput => ({
  principal,
  actionId: action.record.id,
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  operationContractDigest,
});

const attemptCancellation = (harness: FinancialHarness, input: ActionStopInput) =>
  Effect.runPromise(
    Effect.result(makeCancellation(dependencies(harness)).requestCancellation(input)),
  );

const cancel = async (harness: FinancialHarness, input: ActionStopInput) => {
  const result = await Effect.runPromise(
    makeCancellation(dependencies(harness)).requestCancellation(input),
  );
  if (result.kind === 'terminal') expect(statesOneEnd({ action: result.action.record })).toBe(true);
  if ('request' in result) {
    const { kind, request, action } = result;
    expect(statesOneCancellation({ kind, request, action: action.record })).toBe(true);
  }
  return result;
};

const withdraw = async (harness: FinancialHarness, input: ActionStopInput) => {
  const result = await Effect.runPromise(
    makeCancellation(dependencies(harness)).withdrawProposal(input),
  );
  if (result.kind === 'withdrawn') {
    expect(statesOneWithdrawal({ action: result.action.record })).toBe(true);
  }
  return result;
};

const executionStart = (harness: FinancialHarness) =>
  makeExecutionStart({
    ...dependencies(harness),
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId: runtime,
  });

const commit = (harness: FinancialHarness, input: CommitmentInput) =>
  Effect.runPromise(makeCommitment(dependencies(harness)).commitAttempt(input));

const commitInput = (action: ActionRow, claim: ActionClaim): CommitmentInput => ({
  actionId: action.record.id,
  claim,
  bindingId,
});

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

const storedAction = async (
  harness: FinancialHarness,
  initial: {
    readonly state: 'scheduled' | 'awaiting_approval';
    readonly coverage: ActionCoverage;
  },
) => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({
      kind: 'plan',
      draft: draft(planValidUntil),
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: 'caller-cancellation',
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: { ...initial, terminalCause: null, pendingReason: null },
      recordedAt: iso(financialStart),
    }),
  );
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

const createGrant = async (harness: FinancialHarness) => {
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

const claimedAction = async (harness: FinancialHarness) => {
  const fence = await startWorker(harness);
  const grant = await createGrant(harness);
  const action = await storedAction(harness, {
    state: 'scheduled',
    coverage: {
      kind: 'standing_authorization',
      standingAuthorizationId: grant,
      standingAuthorizationVersion: 1,
    },
  });
  return { fence, grant, action, claim: await started(harness, action, fence) };
};

const executingAction = async (harness: FinancialHarness) => {
  const claimed = await claimedAction(harness);
  const committed = await commit(harness, commitInput(claimed.action, claimed.claim));
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  return claimed;
};

const pendingAction = (harness: FinancialHarness) =>
  storedAction(harness, { state: 'awaiting_approval', coverage: { kind: 'human_approval' } });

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

const attemptRows = (harness: FinancialHarness) =>
  harness.query('SELECT action_id, kind, ordinal FROM stendar_actions_attempts ORDER BY rowid');

const activeReservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY rowid",
    [actionId],
  );

const claimStatuses = async (harness: FinancialHarness) =>
  (await harness.query('SELECT status FROM stendar_actions_claims ORDER BY rowid')).map(
    (row) => row.status,
  );

const requestRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT id, action_id, requester_kind, requester_id, caller_request_id, state, attempt_id FROM stendar_actions_cancellation_requests ORDER BY rowid',
  );

const bindingRows = (harness: FinancialHarness) =>
  harness.query(
    "SELECT principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, target_kind, target_id, caller_request_id FROM stendar_actions_idempotency_bindings WHERE operation_id <> 'action.propose' ORDER BY rowid",
  );

const stopAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type IN ('action.cancellation.requested', 'action.withdrawn') ORDER BY ordinal",
  );

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const durableState = async (harness: FinancialHarness, actionId: string) => ({
  action: await actionRecord(harness, actionId),
  attempts: await attemptRows(harness),
  reservations: await activeReservations(harness, actionId),
  claims: await claimStatuses(harness),
  requests: await requestRows(harness),
  bindings: await bindingRows(harness),
  audits: await stopAudits(harness),
});

const recordAttemptForRequest = (
  harness: FinancialHarness,
  input: {
    readonly action: ActionRow;
    readonly requestId: CancellationRequest['id'];
    readonly generation: number;
  },
) =>
  harness.write((context) => {
    const attempt = recordCancellationAttempt(context, {
      access: harness.access,
      actionId: input.action.record.id,
      executionGeneration: input.generation,
      recordedAt: iso(financialStart),
    });
    if (attempt.kind !== 'recorded') throw new Error(`expected an attempt ${attempt.kind}`);
    const marked = markCancellationAttemptRecorded(context, {
      access: harness.access,
      requestId: input.requestId,
      attemptId: attempt.attempt.id,
      recordedAt: iso(financialStart),
    });
    if (marked.kind !== 'recorded') throw new Error(`expected a marked request ${marked.kind}`);
  });

afterEach(removeFinancialDatabases);

describe('action cancellation request transition', () => {
  it('stops a scheduled action with no attempt in one transition: cancelled with cancellation_requested, claim and reservation released, request stopped_before_attempt, binding and audit recorded', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);
      expect(await activeReservations(harness, action.record.id)).toHaveLength(1);
      expect(await claimStatuses(harness)).toStrictEqual(['active']);

      const result = await cancel(harness, stopInput(agent, action, 'cancel-key-1'));

      if (result.kind !== 'stopped') throw new Error(`expected a stopped action ${result.kind}`);
      expect(result.replayed).toBe(false);
      expect(result.request).toMatchObject({
        actionId: action.record.id,
        requesterKind: 'agent',
        requesterId: 'agent-1',
        state: 'stopped_before_attempt',
        attemptId: null,
      });
      expect(result.action.record).toMatchObject({
        state: 'cancelled',
        terminalCause: 'cancellation_requested',
      });
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'cancellation_requested',
      });
      expect(await storedTerminalCause(harness, action.record.id)).toBe('cancellation_requested');
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await claimStatuses(harness)).toStrictEqual(['released']);
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await requestRows(harness)).toStrictEqual([
        {
          id: result.request.id,
          action_id: action.record.id,
          requester_kind: 'agent',
          requester_id: 'agent-1',
          caller_request_id: 'caller-cancel-key-1',
          state: 'stopped_before_attempt',
          attempt_id: null,
        },
      ]);
      expect(await bindingRows(harness)).toStrictEqual([
        {
          principal_kind: 'agent',
          principal_id: 'agent-1',
          workspace_id: 'default',
          operation_id: 'action.cancel',
          operation_contract_digest: operationContractDigest,
          idempotency_key: 'cancel-key-1',
          intent_digest: intentDigestFor(action.record.id),
          target_kind: 'cancellation_request',
          target_id: result.request.id,
          caller_request_id: 'caller-cancel-key-1',
        },
      ]);
      const audits = await stopAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'action.cancellation.requested',
        actor_id: 'agent-1',
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: action.record.id,
        requestId: result.request.id,
        result: 'stopped',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'agent-1', subjectCredentialIds: [] },
      });
    });
  });

  it('lets a cancellation committed between startExecution and commitAttempt win: commitAttempt returns not_eligible and no attempt exists', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, claim } = await claimedAction(harness);
      await cancel(harness, stopInput(agent, action, 'cancel-key-1'));

      const result = await commit(harness, commitInput(action, claim));

      expect(result).toStrictEqual({ kind: 'not_eligible' });
      expect(await attemptRows(harness)).toStrictEqual([]);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({ state: 'cancelled' });
    });
  });

  it('records a cancellation after the submission attempt as a request awaiting_attempt and keeps the action executing with its reservation', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, grant } = await executingAction(harness);
      const before = await actionRecord(harness, action.record.id);

      const result = await cancel(harness, stopInput(agent, action, 'cancel-key-1'));

      if (result.kind !== 'requested') throw new Error(`expected a request ${result.kind}`);
      expect(result.replayed).toBe(false);
      expect(result.request).toMatchObject({ state: 'awaiting_attempt', attemptId: null });
      expect(result.action.record.state).toBe('executing');
      expect(await actionRecord(harness, action.record.id)).toStrictEqual(before);
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        { capacity_kind: 'standing_authorization', capacity_ref: grant, notional: '6', count: 1 },
      ]);
      expect((await requestRows(harness)).map((row) => row.state)).toStrictEqual([
        'awaiting_attempt',
      ]);
      expect(auditEvidence((await stopAudits(harness))[0])).toStrictEqual({
        actionId: action.record.id,
        requestId: result.request.id,
        result: 'requested',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'agent-1', subjectCredentialIds: [] },
      });
    });
  });

  it('returns unknown and writes nothing when an agent cancels an action another agent proposed', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);
      const before = await durableState(harness, action.record.id);

      const result = await cancel(harness, stopInput(otherAgent, action, 'cancel-key-1'));

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('accepts the human cancellation of an agent action and records the human as requester and actor', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);

      const result = await cancel(harness, stopInput(human, action, 'cancel-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        request: { requesterKind: 'human', requesterId: 'human-1' },
        action: { record: { state: 'cancelled', terminalCause: 'cancellation_requested' } },
      });
      expect((await bindingRows(harness))[0]).toMatchObject({
        principal_kind: 'human',
        principal_id: 'human-1',
      });
      expect((await stopAudits(harness))[0]).toMatchObject({ actor_id: 'human-1' });
    });
  });

  it.each(["scope_key = 'globaX'", 'sequence = 0', "sequence = 'x'", "event = 'x'"])(
    'cancels and withdraws a waiting action beside a stop changed to %s',
    async (change) => {
      await withFinancialDatabase(async (harness) => {
        const elsewhere: EmergencyScope = { kind: 'connector', bindingId: 'another-venue' };
        await grantHumanStop(harness, elsewhere);
        const { action } = await claimedAction(harness);
        const pending = await pendingAction(harness);
        const stopped = await stop(harness, emergencyStopInput(human, elsewhere, 'stop-key-1'));
        expect(stopped.kind).toBe('stopped');
        await damageStopFacts(harness, `UPDATE ${restrictionsTable} SET ${change}`, []);

        const cancelled = await cancel(harness, stopInput(agent, action, 'cancel-key-1'));
        const withdrawn = await withdraw(harness, stopInput(agent, pending, withdrawalKey));

        expect(cancelled.kind).toBe('stopped');
        expect(withdrawn.kind).toBe('withdrawn');
        for (const { record } of [action, pending]) {
          expect(await actionRecord(harness, record.id)).toMatchObject({ state: 'cancelled' });
          expect(await activeReservations(harness, record.id)).toStrictEqual([]);
        }
        expect(await claimStatuses(harness)).toStrictEqual(['released']);
      });
    },
  );

  it('returns unknown and writes nothing when the principal does not parse', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingAction(harness);
      const before = await durableState(harness, action.record.id);

      const cancelled = await cancel(harness, stopInput({ kind: 'anonymous' }, action, 'key-1'));
      const withdrawn = await withdraw(harness, stopInput({ kind: 'anonymous' }, action, 'key-2'));

      expect(cancelled).toStrictEqual({ kind: 'unknown' });
      expect(withdrawn).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('returns terminal and writes no request, binding, or audit for an action that already ended', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);
      await cancel(harness, stopInput(agent, action, 'cancel-key-1'));
      const before = await durableState(harness, action.record.id);

      const result = await cancel(harness, stopInput(agent, action, 'cancel-key-2'));

      expect(result).toMatchObject({
        kind: 'terminal',
        action: { record: { state: 'cancelled' } },
      });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('replays a repeated key as the same request with replayed true, writes no request, binding, or audit record, and reports the request current state', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action, fence } = await executingAction(harness);
      const input = stopInput(agent, action, 'cancel-key-1');
      const first = await cancel(harness, input);
      if (first.kind !== 'requested') throw new Error(`expected a request ${first.kind}`);
      const written = await durableState(harness, action.record.id);

      const replay = await cancel(harness, input);

      expect(replay).toMatchObject({
        kind: 'requested',
        replayed: true,
        request: { id: first.request.id, state: 'awaiting_attempt' },
        action: { record: { id: action.record.id, state: 'executing' } },
      });
      expect(await durableState(harness, action.record.id)).toStrictEqual(written);

      await recordAttemptForRequest(harness, {
        action,
        requestId: first.request.id,
        generation: fence.executionGeneration,
      });
      const afterAttempt = await durableState(harness, action.record.id);

      const laterReplay = await cancel(harness, input);

      expect(laterReplay).toMatchObject({
        kind: 'requested',
        replayed: true,
        request: { id: first.request.id, state: 'attempt_recorded' },
      });
      expect(afterAttempt.requests).toHaveLength(1);
      expect(afterAttempt.bindings).toHaveLength(1);
      expect(afterAttempt.audits).toHaveLength(1);
      expect(await durableState(harness, action.record.id)).toStrictEqual(afterAttempt);
    });
  });

  it('replays a repeated key for a stopped action as stopped with replayed true and writes nothing', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);
      const input = stopInput(agent, action, 'cancel-key-1');
      const first = await cancel(harness, input);
      if (first.kind !== 'stopped') throw new Error(`expected a stopped action ${first.kind}`);
      const written = await durableState(harness, action.record.id);

      const replay = await cancel(harness, input);

      expect(replay).toMatchObject({
        kind: 'stopped',
        replayed: true,
        request: { id: first.request.id, state: 'stopped_before_attempt' },
        action: { record: { state: 'cancelled', terminalCause: 'cancellation_requested' } },
      });
      expect(await durableState(harness, action.record.id)).toStrictEqual(written);
    });
  });

  it('returns idempotency-mismatch and writes nothing when a key is reused for another action', async () => {
    await withFinancialDatabase(async (harness) => {
      const first = await pendingAction(harness);
      const second = await pendingAction(harness);
      await cancel(harness, stopInput(agent, first, 'cancel-key-1'));
      const before = await durableState(harness, second.record.id);

      const result = await cancel(harness, stopInput(agent, second, 'cancel-key-1'));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness, second.record.id)).toStrictEqual(before);
      expect(before.action).toMatchObject({ state: 'awaiting_approval' });
    });
  });

  it('binds a second key to the open request as already_open, and a replay of that key returns requested', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await executingAction(harness);
      const first = await cancel(harness, stopInput(agent, action, 'cancel-key-1'));
      if (first.kind !== 'requested') throw new Error(`expected a request ${first.kind}`);

      const second = await cancel(harness, stopInput(agent, action, 'cancel-key-2'));
      const replay = await cancel(harness, stopInput(agent, action, 'cancel-key-2'));

      expect(second).toMatchObject({
        kind: 'already_open',
        replayed: false,
        request: { id: first.request.id, state: 'awaiting_attempt' },
      });
      expect(replay).toMatchObject({
        kind: 'requested',
        replayed: true,
        request: { id: first.request.id },
      });
      expect(await requestRows(harness)).toHaveLength(1);
      expect(
        (await bindingRows(harness)).map((row) => [row.idempotency_key, row.target_id]),
      ).toStrictEqual([
        ['cancel-key-1', first.request.id],
        ['cancel-key-2', first.request.id],
      ]);
      const audits = await stopAudits(harness);
      expect(audits.map(auditEvidence)).toMatchObject([
        { result: 'requested' },
        { result: 'already_open' },
      ]);
    });
  });

  it('stops a scheduled action with no attempt while trusted time is uncertain and records the checkpoint time', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await claimedAction(harness);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      setClock(harness, financialStart - 600_000, financialStart + 1_000);

      const result = await cancel(harness, stopInput(agent, action, 'cancel-key-1'));

      expect(result).toMatchObject({
        kind: 'stopped',
        request: { state: 'stopped_before_attempt', createdAt: iso(financialStart - 600_000) },
        action: { record: { state: 'cancelled', terminalCause: 'cancellation_requested' } },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await claimStatuses(harness)).toStrictEqual(['released']);
    });
  });

  it.each([
    {
      participant: 'transitionAction',
      trigger:
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    },
    {
      participant: 'releaseReservations',
      trigger:
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_authority_reservations WHEN NEW.status = 'released' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
    },
  ])(
    'leaves no request, no binding, and the action unchanged with its claim and reservation when a storage fault hits $participant',
    async ({ trigger }) => {
      await withFinancialDatabase(async (harness) => {
        const { action } = await claimedAction(harness);
        await harness.execute(trigger);
        const before = await durableState(harness, action.record.id);

        const result = await attemptCancellation(harness, stopInput(agent, action, 'cancel-key-1'));

        if (result._tag !== 'Failure') throw new Error('expected the cancellation to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expect(before.action).toMatchObject({ state: 'scheduled' });
        expect(before.reservations).toHaveLength(1);
        expect(before.requests).toStrictEqual([]);
        expect(before.bindings).toStrictEqual([]);
        expect(await durableState(harness, action.record.id)).toStrictEqual(before);
      });
    },
  );
});

describe('creator withdrawal transition', () => {
  it('returns not_withdrawable and writes nothing for an executing action', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await executingAction(harness);
      const before = await durableState(harness, action.record.id);

      const result = await withdraw(harness, stopInput(agent, action, withdrawalKey));

      expect(result).toMatchObject({
        kind: 'not_withdrawable',
        action: { record: { state: 'executing' } },
      });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('returns unknown and writes nothing when the human withdraws an agent proposal it did not create', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingAction(harness);
      const before = await durableState(harness, action.record.id);

      const result = await withdraw(harness, stopInput(human, action, withdrawalKey));

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });

  it('replays a repeated withdrawal key as withdrawn with replayed true and writes no binding or audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const action = await pendingAction(harness);
      const input = stopInput(agent, action, withdrawalKey);
      await withdraw(harness, input);
      const written = await durableState(harness, action.record.id);

      const replay = await withdraw(harness, input);

      expect(replay).toMatchObject({
        kind: 'withdrawn',
        replayed: true,
        action: { record: { id: action.record.id, state: 'cancelled' } },
      });
      expect(written.bindings).toHaveLength(1);
      expect(written.audits).toHaveLength(1);
      expect(await durableState(harness, action.record.id)).toStrictEqual(written);
    });
  });

  it('returns idempotency-mismatch when a cancellation key is repeated under a changed operation contract digest', async () => {
    await withFinancialDatabase(async (harness) => {
      const { action } = await executingAction(harness);
      await cancel(harness, stopInput(agent, action, 'shared-key'));
      const before = await durableState(harness, action.record.id);

      const result = await cancel(harness, {
        ...stopInput(agent, action, 'shared-key'),
        operationContractDigest: 'e'.repeat(64),
      });

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await durableState(harness, action.record.id)).toStrictEqual(before);
    });
  });
});

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

interface DecisionHarness {
  readonly financial: FinancialHarness;
  readonly programs: ProposalDecisionPrograms;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly nextRequestId: () => string;
}

const issueAgentCredential = (financial: FinancialHarness) =>
  financial.write((context) => {
    const issued = createCredentialOwner({
      access: financial.access,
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
    return issued.credential.id;
  });

const withDecisions = <A>(run: (harness: DecisionHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of [
        AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
        ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
        ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        financial.access.execute(context, definition.createStatement);
      }
      commitEnrollmentGlobalRoute(context, {
        access: financial.access,
        choice: 'global',
        humanId: enrolledHuman,
        attemptId: 'cancellation-route',
      });
    });
    const agentCredential = await issueAgentCredential(financial);
    const credentialedAgent = NonHumanCredentialPrincipalContextSchema.parse({
      kind: 'non-human-credential',
      principalId: 'agent-1',
      principalKind: 'agent',
      credentialId: agentCredential,
      expiresAt: iso(financialStart + day),
      revocationVersion: 1,
      workspaceId: 'default',
      scopes: ['actions:propose'],
    });
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const admission = yield* acquireAuthenticationAdmissionController();
          const identity = createIdentityOwner({
            resource: financial.resource,
            access: financial.access,
            derivation,
            clock: financial.clock,
            admission,
          });
          yield* commitEnrolledPassphrase({
            resource: financial.resource,
            access: financial.access,
            derivation,
            humanId: enrolledHuman,
            secret,
          });
          const sessions = yield* acquireHumanSessions({
            resource: financial.resource,
            access: financial.access,
            verifyPassphrase: identity.verifyPassphrase,
            clock: financial.clock,
            admissionEpoch: { epoch: 1, instanceId: runtime },
            permittedScopes: ['audit:read'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const { privateKey, publicKey } = generateKeyPairSync('ed25519');
          const begun = yield* sessions.beginAuthentication({
            humanId: enrolledHuman,
            clientPublicKey: rawPublicKey(publicKey),
          });
          if (begun.kind !== 'challenge') throw new Error(`expected authentication ${begun.kind}`);
          const authenticated = yield* sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: begun.challengeId,
                challenge: begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          });
          if (authenticated.kind !== 'authenticated') {
            throw new Error(`expected a session ${authenticated.kind}`);
          }
          let requestNumber = 0;
          return yield* Effect.promise(() =>
            run({
              financial,
              programs: makeProposalDecision({
                resource: financial.resource,
                access: financial.access,
                clock: financial.clock,
                sessions,
              }),
              session: authenticated.session,
              privateKey,
              agent: credentialedAgent,
              nextRequestId: () => {
                requestNumber += 1;
                return `cancellation-decision-${String(requestNumber)}`;
              },
            }),
          );
        }),
      ),
    );
  });

const routedProposal = async (harness: DecisionHarness): Promise<ActionRow> => {
  const { financial } = harness;
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(financial))(harness.agent, () => ({
      kind: 'plan',
      draft: draft(planValidUntil),
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const result = await Effect.runPromise(
    makeProposalAcceptance({
      ...dependencies(financial),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).acceptProposal({
      principal: harness.agent,
      body: {
        planId: stored.plan.id,
        planDigest: stored.plan.digest,
        idempotencyKey: 'proposal-key-1',
        callerRequestId: 'caller-proposal-key-1',
        explanation: null,
        operationContractDigest: 'e'.repeat(64),
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal routed for approval');
  }
  return result.action;
};

const materialFor = async (
  harness: DecisionHarness,
  action: ActionRow,
): Promise<Readonly<Record<string, number>>> => {
  const rows = await harness.financial.query(
    'SELECT material_digest, assignment_version, decision_epoch, human_authority_epoch FROM stendar_authority_proposal_assignments WHERE action_id = ? AND status = ?',
    [action.record.id, 'active'],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected an active assignment');
  return proposalDecisionChallengeMaterial({
    actionId: action.record.id,
    actionVersion: action.record.version,
    planDigest: action.record.planDigest,
    materialDigest: String(row.material_digest),
    assignmentVersion: Number(row.assignment_version),
    decisionEpoch: Number(row.decision_epoch),
    humanAuthorityEpoch: Number(row.human_authority_epoch),
  });
};

const proofFor = (
  harness: DecisionHarness,
  material: Readonly<Record<string, number>>,
): SessionProof => {
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
  });
  const fields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: harness.nextRequestId(),
    clientTimestamp: iso(financialStart),
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), harness.privateKey) };
};

interface SignedChallenge {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly signature: Uint8Array;
}

const challengeFor = async (
  harness: DecisionHarness,
  action: ActionRow,
): Promise<SignedChallenge> => {
  const material = await materialFor(harness, action);
  const begun = await Effect.runPromise(
    harness.programs.beginProposalDecision({
      principal: human,
      actionId: action.record.id,
      sessionId: harness.session.sessionId,
      proof: proofFor(harness, material),
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
  return {
    challengeId: begun.challengeId,
    challenge: begun.challenge,
    signature: signBytes(
      decisionChallengeSigningBytes({
        challengeId: begun.challengeId,
        challenge: begun.challenge,
        operation: PROPOSAL_DECISION_DECIDE_OPERATION,
        materialVersions: material,
        humanId: harness.session.humanId,
        admissionEpoch: harness.session.admissionEpoch,
        runtimeInstanceId: harness.session.runtimeInstanceId,
      }),
      harness.privateKey,
    ),
  };
};

const approve = (harness: DecisionHarness, action: ActionRow, signed: SignedChallenge) =>
  Effect.runPromise(
    harness.programs.decideProposal({
      principal: human,
      actionId: action.record.id,
      expectedActionVersion: action.record.version,
      expectedPlanDigest: action.record.planDigest,
      expectedAssignmentVersion: 1,
      outcome: 'approved_once',
      pinPolicyRevision: false,
      approvalValidity: null,
      sessionId: harness.session.sessionId,
      ...signed,
    }),
  );

const assignmentStatuses = (harness: DecisionHarness, action: ActionRow) =>
  harness.financial.query(
    'SELECT assignment_version, status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
    [action.record.id],
  );

const decisionCount = async (harness: DecisionHarness) =>
  Number(
    (
      await harness.financial.query(
        'SELECT COUNT(*) AS count FROM stendar_authority_proposal_decisions',
      )
    )[0]?.count,
  );

describe('creator withdrawal of a routed proposal', () => {
  it('ends an awaiting_approval proposal cancelled with requester_withdrawn, invalidates its assignment, and records the binding and audit', async () => {
    await withDecisions(async (harness) => {
      const action = await routedProposal(harness);
      expect(await assignmentStatuses(harness, action)).toStrictEqual([
        { assignment_version: 1, status: 'active' },
      ]);

      const result = await withdraw(
        harness.financial,
        stopInput(harness.agent, action, withdrawalKey),
      );

      expect(result).toMatchObject({
        kind: 'withdrawn',
        replayed: false,
        action: { record: { state: 'cancelled', terminalCause: 'requester_withdrawn' } },
      });
      expect(await actionRecord(harness.financial, action.record.id)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'requester_withdrawn',
      });
      expect(await storedTerminalCause(harness.financial, action.record.id)).toBe(
        'requester_withdrawn',
      );
      expect(await assignmentStatuses(harness, action)).toStrictEqual([
        { assignment_version: 1, status: 'invalidated' },
      ]);
      expect(await bindingRows(harness.financial)).toStrictEqual([
        {
          principal_kind: 'agent',
          principal_id: 'agent-1',
          workspace_id: 'default',
          operation_id: 'action.withdraw',
          operation_contract_digest: operationContractDigest,
          idempotency_key: withdrawalKey,
          intent_digest: intentDigestFor(action.record.id),
          target_kind: 'action',
          target_id: action.record.id,
          caller_request_id: `caller-${withdrawalKey}`,
        },
      ]);
      const audits = await stopAudits(harness.financial);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'action.withdrawn',
        actor_id: 'agent-1',
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: action.record.id,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'agent-1', subjectCredentialIds: [] },
      });
    });
  });

  it('returns unknown and writes nothing when another agent withdraws the proposal', async () => {
    await withDecisions(async (harness) => {
      const action = await routedProposal(harness);
      const before = await durableState(harness.financial, action.record.id);

      const result = await withdraw(
        harness.financial,
        stopInput(otherAgent, action, withdrawalKey),
      );

      expect(result).toStrictEqual({ kind: 'unknown' });
      expect(await durableState(harness.financial, action.record.id)).toStrictEqual(before);
      expect(await assignmentStatuses(harness, action)).toStrictEqual([
        { assignment_version: 1, status: 'active' },
      ]);
    });
  });

  it('serializes withdrawal before a decision: the later decision returns action_stale and records no decision', async () => {
    await withDecisions(async (harness) => {
      const action = await routedProposal(harness);
      const signed = await challengeFor(harness, action);
      await withdraw(harness.financial, stopInput(harness.agent, action, withdrawalKey));

      const result = await approve(harness, action, signed);

      expect(result).toMatchObject({
        kind: 'action_stale',
        action: { record: { state: 'cancelled', terminalCause: 'requester_withdrawn' } },
      });
      expect(await decisionCount(harness)).toBe(0);
    });
  });

  it('withdraws a proposal approved into scheduled while no submission attempt exists', async () => {
    await withDecisions(async (harness) => {
      const action = await routedProposal(harness);
      const decided = await approve(harness, action, await challengeFor(harness, action));
      expect(await actionRecord(harness.financial, action.record.id)).toMatchObject({
        state: 'scheduled',
      });
      expect(decided.kind).toBe('decided');

      const result = await withdraw(
        harness.financial,
        stopInput(harness.agent, action, withdrawalKey),
      );

      expect(result).toMatchObject({
        kind: 'withdrawn',
        replayed: false,
        action: { record: { state: 'cancelled', terminalCause: 'requester_withdrawn' } },
      });
      expect(await activeReservations(harness.financial, action.record.id)).toStrictEqual([]);
    });
  });
});
