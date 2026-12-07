import { createHash, sign } from 'node:crypto';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
} from '@stendar/control/authority/proposals';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  CHALLENGE_BEGIN_METHOD,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
} from '@stendar/control/identity/sessions/assembly';
import {
  decideControlChange,
  invokeOperation,
  invokeSecret,
  pinnedClient,
  recordOf,
  textField,
  type authenticateHuman,
  type DaemonEndpoints,
} from './composition-harness.js';

export const M3_AGENT_SCOPES = [
  'exchange:plan',
  'actions:propose',
  'actions:read',
  'actions:cancel',
  'standing-authorizations:read',
  'books:read',
];

export const venueBindingId = 'verification-venue';

const limitBuy = {
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1.05',
  timeInForce: 'good_til_cancelled',
  completion: { kind: 'exact', quantity: '10' },
  bindingId: venueBindingId,
  executionPosture: 'verification_fixture',
};

export type Human = Awaited<ReturnType<typeof authenticateHuman>>;

export const createIssuance = (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  scopes: readonly string[],
) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    {
      idempotencyKey: `idem-${label}`,
      callerRequestId: `caller-${label}`,
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: label,
        scopes: [...scopes],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    `create-${label}`,
    { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
  );

export const issueAgent = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  scopes: readonly string[],
) => {
  const created = await createIssuance(daemon, human, label, scopes);
  const decided = await decideControlChange(daemon, human, created, 'accepted', label);
  const credentialId = textField(recordOf(decided)?.output, 'credentialId');
  const revealed = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.issuance-secret.reveal',
    { credentialId },
    `reveal-${label}`,
  );
  return {
    decided,
    credentialId,
    credentialSecret: textField(recordOf(revealed)?.output, 'secret'),
  };
};

export const agentClient = (daemon: DaemonEndpoints, credentialSecret: string) =>
  pinnedClient(daemon, { kind: 'non-human-credential', secret: credentialSecret });

export const planAndPropose = async (
  daemon: DaemonEndpoints,
  credentialSecret: string,
  label: string,
) => {
  const planned = await invokeSecret(daemon, credentialSecret, 'exchange.plan', limitBuy);
  const plan = recordOf(recordOf(planned)?.output);
  if (plan?.kind !== 'planned') throw new Error(`expected a plan ${JSON.stringify(planned)}`);
  const idempotencyKey = `propose-${label}`;
  const proposed = await invokeSecret(
    daemon,
    credentialSecret,
    'action.propose',
    {
      idempotencyKey,
      callerRequestId: `caller-${label}`,
      planId: textField(plan, 'planId'),
      planDigest: textField(plan, 'planDigest'),
    },
    { idempotencyKey, requestId: `caller-${label}` },
  );
  const output = recordOf(recordOf(proposed)?.output);
  return {
    proposed,
    idempotencyKey,
    actionId: textField(output?.action, 'id'),
    version: numberField(output?.version, 'value'),
  };
};

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

export const numberField = (value: unknown, field: string): number => {
  const fieldValue = recordOf(value)?.[field];
  if (typeof fieldValue !== 'number')
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  return fieldValue;
};

export const beginProposalDecision = async (
  daemon: DaemonEndpoints,
  human: Human,
  actionId: string,
) => {
  const listed = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.proposal-assignments.list',
    {},
    `list-proposals-${actionId}`,
  );
  const proposals = recordOf(recordOf(listed)?.output)?.proposals;
  const entries: readonly unknown[] = Array.isArray(proposals) ? proposals : [];
  const proposal = entries.find((entry) => recordOf(entry)?.actionId === actionId);
  if (proposal === undefined)
    throw new Error(`expected an assigned proposal ${JSON.stringify(listed)}`);
  const material = proposalDecisionChallengeMaterial({
    actionId,
    actionVersion: numberField(proposal, 'actionVersion'),
    planDigest: textField(proposal, 'planDigest'),
    materialDigest: textField(proposal, 'materialDigest'),
    assignmentVersion: numberField(proposal, 'assignmentVersion'),
    decisionEpoch: numberField(proposal, 'decisionEpoch'),
    humanAuthorityEpoch: numberField(proposal, 'humanAuthorityEpoch'),
  });
  const proofFields = {
    runtimeInstanceId: human.session.runtimeInstanceId,
    sessionId: human.session.sessionId,
    use: { kind: 'method' as const, methodId: CHALLENGE_BEGIN_METHOD },
    payloadDigest: createHash('sha256')
      .update(
        canonicalJsonBytes({
          materialVersions: material,
          operation: PROPOSAL_DECISION_DECIDE_OPERATION,
        }),
      )
      .digest('hex'),
    requestId: `proposal-proof-${actionId}`,
    clientTimestamp: new Date().toISOString(),
  };
  const begun = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.proposal-decision.begin',
    {
      actionId,
      sessionId: human.session.sessionId,
      proof: {
        ...proofFields,
        signature: base64url(sign(null, sessionProofSigningBytes(proofFields), human.privateKey)),
      },
    },
    `begin-proposal-${actionId}`,
  );
  const challenge = recordOf(recordOf(begun)?.output);
  if (challenge?.kind !== 'begun')
    throw new Error(`expected a begun decision ${JSON.stringify(begun)}`);
  return { material, challenge };
};

export const approveProposal = async (daemon: DaemonEndpoints, human: Human, actionId: string) => {
  const { material, challenge } = await beginProposalDecision(daemon, human, actionId);
  const expected = recordOf(challenge.expected);
  const challengeId = textField(challenge, 'challengeId');
  const challengeBytes = textField(challenge, 'challenge');
  return invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.proposal-decision.approve',
    {
      actionId,
      expectedActionVersion: numberField(expected, 'actionVersion'),
      expectedPlanDigest: textField(expected, 'planDigest'),
      expectedAssignmentVersion: numberField(expected, 'assignmentVersion'),
      pinPolicyRevision: false,
      approvalValidity: null,
      sessionId: human.session.sessionId,
      challengeId,
      challenge: challengeBytes,
      signature: base64url(
        sign(
          null,
          decisionChallengeSigningBytes({
            challengeId,
            challenge: new Uint8Array(Buffer.from(challengeBytes, 'hex')),
            operation: PROPOSAL_DECISION_DECIDE_OPERATION,
            materialVersions: material,
            humanId: human.humanId,
            admissionEpoch: human.admissionEpoch,
            runtimeInstanceId: human.session.runtimeInstanceId,
          }),
          human.privateKey,
        ),
      ),
    },
    `decide-proposal-${actionId}`,
  );
};
