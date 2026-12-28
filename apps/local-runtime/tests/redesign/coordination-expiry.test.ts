import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionAttempt, ActionCoverage, StoredPlan } from '@stendar/control/actions';
import {
  createActionRecord,
  listAttemptsForAction,
  setRestartHold,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import type { ApprovalValidity } from '@stendar/control/authority/approval-settings';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import { PROPOSAL_DECISION_TABLE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import { capacityTotals } from '@stendar/control/authority/reservations/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
  type StandingAuthorizationDocument,
  type StandingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type HumanSessionPrincipalContext,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import { makeOutcomeRecording } from '@stendar/control/coordination/outcome-recording';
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
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangePlanDigestV2,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const secret = 'abcdefghijklmno';
const runtime = 'runtime-expiry';
const workerInstance = 'worker-instance-1';
const bindingId = 'verification-venue';
const posture = 'verification_fixture';
const planValidity = 900_000;

const limitBuy = (input: {
  readonly quantity: string;
  readonly limitPrice: string;
  readonly feeBound: string;
}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'default',
    accountId: 'venue-account-1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: input.quantity,
    orderType: 'limit',
    limitPrice: input.limitPrice,
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: input.feeBound,
    feeRate: null,
    completion: { kind: 'exact', quantity: input.quantity },
    executionBinding: {
      bindingId,
      revision: 1,
      capabilityDigest: 'ab'.repeat(32),
      connectorId: null,
    },
    executionPosture: posture,
    requiredRecoveryStrength: 'conclusive_lookup',
    validUntil: iso(financialStart + planValidity),
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });

const fourAtOne = limitBuy({ quantity: '4', limitPrice: '1', feeBound: '0' });

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const derivation: PassphraseDerivationResource = {
  derive: ({ normalizedSecret, salt }) =>
    Effect.succeed({
      kind: 'derived',
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

interface ExpiryHarness {
  readonly financial: FinancialHarness;
  readonly fence: Fence;
  readonly decisions: ProposalDecisionPrograms;
  readonly session: HumanSession;
  readonly privateKey: KeyObject;
  readonly human: HumanSessionPrincipalContext;
  readonly agent: NonHumanCredentialPrincipalContext;
  readonly advance: (milliseconds: number) => void;
  readonly nextRequestId: () => string;
}

const dependencies = (financial: FinancialHarness) => ({
  resource: financial.resource,
  access: financial.access,
  clock: financial.clock,
});

const lifecycleAccess = (financial: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    financial.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: financial.access.execute,
});

const prepareWorld = async (financial: FinancialHarness): Promise<Fence> => {
  await financial.write((context) => {
    for (const definition of [
      ...BOOKS_PERSISTENCE_DEFINITIONS,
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
      attemptId: 'expiry-route',
    });
  });
  return financial.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(financial),
      instanceId: workerInstance,
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(financial),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  }));
};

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

const humanPrincipal = (sessionId: string): HumanSessionPrincipalContext =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-1',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: runtime,
    sessionId,
    authenticatedAt: iso(financialStart),
    authorityEpoch: 1,
    workspaceId: 'default',
    scopes: [],
  });

const withExpiry = <A>(run: (harness: ExpiryHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    const fence = await prepareWorld(financial);
    const agent = NonHumanCredentialPrincipalContextSchema.parse({
      kind: 'non-human-credential',
      principalId: 'agent-1',
      principalKind: 'agent',
      credentialId: await issueAgentCredential(financial),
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
              fence,
              decisions: makeProposalDecision({ ...dependencies(financial), sessions }),
              session: authenticated.session,
              privateKey,
              human: humanPrincipal(authenticated.session.sessionId),
              agent,
              advance: (milliseconds) => {
                financial.readings.wallClockMilliseconds += milliseconds;
                financial.readings.monotonicMilliseconds += milliseconds;
              },
              nextRequestId: () => {
                requestNumber += 1;
                return `expiry-request-${String(requestNumber)}`;
              },
            }),
          );
        }),
      ),
    );
  });

const storePlan = async (harness: ExpiryHarness, envelope: ExchangeEnvelopeV2) => {
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness.financial))(harness.agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope,
        digest: exchangePlanDigestV2(envelope),
        effectFacts: exchangeEffectFactsV2(envelope),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: envelope.validUntil,
      },
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  return stored.plan;
};

