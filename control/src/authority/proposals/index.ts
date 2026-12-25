import { Data } from 'effect';
import { z } from 'zod';
import {
  DecisionMaterialSchema,
  PROPOSAL_DECISION_OUTCOMES,
  type DecisionMaterial,
  type ProposalDecisionOutcome,
} from '../../contracts/decision-material.js';
import { decisionPromptShape, type SessionMethodClass } from '../../contracts/domain-envelopes.js';
import { canonicalJsonSha256, type EffectFacts } from '../../contracts/index.js';
import { humanId, type HumanId } from '../../identity/index.js';
import type { AgentCardApprovalsState } from '../approval-settings/index.js';
import type {
  MessagingChannelId,
  MessagingReferenceChannelKind,
  MessagingReferenceId,
  PairedPhoneName,
} from '../messaging/index.js';
import type { RouteFallback } from '../index.js';

export const PROPOSAL_ASSIGNMENTS_LIST_OPERATION = 'authority.proposal-assignments.list' as const;
export const PROPOSAL_DECISION_APPROVE_OPERATION = 'authority.proposal-decision.approve' as const;
export const PROPOSAL_DECISION_DECLINE_OPERATION = 'authority.proposal-decision.decline' as const;

export const PROPOSAL_DECISION_BEGIN_OPERATION = 'authority.proposal-decision.begin' as const;
export const PROPOSAL_DECISION_DECIDE_OPERATION = 'authority.proposal-decision.decide' as const;
export const PROPOSAL_ROUTING_RETRY_OPERATION = 'authority.proposal-routing.retry' as const;

export { PROPOSAL_DECISION_OUTCOMES, type ProposalDecisionOutcome };

export const PROPOSAL_APPROVALS = ['offered', 'emergency_stop', 'unavailable'] as const;
export type ProposalApproval = (typeof PROPOSAL_APPROVALS)[number];

export type ProposalApprovalDeadline =
  | { readonly approvalValidUntil: string; readonly approvalNoExpiry: false }
  | { readonly approvalValidUntil: null; readonly approvalNoExpiry: true };

export const PROPOSAL_DECISION_PROOF_KINDS = [
  'session',
  'messaging',
  'paired_device',
] as const satisfies readonly ProposalDecisionProof['kind'][];

export type ProposalDecisionProof =
  | {
      readonly kind: 'session';
      readonly sessionId: string;
      readonly methodClass: SessionMethodClass;
    }
  | {
      readonly kind: 'messaging';
      readonly messagingChannelId: MessagingChannelId;
      readonly channelKind: MessagingReferenceChannelKind;
      readonly referenceId: MessagingReferenceId;
      readonly methodClass: 'messaging-activation';
    }
  | {
      readonly kind: 'paired_device';
      readonly messagingChannelId: MessagingChannelId;
      readonly phoneName: PairedPhoneName;
      readonly passkeyCredentialId: string | null;
      readonly methodClass: 'paired-device';
    }
  | {
      readonly kind: 'agent_app_card';
      readonly credentialId: string;
      readonly host: AgentAppHost;
      readonly methodClass: 'agent-app-card';
    };

export const ACTIONS_APPROVE_ON_CARD_SCOPE = 'actions:approve-on-card' as const;

export const holdsCardScope = (scopes: readonly string[]): boolean =>
  scopes.includes(ACTIONS_APPROVE_ON_CARD_SCOPE);

export type ApprovalRouteChannelKind =
  | { readonly channelKind: 'telegram' }
  | { readonly channelKind: 'paired-phone'; readonly passkeyRegistered: boolean };

export type ApprovalRouteChannel = {
  readonly state: string;
  readonly conflict?: { readonly kind: string };
  readonly decisionSettings: { readonly kind: string } | null;
} & ApprovalRouteChannelKind;

const canConfirmApproval = (channel: ApprovalRouteChannel, relayEnabled: boolean): boolean =>
  channel.channelKind === 'telegram' || (relayEnabled && channel.passkeyRegistered);

export const NO_OFF_HOST_APPROVAL_ROUTE_NOTICE =
  'No off-host approval route. Decide waiting proposals at the terminal before they expire. To approve away from the terminal, set up a watched client with `sudo stendar mcp setup <client> --for-user <agent-user> --watched --ssh <agent-user>@<host>`, connect Telegram with `stendar messaging telegram connect` and allow approvals there with `stendar messaging telegram decisions --mode approve-and-reject --cap <usd>`, or pair a phone with `stendar relay pair`, register a passkey on it, and allow approvals with `stendar relay devices decisions <channelId> --mode approve-and-reject --cap <usd>`.';

export type OffHostApprovalRoute = 'present' | 'none' | 'unknown';