const routedProposal = async (
  harness: ExpiryHarness,
  key = 'proposal-key-1',
  envelope: ExchangeEnvelopeV2 = fourAtOne,
) => {
  const plan = await storePlan(harness, envelope);
  const result = await Effect.runPromise(
    makeProposalAcceptance({
      ...dependencies(harness.financial),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).acceptProposal({
      principal: harness.agent,
      body: {
        planId: plan.id,
        planDigest: plan.digest,
        idempotencyKey: key,
        callerRequestId: `caller-${key}`,
        explanation: null,
        operationContractDigest: 'e'.repeat(64),
      },
    }),
  );
  if (result.kind !== 'accepted' || result.action.record.state !== 'awaiting_approval') {
    throw new Error('expected a proposal routed for approval');
  }
  return { action: result.action, plan };
};

const challengeMaterial = async (harness: ExpiryHarness, action: ActionRow) => {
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

const approve = async (
  harness: ExpiryHarness,
  action: ActionRow,
  approvalValidity: ApprovalValidity,
): Promise<ActionRow> => {
  const material = await challengeMaterial(harness, action);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: PROPOSAL_DECISION_DECIDE_OPERATION,
  });
  const proofFields = {
    runtimeInstanceId: harness.session.runtimeInstanceId,
    sessionId: harness.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256').update(payload).digest('hex'),
    requestId: harness.nextRequestId(),
    clientTimestamp: iso(harness.financial.readings.wallClockMilliseconds),
  };
  const begun = await Effect.runPromise(
    harness.decisions.beginProposalDecision({
      principal: harness.human,
      actionId: action.record.id,
      sessionId: harness.session.sessionId,
      proof: {
        ...proofFields,
        signature: signBytes(sessionProofSigningBytes(proofFields), harness.privateKey),
      },
    }),
  );
  if (begun.kind !== 'begun') throw new Error(`expected a begun decision ${begun.kind}`);
  const decided = await Effect.runPromise(
    harness.decisions.decideProposal({
      principal: harness.human,
      actionId: action.record.id,
      expectedActionVersion: action.record.version,
      expectedPlanDigest: action.record.planDigest,
      expectedAssignmentVersion: 1,
      outcome: 'approved_once',
      pinPolicyRevision: false,
      approvalValidity,
      sessionId: harness.session.sessionId,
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
    }),
  );
  if (decided.kind !== 'decided' || decided.action.record.state !== 'scheduled') {
    throw new Error(`expected a scheduled approval ${decided.kind}`);
  }
  return decided.action;
};

type GrantUncertainty =
  | { readonly kind: 'none' }
  | { readonly kind: 'bounded'; readonly notional: string; readonly graceMilliseconds: number };

const grantDocument = (uncertainty: GrantUncertainty): StandingAuthorizationDocument =>
  StandingAuthorizationDocumentSchema.parse({
    subject: { principalKind: 'agent', principalId: 'agent-1' },
    workspaceId: 'default',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['venue-account-1'] },
    instruments: { kind: 'list', values: ['VTK-USD'] },
    sides: { kind: 'any' },
    executionPostures: { kind: 'list', values: [posture] },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount: '10' },
    rollingNotional: { kind: 'bounded', amount: '10', windowMilliseconds: day },
    rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty,
  });