export const offHostApprovalRoute = (input: {
  readonly agentCards: readonly AgentCardApprovalsState[];
  readonly channels: readonly ApprovalRouteChannel[];
  readonly relayEnabled: boolean;
}): OffHostApprovalRoute => {
  if (
    input.agentCards.includes('on') ||
    input.channels.some(
      (channel) =>
        channel.state === 'active' &&
        channel.conflict?.kind !== 'detected' &&
        channel.decisionSettings?.kind === 'approve_and_reject' &&
        canConfirmApproval(channel, input.relayEnabled),
    )
  ) {
    return 'present';
  }
  return input.agentCards.includes('unknown') ? 'unknown' : 'none';
};

export const CARD_ANSWERS = ['approve', 'reject'] as const;

export type CardAnswer = (typeof CARD_ANSWERS)[number];

export const CARD_APPROVE_OFFERS = ['offered', 'above_cap'] as const;

export type CardApproveOffer = (typeof CARD_APPROVE_OFFERS)[number];

export const CARD_DECIDED_OUTCOMES = ['approved_once', 'rejected'] as const;

export type CardDecidedOutcome = (typeof CARD_DECIDED_OUTCOMES)[number];

export const CARD_ANSWER_REFUSALS = [
  'above_cap',
  'not_asking',
  'stale',
  'emergency_stop',
  'policy_denied',
] as const;

export type CardAnswerRefusal = (typeof CARD_ANSWER_REFUSALS)[number];

export interface AgentAppHost {
  readonly name: string;
  readonly version: string;
}

export const AGENT_APP_HOST_TEXT_LIMIT = 128;

export const AgentAppHostSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(AGENT_APP_HOST_TEXT_LIMIT)
      .regex(/^[^\u0000-\u001f\u007f]+$/u),
    version: z
      .string()
      .min(1)
      .max(AGENT_APP_HOST_TEXT_LIMIT)
      .regex(/^[^\u0000-\u001f\u007f]+$/u),
  })
  .strict();

export type ProposalDecision = {
  readonly actionId: string;
  readonly actionVersion: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanId: HumanId;
  readonly proof: ProposalDecisionProof;
  readonly recordedAt: string;
} & (
  | ({
      readonly outcome: 'approved_once';
      readonly pinnedPolicyRevision: number | null;
    } & ProposalApprovalDeadline)
  | { readonly outcome: Exclude<ProposalDecisionOutcome, 'approved_once'> }
);

export const PROPOSAL_ASSIGNMENT_CAUSES = [
  'proposal_accepted',
  'retry_routing',
  'coverage_reroute',
] as const;

export const PROPOSAL_ASSIGNMENT_STATUSES = ['active', 'invalidated', 'consumed'] as const;

export type ProposalAssignmentCause = (typeof PROPOSAL_ASSIGNMENT_CAUSES)[number];
export type ProposalAssignmentStatus = (typeof PROPOSAL_ASSIGNMENT_STATUSES)[number];

export type ApprovalClaim = Pick<
  EffectFacts,
  'accountId' | 'bindingId' | 'effectType' | 'workspaceId'
>;

export type ApprovalClaims = readonly [ApprovalClaim, ...ApprovalClaim[]];

export const approvalClaimsFor = (facts: EffectFacts): ApprovalClaims => [
  {
    accountId: facts.accountId,
    bindingId: facts.bindingId,
    effectType: facts.effectType,
    workspaceId: facts.workspaceId,
  },
];

export interface ProposalRoute {
  readonly selectorKey: string;
  readonly revision: number;
  readonly humanId: HumanId;
  readonly epoch: number;
  readonly fallback: RouteFallback;
}

export type ProposalRouteResolution =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'match'; readonly route: ProposalRoute };

const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const ProposalAssignmentSchema = z
  .object({
    actionId: z.string().regex(/^act_[0-9a-f]{32}$/u),
    assignmentVersion: positiveInteger,
    actionVersion: positiveInteger,
    decisionEpoch: positiveInteger,
    selectorKey: z.string().min(1),
    routeRevision: positiveInteger,
    assignedHumanId: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value))
      .transform((value) => humanId(value)),
    cause: z.enum(PROPOSAL_ASSIGNMENT_CAUSES),
    status: z.enum(PROPOSAL_ASSIGNMENT_STATUSES),
    assignedAt: z.iso.datetime({ precision: 3 }),
  })
  .strict()
  .refine((assignment) => assignment.decisionEpoch === assignment.assignmentVersion);

export type ProposalAssignment = z.infer<typeof ProposalAssignmentSchema>;

export class ProposalAssignmentConflict extends Data.TaggedError('ProposalAssignmentConflict')<{
  readonly actionId: string;
}> {}