const createGrant = async (harness: ExpiryHarness, uncertainty: GrantUncertainty) => {
  const requestId = controlChangeRequestId(`ccr_${'1'.repeat(32)}`);
  await harness.financial.write((context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: () => undefined,
      access: harness.financial.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: requestId,
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'financial_authority',
        proposal: { kind: 'create_standing_authorization', document: grantDocument(uncertainty) },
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
  const rows = await harness.financial.query(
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

const scheduledUnderGrant = async (
  harness: ExpiryHarness,
  grant: string,
): Promise<{ readonly action: ActionRow; readonly plan: StoredPlan }> => {
  const plan = await storePlan(harness, fourAtOne);
  const action = await harness.financial.write((context) =>
    createActionRecord(context, {
      access: harness.financial.access,
      plan,
      principal: harness.agent,
      callerRequestId: 'caller-scheduled',
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: grantCoverage(grant),
      },
      recordedAt: iso(harness.financial.readings.wallClockMilliseconds),
    }),
  );
  return { action, plan };
};

const startReserved = async (harness: ExpiryHarness, action: ActionRow) => {
  const start = await Effect.runPromise(
    makeExecutionStart({
      ...dependencies(harness.financial),
      materialBuilders: {},
      runtimeInstanceId: runtime,
    }).startExecution({
      actionId: action.record.id,
      admissionEpoch: harness.fence.admissionEpoch,
      executionGeneration: harness.fence.executionGeneration,
      instanceId: workerInstance,
    }),
  );
  if (start.kind !== 'reserved') throw new Error(`expected a reserved start ${start.kind}`);
  return start;
};

const uncertainUnderGrant = async (
  harness: ExpiryHarness,
  grant: string,
): Promise<{ readonly action: ActionRow; readonly attempt: ActionAttempt }> => {
  const { action: scheduled } = await scheduledUnderGrant(harness, grant);
  const start = await startReserved(harness, scheduled);
  const committed = await Effect.runPromise(
    makeCommitment(dependencies(harness.financial)).commitAttempt({
      actionId: scheduled.record.id,
      claim: start.claim,
      bindingId,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  const outcome = await Effect.runPromise(
    makeOutcomeRecording({
      ...dependencies(harness.financial),
      ports: [
        {
          effectType: 'exchange',
          bindingId,
          prepare: () => Effect.die(new Error('expiry tests never prepare')),
          submit: () => Effect.die(new Error('expiry tests never submit')),
          cancel: () => Effect.die(new Error('expiry tests never cancel')),
          lookup: () => Effect.die(new Error('expiry tests never look up')),
          observe: () => Effect.die(new Error('expiry tests never observe')),
          interpret: (plan, evidence) =>
            interpretExchangeEvidence({
              plan,
              envelope: ExchangeEnvelopeV2Schema.parse(plan.envelope),
              evidence,
              facts: { ordering: 'source_sequence', maximumFillsPerOrder: 10 },
            }),
        },
      ],
    }).commitOutcome({
      actionId: scheduled.record.id,
      attemptId: committed.attempt.id,
      evidence: [],
      uncertain: true,
      executionGeneration: harness.fence.executionGeneration,
    }),
  );
  if (outcome.kind !== 'recorded' || outcome.action.record.state !== 'reconciliation_required') {
    throw new Error(`expected an uncertain outcome ${outcome.kind}`);
  }
  return { action: outcome.action, attempt: committed.attempt };
};

const attemptsOf = (harness: ExpiryHarness, action: ActionRow) =>
  Effect.runPromise(
    harness.financial.resource.read((context) =>
      Effect.sync(() =>
        listAttemptsForAction(context, {
          access: harness.financial.access,
          actionId: action.record.id,
        }),
      ),
    ),
  );

const expireOnce = (harness: ExpiryHarness) =>
  Effect.runPromise(makeExpiry(dependencies(harness.financial)).expireOnce());

const actionState = async (harness: ExpiryHarness, action: ActionRow) => {
  const rows = await harness.financial.query(
    'SELECT version, state, terminal_cause FROM stendar_actions_records WHERE id = ?',
    [action.record.id],
  );
  return rows[0];
};

const assignmentStatuses = async (harness: ExpiryHarness, action: ActionRow) =>
  (
    await harness.financial.query(
      'SELECT status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
      [action.record.id],
    )
  ).map((row) => row.status);

const reservationStatuses = async (harness: ExpiryHarness, action: ActionRow) =>
  (
    await harness.financial.query(
      'SELECT status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
      [action.record.id],
    )
  ).map((row) => row.status);

const claimStatuses = async (harness: ExpiryHarness, action: ActionRow) =>
  (
    await harness.financial.query(
      'SELECT status FROM stendar_actions_claims WHERE action_id = ? ORDER BY claimed_at',
      [action.record.id],
    )
  ).map((row) => row.status);

const auditsOf = async (harness: ExpiryHarness, eventType: string) =>
  (
    await harness.financial.query(
      'SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map(({ evidence_json: evidence, ...row }) => ({
    ...row,
    evidence: JSON.parse(String(evidence)) as unknown,
  }));

const durableState = async (harness: ExpiryHarness) => ({
  actions: await harness.financial.query(
    'SELECT id, version, state, terminal_cause, updated_at FROM stendar_actions_records ORDER BY id',
  ),
  claims: await harness.financial.query(
    'SELECT action_id, status, released_at FROM stendar_actions_claims ORDER BY action_id',
  ),
  reservations: await harness.financial.query(
    'SELECT action_id, status, allowance_applied, resolved_at FROM stendar_authority_reservations ORDER BY rowid',
  ),
  assignments: await harness.financial.query(
    'SELECT action_id, assignment_version, status, resolved_at FROM stendar_authority_proposal_assignments ORDER BY action_id, assignment_version',
  ),
  audits: await harness.financial.query(
    'SELECT ordinal, event_type FROM stendar_audit_records ORDER BY ordinal',
  ),
});

const markClockUncertain = (harness: ExpiryHarness) =>
  harness.financial.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [
      harness.financial.readings.wallClockMilliseconds,
      harness.financial.readings.monotonicMilliseconds,
      'previous-boot-epoch',
      'trusted',
      harness.financial.readings.wallClockMilliseconds,
    ],
  );

const nothingExpired = { kind: 'completed', expired: 0, allowancesApplied: 0 } as const;
const oneExpired = { kind: 'completed', expired: 1, allowancesApplied: 0 } as const;

afterEach(removeFinancialDatabases);

describe('attempt read', () => {
  it('lists the one submission attempt of an uncertain action and no attempt for an action that never started', async () => {
    await withExpiry(async (harness) => {
      const { action: unstarted } = await routedProposal(harness);
      const grant = await createGrant(harness, { kind: 'none' });
      const uncertain = await uncertainUnderGrant(harness, grant);

      expect(await attemptsOf(harness, uncertain.action)).toStrictEqual([uncertain.attempt]);
      expect(await attemptsOf(harness, unstarted)).toStrictEqual([]);
    });
  });
});

describe('plan expiry', () => {
  it('ends an awaiting_approval action as plan_stale with plan_expired once its plan validUntil is reached, invalidating its assignment with one kernel action.expired audit record', async () => {
    await withExpiry(async (harness) => {
      const { action } = await routedProposal(harness);
      harness.advance(planValidity - 1);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await actionState(harness, action)).toMatchObject({ state: 'awaiting_approval' });

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toStrictEqual({
        version: 2,
        state: 'plan_stale',
        terminal_cause: 'plan_expired',
      });
      expect(await assignmentStatuses(harness, action)).toStrictEqual(['invalidated']);
      expect(await auditsOf(harness, 'action.expired')).toStrictEqual([
        {
          scope: 'default',
          event_type: 'action.expired',
          actor_id: 'kernel',
          recorded_at: iso(financialStart + planValidity),
          evidence: {
            actionId: action.record.id,
            state: 'plan_stale',
            terminalCause: 'plan_expired',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('ends an action as plan_stale once its plan validUntil is reached when that time is written with a non-UTC offset, and not one millisecond before', async () => {
    await withExpiry(async (harness) => {
      const twoHours = 7_200_000;
      const { action } = await routedProposal(harness, 'proposal-key-offset', {
        ...fourAtOne,
        validUntil: iso(financialStart + planValidity + twoHours).replace('Z', '+02:00'),
      });
      harness.advance(planValidity - 1);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await actionState(harness, action)).toMatchObject({ state: 'awaiting_approval' });

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({
        state: 'plan_stale',
        terminal_cause: 'plan_expired',
      });
    });
  });

  it('ends an action as plan_stale once its plan validUntil is reached when that time carries a +15:00 offset, and not one millisecond before', async () => {
    await withExpiry(async (harness) => {
      const fifteenHours = 54_000_000;
      const { action } = await routedProposal(harness, 'proposal-key-far-offset', {
        ...fourAtOne,
        validUntil: iso(financialStart + planValidity + fifteenHours).replace('Z', '+15:00'),
      });
      harness.advance(planValidity - 1);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({ state: 'plan_stale' });
    });
  });

  it('ends an action as plan_stale at the millisecond its plan validUntil names when that time has more than three fractional digits', async () => {
    await withExpiry(async (harness) => {
      const { action } = await routedProposal(harness, 'proposal-key-fine-time', {
        ...fourAtOne,
        validUntil: iso(financialStart + planValidity).replace('.000Z', '.0005Z'),
      });
      harness.advance(planValidity - 1);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({ state: 'plan_stale' });
    });
  });

  it('ends a claimed scheduled action holding reservations as plan_stale with plan_expired and releases its claim and every reservation in the same write', async () => {
    await withExpiry(async (harness) => {
      const grant = await createGrant(harness, { kind: 'none' });
      const { action } = await scheduledUnderGrant(harness, grant);
      await startReserved(harness, action);
      expect(await claimStatuses(harness, action)).toStrictEqual(['active']);
      expect(await reservationStatuses(harness, action)).toStrictEqual(['active']);
      harness.advance(planValidity);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({
        state: 'plan_stale',
        terminal_cause: 'plan_expired',
      });
      expect(await claimStatuses(harness, action)).toStrictEqual(['released']);
      expect(await reservationStatuses(harness, action)).toStrictEqual(['released']);
    });
  });
});

describe('approval expiry', () => {
  it('cancels a scheduled action with approval_expired at the instant its stored approval expiry names when that time carries a +15:00 offset, and not one millisecond before', async () => {
    await withExpiry(async (harness) => {
      const fifteenHours = 54_000_000;
      const { action: routed } = await routedProposal(harness);
      const action = await approve(harness, routed, { kind: 'milliseconds', milliseconds: 60_000 });
      await harness.financial.execute(
        'UPDATE stendar_actions_records SET approval_valid_until = ? WHERE id = ?',
        [iso(financialStart + 60_000 + fifteenHours).replace('Z', '+15:00'), action.record.id],
      );
      harness.advance(59_999);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({
        state: 'cancelled',
        terminal_cause: 'approval_expired',
      });
    });
  });

  it('cancels a scheduled action approved for 60,000 milliseconds with approval_expired at 60,000 milliseconds and not one millisecond before', async () => {
    await withExpiry(async (harness) => {
      const { action: routed } = await routedProposal(harness);
      const action = await approve(harness, routed, { kind: 'milliseconds', milliseconds: 60_000 });
      harness.advance(59_999);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await actionState(harness, action)).toMatchObject({ state: 'scheduled' });

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toStrictEqual({
        version: 3,
        state: 'cancelled',
        terminal_cause: 'approval_expired',
      });
      expect(await auditsOf(harness, 'action.expired')).toStrictEqual([
        {
          scope: 'default',
          event_type: 'action.expired',
          actor_id: 'kernel',
          recorded_at: iso(financialStart + 60_000),
          evidence: {
            actionId: action.record.id,
            state: 'cancelled',
            terminalCause: 'approval_expired',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('cancels a scheduled action whose approval lost its validity on the next pass, long before its plan expires, and its audit record names the missing validity', async () => {
    await withExpiry(async (harness) => {
      const { action: routed } = await routedProposal(harness);
      const action = await approve(harness, routed, { kind: 'no_expiry' });
      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      await harness.financial.execute(
        'UPDATE stendar_actions_records SET approval_no_expiry = 0 WHERE id = ?',
        [action.record.id],
      );

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toStrictEqual({
        version: 3,
        state: 'cancelled',
        terminal_cause: 'approval_expired',
      });
      expect(await auditsOf(harness, 'action.expired')).toMatchObject([
        {
          evidence: {
            actionId: action.record.id,
            state: 'cancelled',
            terminalCause: 'approval_expired',
            blocker: { code: 'APPROVAL_VALIDITY_MISSING' },
          },
        },
      ]);
      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
    });
  });

  it('never expires a no_expiry approval while its plan remains valid', async () => {
    await withExpiry(async (harness) => {
      const { action: routed } = await routedProposal(harness);
      const action = await approve(harness, routed, { kind: 'no_expiry' });
      harness.advance(planValidity - 1);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await actionState(harness, action)).toMatchObject({
        state: 'scheduled',
        terminal_cause: null,
      });
    });
  });
});

const grantTotals = (harness: ExpiryHarness, grant: StandingAuthorizationId) =>
  Effect.runPromise(
    harness.financial.resource.read((context) =>
      Effect.sync(() =>
        capacityTotals(context, {
          access: harness.financial.access,
          capacity: { kind: 'standing_authorization', ref: grant },
          windowMilliseconds: day,
          now: harness.financial.readings.wallClockMilliseconds,
        }),
      ),
    ),
  );

const allowanceFlags = async (harness: ExpiryHarness, action: ActionRow) =>
  (
    await harness.financial.query(
      'SELECT notional, status, allowance_applied FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
      [action.record.id],
    )
  ).map((row) => ({ ...row }));

describe('uncertainty allowance', () => {
  it('applies a bounded 5 allowance with a 60,000 millisecond grace to an uncertain action holding a 4 reservation 60,000 milliseconds after its attempt and not before, dropping the grant notional by 4 while still counting the order, with one audit record', async () => {
    await withExpiry(async (harness) => {
      const grant = await createGrant(harness, {
        kind: 'bounded',
        notional: '5',
        graceMilliseconds: 60_000,
      });
      const { action, attempt } = await uncertainUnderGrant(harness, grant);
      expect(attempt.createdAt).toBe(iso(financialStart));
      expect(await allowanceFlags(harness, action)).toStrictEqual([
        { notional: '4', status: 'active', allowance_applied: 0 },
      ]);
      expect(await grantTotals(harness, grant)).toStrictEqual({ notional: '4', count: 1 });
      harness.advance(59_999);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await allowanceFlags(harness, action)).toStrictEqual([
        { notional: '4', status: 'active', allowance_applied: 0 },
      ]);

      harness.advance(1);

      expect(await expireOnce(harness)).toStrictEqual({
        kind: 'completed',
        expired: 0,
        allowancesApplied: 1,
      });
      expect(await allowanceFlags(harness, action)).toStrictEqual([
        { notional: '4', status: 'active', allowance_applied: 1 },
      ]);
      expect(await grantTotals(harness, grant)).toStrictEqual({ notional: '0', count: 1 });
      expect(await actionState(harness, action)).toMatchObject({
        state: 'reconciliation_required',
      });
      expect(await auditsOf(harness, 'authority.uncertainty-allowance.applied')).toStrictEqual([
        {
          scope: 'default',
          event_type: 'authority.uncertainty-allowance.applied',
          actor_id: 'kernel',
          recorded_at: iso(financialStart + 60_000),
          evidence: {
            actionId: action.record.id,
            standingAuthorizationId: grant,
            notional: '4',
            executionPosture: posture,
            stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
          },
        },
      ]);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await auditsOf(harness, 'authority.uncertainty-allowance.applied')).toHaveLength(1);
    });
  });

  it('never applies an allowance under a grant whose uncertainty is none, however long the action stays uncertain', async () => {
    await withExpiry(async (harness) => {
      const grant = await createGrant(harness, { kind: 'none' });
      const { action } = await uncertainUnderGrant(harness, grant);
      harness.advance(day);

      expect(await expireOnce(harness)).toStrictEqual(nothingExpired);
      expect(await allowanceFlags(harness, action)).toStrictEqual([
        { notional: '4', status: 'active', allowance_applied: 0 },
      ]);
      expect(await auditsOf(harness, 'authority.uncertainty-allowance.applied')).toStrictEqual([]);
    });
  });
});

describe('expiry guards', () => {
  it('a pending action that is not yet due, whose stored plan no longer parses apart from its expiry time, does not stop the pass from expiring a due action', async () => {
    await withExpiry(async (harness) => {
      const { action: due } = await routedProposal(harness, 'proposal-key-due');
      const { action: later } = await routedProposal(harness, 'proposal-key-later', {
        ...fourAtOne,
        validUntil: iso(financialStart + 2 * planValidity),
      });
      await harness.financial.execute(
        "UPDATE stendar_actions_plans SET created_at = 'unreadable' WHERE id = ?",
        [later.record.planId],
      );
      harness.advance(planValidity);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, due)).toMatchObject({ state: 'plan_stale' });
      expect(await actionState(harness, later)).toMatchObject({ state: 'awaiting_approval' });
    });
  });

  it('reads no more from the database when proposals that are not yet due wait for a decision', async () => {
    await withExpiry(async (harness) => {
      const rowsOfOnePass = async () => {
        let rows = 0;
        const { access, ...rest } = dependencies(harness.financial);
        const counting = {
          ...access,
          queryRows: (...query: Parameters<typeof access.queryRows>) => {
            const found = access.queryRows(...query);
            rows += found.length;
            return found;
          },
        };
        expect(
          await Effect.runPromise(makeExpiry({ ...rest, access: counting }).expireOnce()),
        ).toStrictEqual(nothingExpired);
        return rows;
      };
      await rowsOfOnePass();
      const withoutProposals = await rowsOfOnePass();
      await routedProposal(harness, 'proposal-key-first');
      await routedProposal(harness, 'proposal-key-second');

      expect(await rowsOfOnePass()).toBe(withoutProposals);
    });
  });

  it('still ends an expired plan as plan_stale while the restart hold is set, because expiry ends work and never advances it', async () => {
    await withExpiry(async (harness) => {
      const { action } = await routedProposal(harness);
      const held = await harness.financial.write((context) =>
        setRestartHold(context, {
          access: harness.financial.access,
          held: true,
          expectedVersion: 0,
          humanId: enrolledHuman,
          recordedAt: iso(financialStart),
          appendAudit: () => undefined,
        }),
      );
      expect(held).toMatchObject({ kind: 'set', hold: { held: true } });
      harness.advance(planValidity);

      expect(await expireOnce(harness)).toStrictEqual(oneExpired);
      expect(await actionState(harness, action)).toMatchObject({
        state: 'plan_stale',
        terminal_cause: 'plan_expired',
      });
    });
  });

  it('returns clock_uncertain and changes nothing while time is uncertain, even when the wall clock is past every plan deadline', async () => {
    await withExpiry(async (harness) => {
      await routedProposal(harness);
      const grant = await createGrant(harness, { kind: 'none' });
      const { action: scheduled } = await scheduledUnderGrant(harness, grant);
      await startReserved(harness, scheduled);
      harness.advance(planValidity);
      await markClockUncertain(harness);
      const before = await durableState(harness);

      expect(await expireOnce(harness)).toStrictEqual({ kind: 'clock_uncertain' });
      expect(await durableState(harness)).toStrictEqual(before);
    });
  });
});

const auditFault =
  "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END";

const attemptExpiry = (harness: ExpiryHarness) =>
  Effect.runPromise(Effect.result(makeExpiry(dependencies(harness.financial)).expireOnce()));

describe('expiry atomicity', () => {
  it('leaves the action, its claim, its reservations, and its assignment unchanged after a storage fault at the audit append of an expiry, and expires them once the fault clears', async () => {
    await withExpiry(async (harness) => {
      const { action: routed } = await routedProposal(harness);
      const grant = await createGrant(harness, { kind: 'none' });
      const { action: scheduled } = await scheduledUnderGrant(harness, grant);
      await startReserved(harness, scheduled);
      harness.advance(planValidity);
      await harness.financial.execute(auditFault);
      const before = await durableState(harness);

      const failed = await attemptExpiry(harness);

      if (failed._tag !== 'Failure') throw new Error('expected the expiry to fail');
      expect(failed.failure).toBeInstanceOf(StorageTransactionError);
      expect(await durableState(harness)).toStrictEqual(before);
      expect(await assignmentStatuses(harness, routed)).toStrictEqual(['active']);
      expect(await claimStatuses(harness, scheduled)).toStrictEqual(['active']);
      expect(await reservationStatuses(harness, scheduled)).toStrictEqual(['active']);

      await harness.financial.execute('DROP TRIGGER inject_storage_fault');

      expect(await expireOnce(harness)).toStrictEqual({
        kind: 'completed',
        expired: 2,
        allowancesApplied: 0,
      });
    });
  });

  it('leaves the reservation outside the allowance after a storage fault at the audit append of an allowance', async () => {
    await withExpiry(async (harness) => {
      const grant = await createGrant(harness, {
        kind: 'bounded',
        notional: '5',
        graceMilliseconds: 60_000,
      });
      const { action } = await uncertainUnderGrant(harness, grant);
      harness.advance(60_000);
      await harness.financial.execute(auditFault);

      const failed = await attemptExpiry(harness);

      if (failed._tag !== 'Failure') throw new Error('expected the allowance to fail');
      expect(failed.failure).toBeInstanceOf(StorageTransactionError);
      expect(await allowanceFlags(harness, action)).toStrictEqual([
        { notional: '4', status: 'active', allowance_applied: 0 },
      ]);
      expect(await grantTotals(harness, grant)).toStrictEqual({ notional: '4', count: 1 });
    });
  });
});