export class ProposalAssignmentStale extends Data.TaggedError('ProposalAssignmentStale')<{
  readonly actionId: string;
  readonly assignmentVersion: number;
}> {}

export { DecisionMaterialSchema, type DecisionMaterial };

export const decisionMaterialDigest = (material: DecisionMaterial): string =>
  canonicalJsonSha256(material);

export interface DecisionMaterialSource {
  readonly effectType: string;
  readonly envelope: Readonly<Record<string, unknown>>;
  readonly effectFacts: EffectFacts;
  readonly preview: unknown;
  readonly validUntil: string;
}

export type DecisionMaterialBuilder = (source: DecisionMaterialSource) => DecisionMaterial;

export interface ProposalDecisionChallengeSource {
  readonly actionId: string;
  readonly actionVersion: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanAuthorityEpoch: number;
}

const sha256Digest = /^[0-9a-f]{64}$/u;
const proposalActionId = /^act_[0-9a-f]{32}$/u;

export const proposalDecisionChallengeMaterial = (
  source: ProposalDecisionChallengeSource,
): Readonly<Record<string, number>> => {
  if (
    !sha256Digest.test(source.planDigest) ||
    !sha256Digest.test(source.materialDigest) ||
    !proposalActionId.test(source.actionId)
  ) {
    throw new TypeError('invalid proposal decision challenge material');
  }
  const digest = Buffer.from(
    canonicalJsonSha256({ planDigest: source.planDigest, materialDigest: source.materialDigest }),
    'hex',
  );
  const actionBytes = Buffer.from(source.actionId.slice('act_'.length), 'hex');
  const material: Record<string, number> = {
    actionVersion: source.actionVersion,
    assignmentVersion: source.assignmentVersion,
    decisionEpoch: source.decisionEpoch,
    authorityEpoch: source.humanAuthorityEpoch,
  };
  for (let index = 0; index < 8; index += 1) {
    material[`d${index}`] = digest.readUInt32BE(index * 4);
  }
  for (let index = 0; index < 4; index += 1) {
    material[`a${index}`] = actionBytes.readUInt32BE(index * 4);
  }
  return material;
};

export const ProposalDecisionPromptSchema = z
  .object({
    ...decisionPromptShape,
    revision: z.literal('proposal-decision-prompt.v1'),
    kind: z.literal('decision-prompt'),
    authorityRequested: z.literal('financial_authority'),
    approval: z.enum(PROPOSAL_APPROVALS),
    allowedDecisions: z.union([
      z.tuple([z.literal('approved_once'), z.literal('changes_requested'), z.literal('rejected')]),
      z.tuple([z.literal('changes_requested'), z.literal('rejected')]),
    ]),
    material: DecisionMaterialSchema,
  })
  .strict()
  .refine(
    (prompt) =>
      (prompt.approval === 'offered') === (prompt.allowedDecisions[0] === 'approved_once') &&
      prompt.requestKind === prompt.material.effectType &&
      prompt.disclosureDigest === decisionMaterialDigest(prompt.material),
  );

export type ProposalDecisionPrompt = z.infer<typeof ProposalDecisionPromptSchema>;

export interface ProposalDecisionPromptAction {
  readonly id: string;
  readonly version: number;
  readonly planDigest: string;
  readonly requester: { readonly kind: 'human' | 'agent' | 'automation'; readonly id: string };
}

export const proposalDecisionPrompt = (input: {
  readonly action: ProposalDecisionPromptAction;
  readonly assignment: ProposalAssignment;
  readonly material: DecisionMaterial;
  readonly approval: ProposalApproval;
  readonly planValidUntil: string;
  readonly challengeExpiresAt: string;
}): ProposalDecisionPrompt =>
  ProposalDecisionPromptSchema.parse({
    revision: 'proposal-decision-prompt.v1',
    kind: 'decision-prompt',
    requestId: input.action.id,
    requestKind: input.material.effectType,
    requestVersion: input.action.version,
    actor: { kind: input.action.requester.kind, id: input.action.requester.id },
    route: {
      selectorKey: input.assignment.selectorKey,
      routeRevision: input.assignment.routeRevision,
      assignedHumanId: input.assignment.assignedHumanId,
      assignmentVersion: input.assignment.assignmentVersion,
    },
    expiresAt: input.planValidUntil,
    challengeExpiresAt: input.challengeExpiresAt,
    disclosureDigest: decisionMaterialDigest(input.material),
    revisionDigest: input.action.planDigest,
    consequences: input.material.consequences,
    authorityRequested: 'financial_authority',
    approval: input.approval,
    allowedDecisions: PROPOSAL_DECISION_OUTCOMES.filter(
      (outcome) => input.approval === 'offered' || outcome !== 'approved_once',
    ),
    material: input.material,
  });
