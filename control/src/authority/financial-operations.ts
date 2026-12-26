import { Buffer } from 'node:buffer';
import { Effect } from 'effect';
import { z } from 'zod';
import { makeOperationRegistry, requireGrantEvidence } from '../contracts/assembly.js';
import { DecimalSchema, canonicalJsonSha256 } from '../contracts/index.js';
import { signedCursors } from '../contracts/signed-cursor.js';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  verifiedPrincipalId,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  kindsWithShape,
  reversedBy,
  reversedBySelf,
  type OperationGrantEvidence,
  type ResultShapes,
} from '../contracts/operation-contract.js';
import {
  humanId,
  IDENTITY_ID_MAXIMUM_CHARACTERS,
  IDENTITY_ID_PATTERN,
  type HumanId,
} from '../identity/index.js';
import { readableAmong, type AttemptedRead } from '../resources/index.js';
import { ClockUncertaintyReportSchema, type ClockUncertaintyReport } from '../lifecycle/index.js';
import type { SessionProof } from '../identity/sessions/assembly.js';
import {
  AGENT_CARD_APPROVALS_LIST_OPERATION,
  AGENT_CARD_APPROVALS_SET_OPERATION,
  AgentCardApprovalsListedSchema,
  AgentCardApprovalsListInputSchema,
  AgentCardApprovalsSetInputSchema,
  AgentCardApprovalsSetResultSchema,
  type AgentCardApprovalsCarriedFrom,
  type AgentCardApprovalsEntry,
  type AgentCardApprovalsListed,
  type AgentCardApprovalsListInput,
  type AgentCardApprovalsRequest,
  type AgentCardApprovalsSetResult,
  ApprovalSettingValueSchema,
  ApprovalValiditySchema,
  CARD_APPROVAL_CAP_READ_OPERATION,
  CARD_APPROVAL_CAP_SET_OPERATION,
  CardApprovalCapSchema,
  CardApprovalCapSettingSchema,
  type CardApprovalCap,
  type CardApprovalCapSetting,
  EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS,
  type ApprovalSettingValue,
  type ApprovalValidity,
  APPROVAL_SETTINGS_READ_OPERATION,
  APPROVAL_SETTINGS_SET_OPERATION,
} from './approval-settings/index.js';
import {
  EmergencyCapabilitySchema,
  EmergencyGrantRevokeOutputSchema,
  EmergencyRestrictionIdSchema,
  EmergencyScopeKeySchema,
  EmergencyResumeOutputSchema,
  EmergencyScopeSchema,
  EmergencySelfStopOutputSchema,
  EmergencyStopOutputSchema,
  MAXIMUM_LISTED_CANCELLED_ACTIONS,
  emergencyScopeKey,
  type EmergencyCapability,
  type EmergencyNewStopReason,
  type EmergencyScope,
  type EmergencySelfScope,
  type StoredEmergencyScope,
} from './emergency/index.js';
import { PolicyRevisionDocumentWireSchema, type PolicyControlReference } from './policy/index.js';
import type {
  OfferedProposalAssignment,
  createProposalAssignmentReader,
} from './proposals/assembly.js';
import {
  ACTIONS_APPROVE_ON_CARD_SCOPE,
  AgentAppHostSchema,
  CARD_ANSWER_REFUSALS,
  CARD_ANSWERS,
  CARD_APPROVE_OFFERS,
  CARD_DECIDED_OUTCOMES,
  type CardAnswerRefusal,
  type CardDecidedOutcome,
  DecisionMaterialSchema,
  PROPOSAL_DECISION_BEGIN_OPERATION,
  PROPOSAL_APPROVALS,
  type AgentAppHost,
  type CardAnswer,
  type CardApproveOffer,
  type DecisionMaterial,
  PROPOSAL_ROUTING_RETRY_OPERATION,
  ProposalDecisionPromptSchema,
  type ProposalDecisionOutcome,
  type ProposalDecisionPrompt,
  PROPOSAL_ASSIGNMENTS_LIST_OPERATION,
  PROPOSAL_DECISION_APPROVE_OPERATION,
  PROPOSAL_DECISION_DECLINE_OPERATION,
} from './proposals/index.js';
import {
  decisionChallengeFromHex,
  HexDecisionChallengeSchema,
  hexDecisionChallenge,
} from './decisions/index.js';
import type { PolicyRevisionContent } from './policy/assembly.js';
import type {
  StandingAuthorizationListPage,
  StandingAuthorizationPageRequest,
} from './standing-authorizations/assembly.js';
import {
  StandingAuthorizationDocumentWireSchema,
  standingAuthorizationId,
  type StandingAuthorizationId,
  STANDING_AUTHORIZATION_LIST_OPERATION,
  STANDING_AUTHORIZATION_REVOKE_OPERATION,
} from './standing-authorizations/index.js';
import {
  EMERGENCY_LIST_OPERATION,
  EMERGENCY_SELF_STOP_ENABLE_OPERATION,
  EMERGENCY_SELF_STOP_DISABLE_OPERATION,
  EMERGENCY_GRANT_REVOKE_OPERATION,
  POLICY_READ_OPERATION,
} from './index.js';

const PROPOSAL_DECISION_DECLINE_OUTCOMES = [
  'changes_requested',
  'rejected',
] as const satisfies readonly Exclude<ProposalDecisionOutcome, 'approved_once'>[];

const listDefaultLimit = 50;
const listMaximumLimit = 100;
const outputByteBudget = 65_536;
const cursorCharacters = 1_024;
const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];
const token = z.string().min(1).max(256);
const humanIdInput = z.string().max(IDENTITY_ID_MAXIMUM_CHARACTERS).regex(IDENTITY_ID_PATTERN);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().min(1).max(64);
const encodedBytes = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/u);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const actionId = z.string().regex(/^act_[0-9a-f]{32}$/u);
const actionState = z.string().regex(/^[a-z][a-z_]{0,63}$/u);
const policyControlKinds = {
  policy_rule: 'policy_rule',
  default_decision: 'default_decision',
  raise_limit: 'raise_limit',
  standing_authorization: 'standing_authorization',
} as const satisfies { readonly [Kind in PolicyControlReference['kind']]: Kind };

const sessionProofSchema = z
  .object({
    runtimeInstanceId: token,
    sessionId: token,
    use: z
      .object({
        kind: z.literal('method'),
        methodId: token,
      })
      .strict(),
    payloadDigest: digest,
    requestId: token,
    clientTimestamp: timestamp,
    signature: encodedBytes,
  })
  .strict();

const promptSchema = z.object(ProposalDecisionPromptSchema.shape).strict();

const actionShape = {
  actionId,
  version: positiveInteger,
  state: actionState,
};

const actionStaleSchema = z.object({ kind: z.literal('action_stale'), ...actionShape }).strict();

const pageInput = z
  .object({
    cursor: z.string().min(1).max(cursorCharacters).optional(),
    limit: z.number().int().min(1).max(listMaximumLimit).optional(),
  })
  .strict();
const nextCursorSchema = z.string().min(1).max(cursorCharacters).nullable();

const bareKinds = <const Kinds extends readonly [string, ...string[]]>(kinds: Kinds) =>
  z.object({ kind: z.enum(kinds) }).strict();

const PROPOSAL_BEGIN_SHAPES: ResultShapes<ProposalDecisionBeginResult, 'action', 'begun'> = {
  begun: 'begun',
  unknown: 'bare',
  unreadable: 'bare',
  forbidden: 'bare',
  authentication_required: 'bare',
  challenge_limit: 'bare',
  challenge_capacity: 'bare',
  clock_uncertain: 'bare',
  material_changed: 'bare',
  assignment_stale: 'bare',
  action_stale: 'with-action',
  emergency_stop: 'with-action',
};

const accessFor = (operationId: string, presence: 'none' | 'fresh-human-presence') => ({
  audience: 'human' as const,
  principalClass: 'human-session' as const,
  requiredScopes: [] as string[],
  presence,
  disclosureProfile: `${operationId}.result`,
  sizeBounds: { inputBytes: 16_384, outputBytes: outputByteBudget },
});

const immediateLifecycle = (freshness: 'observed-at' | 'not-applicable') => ({
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness:
    freshness === 'observed-at'
      ? { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const }
      : { kind: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: invocationRejectionCodes,
});

const pagedLifecycle = {
  ...immediateLifecycle('observed-at'),
  pagination: {
    kind: 'opaque-cursor' as const,
    scopedToPrincipal: true as const,
    expiring: true as const,
  },
};

const contractBase = <Input, Output>(
  operationId: string,
  description: string,
  input: z.ZodType<Input>,
  output: z.ZodType<Output>,
  sharedEnvelopeRevisions: readonly string[],
  contractVersion = 1,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.authority',
  contractVersion,
  description,
  input,
  output,
  sharedEnvelopeRevisions: [...sharedEnvelopeRevisions],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  capabilityFamily: 'authority',
});

export const proposalDecisionBeginContract = {
  ...contractBase(
    PROPOSAL_DECISION_BEGIN_OPERATION,
    'Begin a human decision challenge for the assigned proposal',
    z
      .object({
        actionId,
        sessionId: token,
        proof: sessionProofSchema,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('begun'),
          challengeId: token,
          challenge: HexDecisionChallengeSchema,
          expiresAt: timestamp,
          prompt: promptSchema.nullable(),
          expected: z
            .object({
              actionVersion: positiveInteger,
              planDigest: digest,
              assignmentVersion: positiveInteger,
            })
            .strict(),
        })
        .strict(),
      bareKinds(kindsWithShape(PROPOSAL_BEGIN_SHAPES, 'bare')),
      z
        .object({
          kind: z.enum(kindsWithShape(PROPOSAL_BEGIN_SHAPES, 'with-action')),
          ...actionShape,
        })
        .strict(),
    ]),
    ['operation-reference.v1', 'proposal-decision-prompt.v1'],
    2,
  ),
  resultOutcomes: outcomesByKind({
    begun: 'succeeded' as const,
    emergency_stop: 'refused' as const,
    unknown: 'refused' as const,
    unreadable: 'refused' as const,
    forbidden: 'refused' as const,
    authentication_required: 'refused' as const,
    challenge_limit: 'refused' as const,
    challenge_capacity: 'refused' as const,
    clock_uncertain: 'refused' as const,
    material_changed: 'refused' as const,
    assignment_stale: 'refused' as const,
    action_stale: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(PROPOSAL_DECISION_BEGIN_OPERATION, 'fresh-human-presence'),
  lifecycle: immediateLifecycle('not-applicable'),
};

const PROPOSAL_DECISION_APPROVE_OUTCOMES = [
  'approved_once',
] as const satisfies readonly ProposalDecisionOutcome[];

const proposalDecisionOutputFor = <const Outcome extends ProposalDecisionOutcome>(
  outcomes: readonly [Outcome, ...Outcome[]],
) =>
  z.union([
    z
      .object({
        kind: z.literal('decided'),
        outcome: z.enum(outcomes),
        ...actionShape,
      })
      .strict(),
    bareKinds([
      'unknown',
      'unreadable',
      'forbidden',
      'assignment_stale',
      'challenge_expired',
      'authentication_required',
      'clock_uncertain',
    ]),
    actionStaleSchema,
    z
      .object({
        kind: z.literal('policy_denied'),
        revision: positiveInteger,
        ruleName: z.string().min(1).max(128).nullable(),
        control: z.enum(policyControlKinds),
      })
      .strict(),
    z
      .object({
        kind: z.literal('emergency_stop'),
        restrictionId: token,
        scopeKey: token,
      })
      .strict(),
  ]);

export const proposalDecisionApproveContract = {
  ...contractBase(
    PROPOSAL_DECISION_APPROVE_OPERATION,
    'Approve a proposal once as its assigned human',
    z
      .object({
        actionId,
        expectedActionVersion: positiveInteger,
        expectedPlanDigest: digest,
        expectedAssignmentVersion: positiveInteger,
        pinPolicyRevision: z.boolean(),
        approvalValidity: ApprovalValiditySchema.nullable(),
        sessionId: token,
        challengeId: token,
        challenge: HexDecisionChallengeSchema,
        signature: encodedBytes,
      })
      .strict(),
    proposalDecisionOutputFor(PROPOSAL_DECISION_APPROVE_OUTCOMES),
    ['operation-reference.v1'],
    2,
  ),
  resultOutcomes: outcomesByKind({
    decided: 'succeeded' as const,
    unknown: 'refused' as const,
    unreadable: 'refused' as const,
    forbidden: 'refused' as const,
    assignment_stale: 'refused' as const,
    challenge_expired: 'refused' as const,
    authentication_required: 'refused' as const,
    clock_uncertain: 'refused' as const,
    action_stale: 'refused' as const,
    policy_denied: 'refused' as const,
    emergency_stop: 'refused' as const,
  }),
  stateEffect: { kind: 'human-decision' as const },
  authorityEffect: { kind: 'uses' as const },
  access: accessFor(PROPOSAL_DECISION_APPROVE_OPERATION, 'fresh-human-presence'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const proposalDecisionDeclineContract = {
  ...contractBase(
    PROPOSAL_DECISION_DECLINE_OPERATION,
    'Reject a proposal or request changes to it as its assigned human',
    z
      .object({
        actionId,
        expectedActionVersion: positiveInteger,
        expectedPlanDigest: digest,
        expectedAssignmentVersion: positiveInteger,
        outcome: z.enum(PROPOSAL_DECISION_DECLINE_OUTCOMES),
        sessionId: token,
        challengeId: token,
        challenge: HexDecisionChallengeSchema,
        signature: encodedBytes,
      })
      .strict(),
    proposalDecisionOutputFor(PROPOSAL_DECISION_DECLINE_OUTCOMES),
    ['operation-reference.v1'],
    2,
  ),
  resultOutcomes: outcomesByKind({
    decided: 'succeeded' as const,
    unknown: 'refused' as const,
    unreadable: 'refused' as const,
    forbidden: 'refused' as const,
    assignment_stale: 'refused' as const,
    challenge_expired: 'refused' as const,
    authentication_required: 'refused' as const,
    clock_uncertain: 'refused' as const,
    action_stale: 'refused' as const,
    policy_denied: 'refused' as const,
    emergency_stop: 'refused' as const,
  }),
  stateEffect: { kind: 'human-decision' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(PROPOSAL_DECISION_DECLINE_OPERATION, 'fresh-human-presence'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const proposalRoutingRetryContract = {
  ...contractBase(
    PROPOSAL_ROUTING_RETRY_OPERATION,
    'Retry routing for an unassigned proposal',
    z
      .object({
        actionId,
        expectedActionVersion: positiveInteger,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('assigned'),
          ...actionShape,
          assignmentVersion: positiveInteger,
        })
        .strict(),
      z.object({ kind: z.literal('assignment-exists'), ...actionShape }).strict(),
      z
        .object({
          kind: z.literal('pending'),
          ...actionShape,
          reason: z.literal('approval_destination_unavailable'),
        })
        .strict(),
      actionStaleSchema,
      z.object({ kind: z.literal('emergency_stop'), ...actionShape }).strict(),
      bareKinds(['unknown', 'unreadable', 'clock_uncertain']),
    ]),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    unreadable: 'refused' as const,
    assigned: 'succeeded' as const,
    'assignment-exists': 'succeeded' as const,
    pending: 'refused' as const,
    action_stale: 'refused' as const,
    emergency_stop: 'refused' as const,
    unknown: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(PROPOSAL_ROUTING_RETRY_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const proposalAssignmentsListContract = {
  ...contractBase(
    PROPOSAL_ASSIGNMENTS_LIST_OPERATION,
    'List the proposals assigned to the human principal for decision, newest first',
    pageInput,
    z.union([
      z
        .object({
          kind: z.literal('listed'),
          proposals: z
            .array(
              z
                .object({
                  actionId,
                  actionVersion: positiveInteger,
                  assignmentVersion: positiveInteger,
                  decisionEpoch: positiveInteger,
                  humanAuthorityEpoch: positiveInteger,
                  planDigest: digest,
                  materialDigest: digest,
                  material: DecisionMaterialSchema.nullable(),
                  assignedAt: timestamp,
                  approval: z.enum(PROPOSAL_APPROVALS),
                })
                .strict(),
            )
            .max(listMaximumLimit),
          unreadable: z
            .array(z.object({ actionId: actionId.nullable() }).strict())
            .max(listMaximumLimit),
          nextCursor: nextCursorSchema,
        })
        .strict(),
      z.object({ kind: z.literal('invalid-request') }).strict(),
    ]),
    ['operation-reference.v1', 'pagination.v1'],
    3,
  ),
  resultOutcomes: outcomesByKind({
    listed: 'succeeded' as const,
    'invalid-request': 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(PROPOSAL_ASSIGNMENTS_LIST_OPERATION, 'none'),
  lifecycle: pagedLifecycle,
};

export const proposalOperationScopeSources = [
  proposalDecisionBeginContract,
  proposalDecisionApproveContract,
  proposalDecisionDeclineContract,
  proposalRoutingRetryContract,
  proposalAssignmentsListContract,
] as const;

export const EMERGENCY_STOP_OPERATION = 'authority.emergency.stop' as const;
export const EMERGENCY_RESUME_OPERATION = 'authority.emergency.resume' as const;
export const STANDING_AUTHORIZATIONS_READ_SCOPE = 'standing-authorizations:read' as const;
export const PROPOSAL_CARD_READ_OPERATION = 'authority.proposal-card.read' as const;
export const PROPOSAL_CARD_ANSWER_OPERATION = 'authority.proposal-card.answer' as const;

export type FinancialAuthorityDurableOperation =
  | typeof EMERGENCY_STOP_OPERATION
  | typeof EMERGENCY_RESUME_OPERATION;

const restrictionId = EmergencyRestrictionIdSchema;
const emergencyGrantId = z.string().regex(/^emg_[0-9a-f]{32}$/u);
const standingAuthorizationIdSchema = z.string().regex(/^sta_[0-9a-f]{32}$/u);
const version = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const settingKey = z.string().min(1).max(128);
const emptyInput = z.object({}).strict();
const selfScopeShape = EmergencyScopeSchema.options[0].shape;

const verifiedAccessFor = (operationId: string, requiredScopes: string[] = []) => ({
  ...accessFor(operationId, 'none'),
  audience: 'any' as const,
  principalClass: 'verified' as const,
  requiredScopes,
});

const durableExecution = {
  kind: 'durable' as const,
  idempotencyKey: 'required' as const,
  callerRequestId: 'required' as const,
};

const emergencyRequestSchema = z
  .object({
    idempotencyKey: token,
    callerRequestId: token,
    scope: EmergencyScopeSchema,
  })
  .strict();

const approvalSettingSchema = z
  .object({
    settingKey,
    value: ApprovalSettingValueSchema,
    version,
  })
  .strict();

const boundedOrUnbounded = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('bounded'), ...shape }).strict(),
    z.object({ kind: z.literal('unbounded') }).strict(),
  ]);

const standingAuthorizationEntrySchema = z
  .object({
    id: standingAuthorizationIdSchema,
    version: positiveInteger,
    status: z.enum(['active', 'revoked', 'expired']),
    document: StandingAuthorizationDocumentWireSchema,
    remaining: z.union([
      z
        .object({
          notional: boundedOrUnbounded({ amount: DecimalSchema }),
          count: boundedOrUnbounded({ count: version }),
        })
        .strict(),
      z.object({ kind: z.literal('unknown'), reason: z.literal('LIMITS_UNREADABLE') }).strict(),
    ]),
    reservations: z
      .array(
        z
          .object({
            actionId,
            notional: DecimalSchema,
            count: version,
          })
          .strict(),
      )
      .nullable(),
  })
  .strict();

export const emergencyStopContract = {
  ...contractBase(
    EMERGENCY_STOP_OPERATION,
    'Stop new and unstarted financial work at an emergency scope',
    emergencyRequestSchema,
    EmergencyStopOutputSchema,
    ['operation-reference.v1'],
    2,
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    stopped: 'succeeded' as const,
    needs_new_stop: 'refused' as const,
    forbidden: 'refused' as const,
    unknown: 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: verifiedAccessFor(EMERGENCY_STOP_OPERATION),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const emergencyResumeContract = {
  ...contractBase(
    EMERGENCY_RESUME_OPERATION,
    'Lift an emergency stop for future proposals at its scope',
    emergencyRequestSchema,
    EmergencyResumeOutputSchema,
    ['operation-reference.v1'],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    resumed: 'succeeded' as const,
    not_stopped: 'refused' as const,
    forbidden: 'refused' as const,
    unknown: 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(EMERGENCY_STOP_OPERATION)),
  access: accessFor(EMERGENCY_RESUME_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const emergencyListContract = {
  ...contractBase(
    EMERGENCY_LIST_OPERATION,
    'List the active emergency restrictions, emergency grants, and self-stop setting visible to the caller',
    emptyInput,
    z
      .object({
        kind: z.literal('emergency'),
        restrictions: z.array(
          z
            .object({
              restrictionId,
              scopeKey: EmergencyScopeKeySchema,
              scope: EmergencyScopeSchema,
              stoppedAt: timestamp.nullable(),
            })
            .strict(),
        ),
        unreadableStops: z.array(
          z.object({ scopeKey: EmergencyScopeKeySchema.nullable() }).strict(),
        ),
        grants: z
          .array(
            z
              .object({
                grantId: emergencyGrantId,
                capability: EmergencyCapabilitySchema,
                scopeKey: EmergencyScopeKeySchema,
              })
              .strict(),
          )
          .nullable(),
        unreadableGrantCount: z.number().int().nonnegative().nullable(),
        selfStop: z.object({ enabled: z.boolean().nullable() }).strict().nullable(),
      })
      .strict(),
    ['operation-reference.v1'],
    2,
  ),
  resultOutcomes: outcomesByKind({ emergency: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: verifiedAccessFor(EMERGENCY_LIST_OPERATION),
  lifecycle: immediateLifecycle('observed-at'),
};

export const emergencySelfStopEnableContract = {
  ...contractBase(
    EMERGENCY_SELF_STOP_ENABLE_OPERATION,
    'Enable the derived self-stop authority of one non-human principal',
    z
      .object({
        principalKind: selfScopeShape.principalKind,
        principalId: selfScopeShape.principalId,
        expectedVersion: version,
      })
      .strict(),
    EmergencySelfStopOutputSchema,
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(EMERGENCY_SELF_STOP_DISABLE_OPERATION)),
  access: accessFor(EMERGENCY_SELF_STOP_ENABLE_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const emergencySelfStopDisableContract = {
  ...contractBase(
    EMERGENCY_SELF_STOP_DISABLE_OPERATION,
    'Disable the derived self-stop authority of one non-human principal',
    z
      .object({
        principalKind: selfScopeShape.principalKind,
        principalId: selfScopeShape.principalId,
        expectedVersion: version,
      })
      .strict(),
    EmergencySelfStopOutputSchema,
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(EMERGENCY_SELF_STOP_DISABLE_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const emergencyGrantRevokeContract = {
  ...contractBase(
    EMERGENCY_GRANT_REVOKE_OPERATION,
    'Revoke every active emergency grant that one human holds for a capability and scope. The holder is the caller unless holderHumanId names another human. Any human may revoke any grant',
    z
      .object({
        holderHumanId: humanIdInput.optional(),
        capability: EmergencyCapabilitySchema,
        scope: EmergencyScopeSchema,
      })
      .strict(),
    EmergencyGrantRevokeOutputSchema,
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    revoked: 'succeeded' as const,
    none_active: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(EMERGENCY_GRANT_REVOKE_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const approvalSettingsReadContract = {
  ...contractBase(
    APPROVAL_SETTINGS_READ_OPERATION,
    'Read the stored approval validity settings and the built-in default',
    emptyInput,
    z
      .object({
        kind: z.literal('settings'),
        settings: z.array(approvalSettingSchema),
        defaultMilliseconds: z.literal(EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS),
      })
      .strict(),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({ settings: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(APPROVAL_SETTINGS_READ_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const approvalSettingsSetContract = {
  ...contractBase(
    APPROVAL_SETTINGS_SET_OPERATION,
    'Store one approval validity setting at its expected version',
    z
      .object({
        settingKey,
        value: ApprovalSettingValueSchema,
        expectedVersion: version,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.enum(['set', 'version_conflict']),
          setting: approvalSettingSchema,
        })
        .strict(),
      bareKinds(['invalid_key']),
    ]),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
    invalid_key: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBySelf),
  access: accessFor(APPROVAL_SETTINGS_SET_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const policyReadContract = {
  ...contractBase(
    POLICY_READ_OPERATION,
    'Read the active policy revision or one stored revision',
    z.object({ revision: positiveInteger.optional() }).strict(),
    z.union([
      z
        .object({
          kind: z.literal('policy'),
          revision: positiveInteger,
          active: z.boolean(),
          document: PolicyRevisionDocumentWireSchema,
        })
        .strict(),
      bareKinds(['unknown']),
    ]),
    ['operation-reference.v1'],
  ),
  capabilityFamily: 'policy',
  resultOutcomes: outcomesByKind({ policy: 'succeeded' as const, unknown: 'refused' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: verifiedAccessFor(POLICY_READ_OPERATION),
  lifecycle: immediateLifecycle('observed-at'),
};

export const standingAuthorizationListContract = {
  ...contractBase(
    STANDING_AUTHORIZATION_LIST_OPERATION,
    'List the standing authorizations that apply to the caller, newest first, with remaining capacity and active reservations',
    pageInput,
    z.union([
      z
        .object({
          kind: z.literal('listed'),
          grants: z.array(standingAuthorizationEntrySchema).max(listMaximumLimit),
          nextCursor: nextCursorSchema,
        })
        .strict(),
      z
        .object({ kind: z.literal('clock_uncertain'), clock: ClockUncertaintyReportSchema })
        .strict(),
      z.object({ kind: z.literal('invalid-request') }).strict(),
    ]),
    ['operation-reference.v1', 'pagination.v1'],
  ),
  capabilityFamily: 'standing-authorizations',
  resultOutcomes: outcomesByKind({
    listed: 'succeeded' as const,
    clock_uncertain: 'refused' as const,
    'invalid-request': 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: verifiedAccessFor(STANDING_AUTHORIZATION_LIST_OPERATION, [
    STANDING_AUTHORIZATIONS_READ_SCOPE,
  ]),
  lifecycle: pagedLifecycle,
};

export const standingAuthorizationRevokeContract = {
  ...contractBase(
    STANDING_AUTHORIZATION_REVOKE_OPERATION,
    'Revoke a standing authorization at its expected version',
    z.object({ id: standingAuthorizationIdSchema, expectedVersion: positiveInteger }).strict(),
    z.union([
      z
        .object({
          kind: z.enum(['revoked', 'already_revoked', 'version_conflict']),
          id: standingAuthorizationIdSchema,
          version: positiveInteger,
          status: z.enum(['active', 'revoked']),
        })
        .strict(),
      bareKinds(['unknown']),
    ]),
    ['operation-reference.v1'],
  ),
  capabilityFamily: 'standing-authorizations',
  resultOutcomes: outcomesByKind({
    revoked: 'succeeded' as const,
    already_revoked: 'succeeded' as const,
    version_conflict: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(STANDING_AUTHORIZATION_REVOKE_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

const agentAccessFor = (operationId: string, requiredScopes: string[]) => ({
  ...accessFor(operationId, 'none'),
  audience: 'non-human' as const,
  principalClass: 'agent-or-automation' as const,
  requiredScopes,
});

export const proposalCardActionSchema = z.object(actionShape).strict();

export const proposalCardReadContract = {
  ...contractBase(
    PROPOSAL_CARD_READ_OPERATION,
    "Read the approval card for a proposal that the calling agent made and that waits for its assigned human, so the agent's app can show Stendar's terms to that human",
    z.object({ actionId }).strict(),
    z.union([
      z
        .object({
          kind: z.literal('asking'),
          action: proposalCardActionSchema,
          card: z
            .object({
              assignmentVersion: positiveInteger,
              planDigest: digest,
              materialDigest: digest,
              material: DecisionMaterialSchema,
              approve: z.enum(CARD_APPROVE_OFFERS),
            })
            .strict(),
        })
        .strict(),
      z.object({ kind: z.literal('not_asking'), action: proposalCardActionSchema }).strict(),
      bareKinds(['unknown', 'unreadable']),
    ]),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    asking: 'succeeded' as const,
    not_asking: 'succeeded' as const,
    unknown: 'refused' as const,
    unreadable: 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: agentAccessFor(PROPOSAL_CARD_READ_OPERATION, [ACTIONS_APPROVE_ON_CARD_SCOPE]),
  lifecycle: immediateLifecycle('observed-at'),
};

export const proposalCardAnswerContract = {
  ...contractBase(
    PROPOSAL_CARD_ANSWER_OPERATION,
    "Relay the human's answer from the approval card in the agent's app. It decides the proposal as its assigned human, bound to the action, plan, terms and assignment the card showed",
    z
      .object({
        actionId,
        planDigest: digest,
        materialDigest: digest,
        assignmentVersion: positiveInteger,
        answer: z.enum(CARD_ANSWERS),
        host: AgentAppHostSchema,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('decided'),
          outcome: z.enum(CARD_DECIDED_OUTCOMES),
          action: proposalCardActionSchema,
        })
        .strict(),
      z
        .object({
          kind: z.enum(CARD_ANSWER_REFUSALS),
          action: proposalCardActionSchema,
        })
        .strict(),
      z
        .object({ kind: z.literal('clock_uncertain'), clock: ClockUncertaintyReportSchema })
        .strict(),
      bareKinds(['unknown', 'unreadable']),
    ]),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    decided: 'succeeded' as const,
    unreadable: 'refused' as const,
    above_cap: 'refused' as const,
    not_asking: 'refused' as const,
    stale: 'refused' as const,
    emergency_stop: 'refused' as const,
    policy_denied: 'refused' as const,
    clock_uncertain: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'uses' as const },
  access: agentAccessFor(PROPOSAL_CARD_ANSWER_OPERATION, [ACTIONS_APPROVE_ON_CARD_SCOPE]),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const cardApprovalCapReadContract = {
  ...contractBase(
    CARD_APPROVAL_CAP_READ_OPERATION,
    "Read the card approval cap: the largest worst-case notional that an approval card in the agent's app may approve. Unset means no cap",
    emptyInput,
    z.object({ kind: z.literal('cap'), setting: CardApprovalCapSettingSchema }).strict(),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({ cap: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(CARD_APPROVAL_CAP_READ_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const cardApprovalCapSetContract = {
  ...contractBase(
    CARD_APPROVAL_CAP_SET_OPERATION,
    'Store the card approval cap at its expected version',
    z.object({ cap: CardApprovalCapSchema, expectedVersion: version }).strict(),
    z
      .object({
        kind: z.enum(['set', 'version_conflict']),
        setting: CardApprovalCapSettingSchema,
      })
      .strict(),
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBySelf),
  access: accessFor(CARD_APPROVAL_CAP_SET_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const agentCardApprovalsListContract = {
  ...contractBase(
    AGENT_CARD_APPROVALS_LIST_OPERATION,
    "List each active agent credential that holds the card scope, with its card approval setting: whether an approval card in that agent's app may approve, its cap per card, and its end time. While the daemon's clock is untrusted, a setting that is on has the state unknown. Expired lists each unrevoked credential with the card scope that has expired, with the setting it held, so that a credential that replaces it can keep that setting; no card from an expired credential approves anything. Given credential IDs, the list holds only those credentials, so that a caller can read a few settings when the whole list would pass the output bound",
    AgentCardApprovalsListInputSchema,
    AgentCardApprovalsListedSchema,
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({ listed: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(AGENT_CARD_APPROVALS_LIST_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const agentCardApprovalsSetContract = {
  ...contractBase(
    AGENT_CARD_APPROVALS_SET_OPERATION,
    'Turn card approvals on or off for one agent credential at its expected version. On takes an optional cap per card and an optional duration or end time; the daemon sets or checks the end time against trusted time and refuses an end time that has passed or lies beyond the longest duration. Carried from names the credentials a caller read a setting from, each with the version it read, and the daemon refuses the change when one of those settings has moved since, so that a setting carried to a new credential cannot outlive the setting it came from',
    AgentCardApprovalsSetInputSchema,
    AgentCardApprovalsSetResultSchema,
    ['operation-reference.v1'],
  ),
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
    unknown_credential: 'refused' as const,
    not_eligible: 'refused' as const,
    end_time_out_of_range: 'refused' as const,
    replaced_changed: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBySelf),
  access: accessFor(AGENT_CARD_APPROVALS_SET_OPERATION, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const financialAuthorityOperationScopeSources = [
  emergencyStopContract,
  emergencyResumeContract,
  emergencyListContract,
  emergencySelfStopEnableContract,
  emergencySelfStopDisableContract,
  emergencyGrantRevokeContract,
  approvalSettingsReadContract,
  approvalSettingsSetContract,
  policyReadContract,
  standingAuthorizationListContract,
  standingAuthorizationRevokeContract,
  proposalCardReadContract,
  proposalCardAnswerContract,
  cardApprovalCapReadContract,
  cardApprovalCapSetContract,
  agentCardApprovalsListContract,
  agentCardApprovalsSetContract,
] as const;

interface ProposalActionRow {
  readonly record: { readonly id: string; readonly version: number; readonly state: string };
}

type ProgramResult<Result> = Effect.Effect<Result, unknown>;

export type ProposalDecisionBeginResult =
  | {
      readonly kind: 'begun';
      readonly challengeId: string;
      readonly challenge: Uint8Array;
      readonly expiresAt: string;
      readonly prompt: ProposalDecisionPrompt | null;
      readonly expected: {
        readonly actionVersion: number;
        readonly planDigest: string;
        readonly assignmentVersion: number;
      };
    }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'action_stale'; readonly action: ProposalActionRow }
  | { readonly kind: 'emergency_stop'; readonly action: ProposalActionRow }
  | { readonly kind: 'authentication_required' }
  | { readonly kind: 'challenge_limit' }
  | { readonly kind: 'challenge_capacity' }
  | { readonly kind: 'clock_uncertain' }
  | { readonly kind: 'material_changed' }
  | { readonly kind: 'assignment_stale' };

export interface ProposalOperationDependencies {
  readonly beginProposalDecision: (input: {
    readonly principal: unknown;
    readonly actionId: string;
    readonly sessionId: string;
    readonly proof: SessionProof;
  }) => ProgramResult<ProposalDecisionBeginResult>;
  readonly decideProposal: (input: {
    readonly principal: unknown;
    readonly actionId: string;
    readonly expectedActionVersion: number;
    readonly expectedPlanDigest: string;
    readonly expectedAssignmentVersion: number;
    readonly outcome: ProposalDecisionOutcome;
    readonly pinPolicyRevision: boolean;
    readonly approvalValidity: ApprovalValidity | null;
    readonly sessionId: string;
    readonly challengeId: string;
    readonly challenge: Uint8Array;
    readonly signature: Uint8Array;
  }) => ProgramResult<
    | {
        readonly kind: 'decided';
        readonly outcome: ProposalDecisionOutcome;
        readonly action: ProposalActionRow;
      }
    | { readonly kind: 'unknown' | 'unreadable' }
    | { readonly kind: 'forbidden' }
    | { readonly kind: 'action_stale'; readonly action: ProposalActionRow }
    | { readonly kind: 'assignment_stale' }
    | { readonly kind: 'challenge_expired' }
    | { readonly kind: 'authentication_required' }
    | { readonly kind: 'clock_uncertain' }
    | {
        readonly kind: 'emergency_stop';
        readonly restrictionId: string;
        readonly scopeKey: string;
      }
    | {
        readonly kind: 'policy_denied';
        readonly revision: number;
        readonly ruleName: string | null;
        readonly control: PolicyControlReference['kind'];
      }
  >;
  readonly retryProposalRouting: (input: {
    readonly principal: unknown;
    readonly actionId: string;
    readonly expectedActionVersion: number;
  }) => ProgramResult<
    | {
        readonly kind: 'assigned';
        readonly action: ProposalActionRow;
        readonly assignment: { readonly assignmentVersion: number };
      }
    | { readonly kind: 'assignment-exists'; readonly action: ProposalActionRow }
    | {
        readonly kind: 'pending';
        readonly action: ProposalActionRow;
        readonly reason: 'approval_destination_unavailable';
      }
    | { readonly kind: 'action_stale' | 'emergency_stop'; readonly action: ProposalActionRow }
    | { readonly kind: 'unknown' | 'unreadable' }
    | { readonly kind: 'clock_uncertain' }
  >;
  readonly assignments: Pick<ReturnType<typeof createProposalAssignmentReader>, 'list'>;
}

const actionView = (action: ProposalActionRow) => ({
  actionId: action.record.id,
  version: action.record.version,
  state: action.record.state,
});

const decodeBytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'base64url'));

const humanCaller = (context: unknown) => {
  const parsed = VerifiedPrincipalContextSchema.safeParse(context);
  if (!parsed.success || parsed.data.kind !== 'human-session') {
    throw new TypeError('proposal assignments are listed for a human session');
  }
  return parsed.data;
};

const listedBytes = (proposals: readonly OfferedProposalAssignment[]) =>
  Buffer.byteLength(
    JSON.stringify({ kind: 'listed', proposals, nextCursor: 'x'.repeat(cursorCharacters) }),
  );

const decideProposalWith = async (
  dependencies: ProposalOperationDependencies,
  context: unknown,
  input: z.infer<typeof proposalDecisionApproveContract.input> & {
    readonly outcome: ProposalDecisionOutcome;
  },
) => {
  const result = await Effect.runPromise(
    dependencies.decideProposal({
      principal: context,
      actionId: input.actionId,
      expectedActionVersion: input.expectedActionVersion,
      expectedPlanDigest: input.expectedPlanDigest,
      expectedAssignmentVersion: input.expectedAssignmentVersion,
      outcome: input.outcome,
      pinPolicyRevision: input.pinPolicyRevision,
      approvalValidity: input.approvalValidity,
      sessionId: input.sessionId,
      challengeId: input.challengeId,
      challenge: decisionChallengeFromHex(input.challenge),
      signature: decodeBytes(input.signature),
    }),
  );
  switch (result.kind) {
    case 'decided':
      return { kind: result.kind, outcome: result.outcome, ...actionView(result.action) };
    case 'action_stale':
      return { kind: result.kind, ...actionView(result.action) };
    case 'policy_denied':
      return {
        kind: result.kind,
        revision: result.revision,
        ruleName: result.ruleName,
        control: result.control,
      };
    case 'emergency_stop':
      return {
        kind: result.kind,
        restrictionId: result.restrictionId,
        scopeKey: result.scopeKey,
      };
    case 'assignment_stale':
    case 'authentication_required':
    case 'challenge_expired':
    case 'clock_uncertain':
    case 'forbidden':
    case 'unknown':
    case 'unreadable':
    default:
      return { kind: result.kind };
  }
};

const decidedProposalAs = <const Outcome extends ProposalDecisionOutcome>(
  outcomes: readonly Outcome[],
  result: Awaited<ReturnType<typeof decideProposalWith>>,
) => {
  if (result.kind !== 'decided') return result;
  const outcome = outcomes.find((candidate) => candidate === result.outcome);
  if (outcome === undefined) {
    throw new TypeError(`proposal decision recorded ${result.outcome} outside its operation`);
  }
  return { ...result, outcome };
};

export const createProposalOperations = (dependencies: ProposalOperationDependencies) => [
  defineOperation({
    contract: proposalDecisionBeginContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.beginProposalDecision({
          principal: context,
          actionId: input.actionId,
          sessionId: input.sessionId,
          proof: { ...input.proof, signature: decodeBytes(input.proof.signature) },
        }),
      );
      switch (result.kind) {
        case 'begun':
          return {
            kind: 'begun' as const,
            challengeId: result.challengeId,
            challenge: hexDecisionChallenge(result.challenge),
            expiresAt: result.expiresAt,
            prompt: result.prompt,
            expected: {
              actionVersion: result.expected.actionVersion,
              planDigest: result.expected.planDigest,
              assignmentVersion: result.expected.assignmentVersion,
            },
          };
        case 'action_stale':
        case 'emergency_stop':
          return { kind: result.kind, ...actionView(result.action) };
        case 'assignment_stale':
        case 'authentication_required':
        case 'challenge_limit':
        case 'challenge_capacity':
        case 'clock_uncertain':
        case 'material_changed':
        case 'forbidden':
        case 'unknown':
        case 'unreadable':
        default:
          return { kind: result.kind };
      }
    },
  }),
  defineOperation({
    contract: proposalDecisionApproveContract,
    handler: async (input, context) =>
      decidedProposalAs(
        PROPOSAL_DECISION_APPROVE_OUTCOMES,
        await decideProposalWith(dependencies, context, {
          ...input,
          outcome: 'approved_once',
        }),
      ),
  }),
  defineOperation({
    contract: proposalDecisionDeclineContract,
    handler: async (input, context) =>
      decidedProposalAs(
        PROPOSAL_DECISION_DECLINE_OUTCOMES,
        await decideProposalWith(dependencies, context, {
          ...input,
          pinPolicyRevision: false,
          approvalValidity: null,
        }),
      ),
  }),
  defineOperation({
    contract: proposalRoutingRetryContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.retryProposalRouting({
          principal: context,
          actionId: input.actionId,
          expectedActionVersion: input.expectedActionVersion,
        }),
      );
      switch (result.kind) {
        case 'assigned':
          return {
            kind: result.kind,
            ...actionView(result.action),
            assignmentVersion: result.assignment.assignmentVersion,
          };
        case 'pending':
          return { kind: result.kind, ...actionView(result.action), reason: result.reason };
        case 'assignment-exists':
        case 'action_stale':
        case 'emergency_stop':
          return { kind: result.kind, ...actionView(result.action) };
        case 'clock_uncertain':
        case 'unknown':
        case 'unreadable':
        default:
          return { kind: result.kind };
      }
    },
  }),
  defineOperation({
    contract: proposalAssignmentsListContract,
    handler: async (input, context) => {
      const caller = humanCaller(context);
      const read = (limit: number) =>
        Effect.runPromise(
          dependencies.assignments.list({
            humanId: humanId(caller.humanId),
            cursor: input.cursor ?? null,
            limit,
          }),
        );
      let page = await read(input.limit ?? listDefaultLimit);
      while (
        page.kind === 'listed' &&
        page.proposals.length > 1 &&
        listedBytes(page.proposals) > outputByteBudget
      ) {
        const { proposals } = page;
        const overflow = proposals.findIndex(
          (_, index) => listedBytes(proposals.slice(0, index + 1)) > outputByteBudget,
        );
        page = await read(Math.max(1, Math.min(overflow, proposals.length - 1)));
      }
      if (page.kind !== 'listed') return page;
      return {
        kind: 'listed' as const,
        proposals: page.proposals.map((proposal) => ({
          actionId: proposal.actionId,
          actionVersion: proposal.actionVersion,
          assignmentVersion: proposal.assignmentVersion,
          decisionEpoch: proposal.decisionEpoch,
          humanAuthorityEpoch: proposal.humanAuthorityEpoch,
          planDigest: proposal.planDigest,
          materialDigest: proposal.materialDigest,
          material: proposal.material,
          assignedAt: proposal.assignedAt,
          approval: proposal.approval,
        })),
        unreadable: page.unreadable,
        nextCursor: page.nextCursor,
      };
    },
  }),
];

export type SelfStopChange =
  | { readonly enabled: true; readonly grant: OperationGrantEvidence }
  | { readonly enabled: false };

export interface FinancialAuthorityOperationDependencies {
  readonly emergencyStop: (input: {
    readonly principal: unknown;
    readonly scope: unknown;
    readonly idempotencyKey: string;
    readonly callerRequestId: string;
    readonly operationContractDigest: string;
  }) => ProgramResult<
    | {
        readonly kind: 'stopped';
        readonly restriction: {
          readonly id: string;
          readonly scopeKey: string;
        };
        readonly cancelledActionIds: readonly string[] | null;
        readonly replayed: boolean;
      }
    | {
        readonly kind: 'needs_new_stop';
        readonly scopeKey: string;
        readonly reason: EmergencyNewStopReason;
      }
    | { readonly kind: 'forbidden' }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'rejected'; readonly reason: 'idempotency-mismatch' }
  >;
  readonly resumeScope: (input: {
    readonly principal: VerifiedPrincipalContext;
    readonly scope: EmergencyScope;
    readonly idempotencyKey: string;
    readonly callerRequestId: string;
    readonly operationContractDigest: string;
    readonly grant: OperationGrantEvidence;
  }) => ProgramResult<
    | {
        readonly kind: 'resumed';
        readonly restriction: { readonly id: string; readonly scopeKey: string };
      }
    | { readonly kind: 'not_stopped' }
    | { readonly kind: 'idempotency_conflict' }
    | { readonly kind: 'forbidden' }
    | { readonly kind: 'unknown' }
  >;
  readonly listEmergency: (principal: VerifiedPrincipalContext) => ProgramResult<{
    readonly restrictions: readonly {
      readonly id: string;
      readonly scopeKey: string;
      readonly scope: EmergencyScope;
      readonly record: AttemptedRead<{ readonly recordedAt: string }>;
    }[];
    readonly unreadableScopes: readonly StoredEmergencyScope[];
    readonly grants: AttemptedRead<
      readonly AttemptedRead<{
        readonly id: string;
        readonly capability: EmergencyCapability;
        readonly scopeKey: string;
      }>[]
    >;
    readonly selfStop: AttemptedRead<boolean> | null;
  }>;
  readonly configureSelfStop: (
    input: {
      readonly humanId: HumanId;
      readonly principalKind: EmergencySelfScope['principalKind'];
      readonly principalId: string;
      readonly expectedVersion: number;
    } & SelfStopChange,
  ) => ProgramResult<
    | {
        readonly kind: 'set' | 'version_conflict';
        readonly setting: {
          readonly principalKind: EmergencySelfScope['principalKind'];
          readonly principalId: string;
          readonly enabled: boolean;
          readonly version: number;
        };
      }
    | { readonly kind: 'unknown' }
  >;
  readonly revokeEmergencyGrants: (input: {
    readonly humanId: HumanId;
    readonly workspaceId: string;
    readonly holderHumanId: HumanId;
    readonly capability: EmergencyCapability;
    readonly scope: EmergencyScope;
  }) => ProgramResult<
    { readonly kind: 'revoked'; readonly revokedCount: number } | { readonly kind: 'none_active' }
  >;
  readonly readApprovalSettings: () => ProgramResult<readonly ApprovalSettingView[]>;
  readonly setApprovalSetting: (input: {
    readonly humanId: HumanId;
    readonly settingKey: string;
    readonly value: ApprovalSettingValue;
    readonly expectedVersion: number;
    readonly grant: OperationGrantEvidence;
  }) => ProgramResult<
    | { readonly kind: 'set' | 'version_conflict'; readonly setting: ApprovalSettingView }
    | { readonly kind: 'invalid_key' }
  >;
  readonly readPolicy: (input: { readonly revision: number | undefined }) => ProgramResult<
    | {
        readonly kind: 'policy';
        readonly revision: number;
        readonly active: boolean;
        readonly document: PolicyRevisionContent;
      }
    | { readonly kind: 'unknown' }
  >;
  readonly listStandingAuthorizations: (
    request: StandingAuthorizationPageRequest,
  ) => ProgramResult<
    | ({ readonly kind: 'listed' } & StandingAuthorizationListPage)
    | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport }
  >;
  readonly revokeStandingAuthorization: (input: {
    readonly humanId: HumanId;
    readonly id: StandingAuthorizationId;
    readonly expectedVersion: number;
  }) => ProgramResult<
    | {
        readonly kind: 'revoked' | 'already_revoked' | 'version_conflict';
        readonly version: number;
      }
    | { readonly kind: 'unknown' }
  >;
  readonly readProposalCard: (input: {
    readonly principal: unknown;
    readonly actionId: string;
  }) => ProgramResult<
    | {
        readonly kind: 'asking';
        readonly action: ProposalActionRow;
        readonly card: {
          readonly assignmentVersion: number;
          readonly planDigest: string;
          readonly materialDigest: string;
          readonly material: DecisionMaterial;
          readonly approve: CardApproveOffer;
        };
      }
    | { readonly kind: 'not_asking'; readonly action: ProposalActionRow }
    | { readonly kind: 'unknown' | 'unreadable' }
  >;
  readonly answerProposalCard: (input: {
    readonly principal: unknown;
    readonly actionId: string;
    readonly planDigest: string;
    readonly materialDigest: string;
    readonly assignmentVersion: number;
    readonly answer: CardAnswer;
    readonly host: AgentAppHost;
  }) => ProgramResult<
    | {
        readonly kind: 'decided';
        readonly outcome: CardDecidedOutcome;
        readonly action: ProposalActionRow;
      }
    | { readonly kind: CardAnswerRefusal; readonly action: ProposalActionRow }
    | { readonly kind: 'clock_uncertain'; readonly clock: ClockUncertaintyReport }
    | { readonly kind: 'unknown' | 'unreadable' }
  >;
  readonly readCardApprovalCap: () => ProgramResult<CardApprovalCapSetting>;
  readonly setCardApprovalCap: (input: {
    readonly humanId: HumanId;
    readonly cap: CardApprovalCap;
    readonly expectedVersion: number;
    readonly grant: OperationGrantEvidence;
  }) => ProgramResult<{
    readonly kind: 'set' | 'version_conflict';
    readonly setting: CardApprovalCapSetting;
  }>;
  readonly listAgentCardApprovals: (
    input: AgentCardApprovalsListInput,
  ) => ProgramResult<AgentCardApprovalsListed>;
  readonly setAgentCardApprovals: (input: {
    readonly humanId: HumanId;
    readonly credentialId: string;
    readonly request: AgentCardApprovalsRequest;
    readonly expectedVersion: number;
    readonly carriedFrom?: AgentCardApprovalsCarriedFrom;
    readonly grant: OperationGrantEvidence;
  }) => ProgramResult<AgentCardApprovalsSetResult>;
  readonly now: () => number;
}

interface ApprovalSettingView {
  readonly settingKey: string;
  readonly value: ApprovalSettingValue;
  readonly version: number;
}

const approvalSettingView = (setting: ApprovalSettingView) => ({
  settingKey: setting.settingKey,
  value: setting.value,
  version: setting.version,
});

const humanSessionCaller = (context: unknown) => {
  const caller = verifiedCaller(context);
  if (caller.kind !== 'human-session') {
    throw new TypeError('a human-only financial authority operation requires a human session');
  }
  return caller;
};

const humanCallerId = (context: unknown) => humanId(humanSessionCaller(context).humanId);

const clockView = (clock: ClockUncertaintyReport) => ({
  state: clock.state,
  retryAfterMilliseconds: clock.retryAfterMilliseconds,
});

const verifiedCaller = (context: unknown) => VerifiedPrincipalContextSchema.parse(context);

const listCursorWindowMilliseconds = 600_000;

const StandingAuthorizationListCursorSchema = z
  .object({ binding: digest, sequence: positiveInteger, expiresAt: z.number().int() })
  .strict();

type StandingAuthorizationListCursor = z.infer<typeof StandingAuthorizationListCursorSchema>;

const standingAuthorizationListBinding = (principal: VerifiedPrincipalContext): string =>
  canonicalJsonSha256({
    operationId: STANDING_AUTHORIZATION_LIST_OPERATION,
    workspaceId: principal.workspaceId,
    principalKind: principal.kind === 'human-session' ? 'human' : principal.principalKind,
    principalId: verifiedPrincipalId(principal),
  });

const standingAuthorizationListOperation = (
  dependencies: Pick<FinancialAuthorityOperationDependencies, 'listStandingAuthorizations' | 'now'>,
) => {
  const cursors = signedCursors({
    claims: StandingAuthorizationListCursorSchema,
    windowMilliseconds: listCursorWindowMilliseconds,
  });
  return defineOperation({
    contract: standingAuthorizationListContract,
    handler: async (input, context) => {
      const invalid = { kind: 'invalid-request' as const };
      const principal = verifiedCaller(context);
      const now = dependencies.now();
      if (!Number.isSafeInteger(now)) return invalid;
      const binding = standingAuthorizationListBinding(principal);
      let position: StandingAuthorizationListCursor | null = null;
      if (input.cursor !== undefined) {
        const opened = cursors.open(input.cursor, now);
        if (opened.kind === 'invalid' || opened.claims.binding !== binding) return invalid;
        position = opened.claims;
      }
      const result = await Effect.runPromise(
        dependencies.listStandingAuthorizations({
          principal,
          beforeSequence: position?.sequence ?? null,
          limit: input.limit ?? listDefaultLimit,
        }),
      );
      if (result.kind === 'clock_uncertain') {
        return { kind: result.kind, clock: clockView(result.clock) };
      }
      const grants = result.grants.map((grant) => ({
        id: grant.id,
        version: grant.version,
        status: grant.status,
        document: grant.document,
        remaining: grant.remaining,
        reservations:
          grant.reservations?.map((reservation) => ({
            actionId: reservation.actionId,
            notional: reservation.notional,
            count: reservation.count,
          })) ?? null,
      }));
      const encodedBytes = (count: number, continued: boolean): number =>
        Buffer.byteLength(
          JSON.stringify({
            kind: 'listed',
            grants: grants.slice(0, count),
            nextCursor: continued ? 'x'.repeat(cursorCharacters) : null,
          }),
        );
      let count = grants.length;
      let continuation = result.nextSequence;
      while (count > 1 && encodedBytes(count, continuation !== null) > outputByteBudget) {
        count -= 1;
        continuation = result.grants[count - 1]?.sequence ?? null;
      }
      return {
        kind: 'listed' as const,
        grants: grants.slice(0, count),
        nextCursor:
          continuation === null
            ? null
            : cursors.seal({
                binding,
                sequence: continuation,
                expiresAt: now + listCursorWindowMilliseconds,
              }),
      };
    },
  });
};

const configureSelfStopWith = async (
  dependencies: FinancialAuthorityOperationDependencies,
  context: unknown,
  input: z.infer<typeof emergencySelfStopEnableContract.input>,
  change: SelfStopChange,
) => {
  const result = await Effect.runPromise(
    dependencies.configureSelfStop({
      ...change,
      humanId: humanCallerId(context),
      principalKind: input.principalKind,
      principalId: input.principalId,
      expectedVersion: input.expectedVersion,
    }),
  );
  if (result.kind === 'unknown') return result;
  return {
    kind: result.kind,
    setting: {
      principalKind: result.setting.principalKind,
      principalId: result.setting.principalId,
      enabled: result.setting.enabled,
      version: result.setting.version,
    },
  };
};

export const createFinancialAuthorityOperations = (
  dependencies: FinancialAuthorityOperationDependencies,
  contractDigest: (operationId: FinancialAuthorityDurableOperation) => string,
) => [
  defineOperation({
    contract: emergencyStopContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.emergencyStop({
          principal: context,
          scope: input.scope,
          idempotencyKey: input.idempotencyKey,
          callerRequestId: input.callerRequestId,
          operationContractDigest: contractDigest(EMERGENCY_STOP_OPERATION),
        }),
      );
      if (result.kind !== 'stopped') return result;
      return {
        kind: result.kind,
        restrictionId: result.restriction.id,
        scopeKey: result.restriction.scopeKey,
        cancelledActionIds:
          result.cancelledActionIds === null ||
          result.cancelledActionIds.length > MAXIMUM_LISTED_CANCELLED_ACTIONS
            ? null
            : [...result.cancelledActionIds],
        cancelledActionCount: result.cancelledActionIds?.length ?? null,
        replayed: result.replayed,
      };
    },
  }),
  defineOperation({
    contract: emergencyResumeContract,
    handler: async (input, context, grant) => {
      const result = await Effect.runPromise(
        dependencies.resumeScope({
          grant: requireGrantEvidence(grant),
          principal: verifiedCaller(context),
          scope: input.scope,
          idempotencyKey: input.idempotencyKey,
          callerRequestId: input.callerRequestId,
          operationContractDigest: contractDigest(EMERGENCY_RESUME_OPERATION),
        }),
      );
      switch (result.kind) {
        case 'resumed':
          return {
            kind: result.kind,
            restrictionId: result.restriction.id,
            scopeKey: result.restriction.scopeKey,
          };
        case 'idempotency_conflict':
          return { kind: 'rejected' as const, reason: 'idempotency-mismatch' as const };
        case 'forbidden':
        case 'not_stopped':
        case 'unknown':
        default:
          return { kind: result.kind };
      }
    },
  }),
  defineOperation({
    contract: emergencyListContract,
    handler: async (_input, context) => {
      const listed = await Effect.runPromise(dependencies.listEmergency(verifiedCaller(context)));
      const grants = listed.grants.kind === 'read' ? listed.grants.fact : null;
      return {
        kind: 'emergency' as const,
        restrictions: listed.restrictions.map((restriction) => ({
          restrictionId: restriction.id,
          scopeKey: restriction.scopeKey,
          scope: restriction.scope,
          stoppedAt: restriction.record.kind === 'read' ? restriction.record.fact.recordedAt : null,
        })),
        unreadableStops: listed.unreadableScopes.map((scope) => ({
          scopeKey: scope === 'unreadable' ? null : emergencyScopeKey(scope),
        })),
        grants:
          grants === null
            ? null
            : readableAmong(grants).map(({ id, capability, scopeKey }) => ({
                grantId: id,
                capability,
                scopeKey,
              })),
        unreadableGrantCount: grants?.filter(({ kind }) => kind === 'unreadable').length ?? null,
        selfStop:
          listed.selfStop === null
            ? null
            : { enabled: listed.selfStop.kind === 'read' ? listed.selfStop.fact : null },
      };
    },
  }),
  defineOperation({
    contract: emergencySelfStopEnableContract,
    handler: async (input, context, grant) =>
      configureSelfStopWith(dependencies, context, input, {
        enabled: true,
        grant: requireGrantEvidence(grant),
      }),
  }),
  defineOperation({
    contract: emergencySelfStopDisableContract,
    handler: async (input, context) =>
      configureSelfStopWith(dependencies, context, input, { enabled: false }),
  }),
  defineOperation({
    contract: approvalSettingsReadContract,
    handler: async () => {
      const settings = await Effect.runPromise(dependencies.readApprovalSettings());
      return {
        kind: 'settings' as const,
        settings: settings.map(approvalSettingView),
        defaultMilliseconds: EXCHANGE_APPROVAL_VALIDITY_DEFAULT_MILLISECONDS,
      };
    },
  }),
  defineOperation({
    contract: emergencyGrantRevokeContract,
    handler: async (input, context) => {
      const caller = humanSessionCaller(context);
      return Effect.runPromise(
        dependencies.revokeEmergencyGrants({
          humanId: humanId(caller.humanId),
          workspaceId: caller.workspaceId,
          holderHumanId: humanId(input.holderHumanId ?? caller.humanId),
          capability: input.capability,
          scope: input.scope,
        }),
      );
    },
  }),
  defineOperation({
    contract: approvalSettingsSetContract,
    handler: async (input, context, grant) => {
      const result = await Effect.runPromise(
        dependencies.setApprovalSetting({
          grant: requireGrantEvidence(grant),
          humanId: humanCallerId(context),
          settingKey: input.settingKey,
          value: input.value,
          expectedVersion: input.expectedVersion,
        }),
      );
      if (result.kind === 'invalid_key') return { kind: result.kind };
      return { kind: result.kind, setting: approvalSettingView(result.setting) };
    },
  }),
  defineOperation({
    contract: policyReadContract,
    handler: async (input) => {
      const result = await Effect.runPromise(dependencies.readPolicy({ revision: input.revision }));
      if (result.kind === 'unknown') return { kind: result.kind };
      return {
        kind: result.kind,
        revision: result.revision,
        active: result.active,
        document: { ...result.document, rules: [...result.document.rules] },
      };
    },
  }),
  standingAuthorizationListOperation(dependencies),
  defineOperation({
    contract: proposalCardReadContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.readProposalCard({ principal: context, actionId: input.actionId }),
      );
      switch (result.kind) {
        case 'asking':
          return {
            kind: result.kind,
            action: actionView(result.action),
            card: {
              assignmentVersion: result.card.assignmentVersion,
              planDigest: result.card.planDigest,
              materialDigest: result.card.materialDigest,
              material: result.card.material,
              approve: result.card.approve,
            },
          };
        case 'not_asking':
          return { kind: result.kind, action: actionView(result.action) };
        case 'unknown':
        case 'unreadable':
          return { kind: result.kind };
      }
    },
  }),
  defineOperation({
    contract: proposalCardAnswerContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.answerProposalCard({
          principal: context,
          actionId: input.actionId,
          planDigest: input.planDigest,
          materialDigest: input.materialDigest,
          assignmentVersion: input.assignmentVersion,
          answer: input.answer,
          host: input.host,
        }),
      );
      switch (result.kind) {
        case 'decided':
          return { kind: result.kind, outcome: result.outcome, action: actionView(result.action) };
        case 'clock_uncertain':
          return { kind: result.kind, clock: clockView(result.clock) };
        case 'unknown':
        case 'unreadable':
          return { kind: result.kind };
        case 'above_cap':
        case 'not_asking':
        case 'stale':
        case 'emergency_stop':
        case 'policy_denied':
          return { kind: result.kind, action: actionView(result.action) };
      }
    },
  }),
  defineOperation({
    contract: cardApprovalCapReadContract,
    handler: async (_input, context) => {
      humanCallerId(context);
      const setting = await Effect.runPromise(dependencies.readCardApprovalCap());
      return { kind: 'cap' as const, setting };
    },
  }),
  defineOperation({
    contract: cardApprovalCapSetContract,
    handler: async (input, context, grant) => {
      const result = await Effect.runPromise(
        dependencies.setCardApprovalCap({
          grant: requireGrantEvidence(grant),
          humanId: humanCallerId(context),
          cap: input.cap,
          expectedVersion: input.expectedVersion,
        }),
      );
      return { kind: result.kind, setting: result.setting };
    },
  }),
  defineOperation({
    contract: agentCardApprovalsListContract,
    handler: async (input, context) => {
      humanCallerId(context);
      const result = await Effect.runPromise(dependencies.listAgentCardApprovals(input));
      const entryView = (agent: AgentCardApprovalsEntry) => ({
        credentialId: agent.credentialId,
        displayName: agent.displayName,
        approvals: agent.approvals,
        version: agent.version,
        state: agent.state,
      });
      return {
        kind: result.kind,
        agents: result.agents.map(entryView),
        expired: result.expired.map(entryView),
      };
    },
  }),
  defineOperation({
    contract: agentCardApprovalsSetContract,
    handler: async (input, context, grant) => {
      const result = await Effect.runPromise(
        dependencies.setAgentCardApprovals({
          grant: requireGrantEvidence(grant),
          humanId: humanCallerId(context),
          credentialId: input.credentialId,
          request: input.approvals,
          expectedVersion: input.expectedVersion,
          ...(input.carriedFrom === undefined ? {} : { carriedFrom: input.carriedFrom }),
        }),
      );
      switch (result.kind) {
        case 'set':
        case 'version_conflict':
          return {
            kind: result.kind,
            credentialId: result.credentialId,
            setting: { approvals: result.setting.approvals, version: result.setting.version },
          };
        case 'unknown_credential':
        case 'not_eligible':
        case 'end_time_out_of_range':
        case 'replaced_changed':
          return { kind: result.kind };
        case 'clock_uncertain':
          return { kind: result.kind, clock: clockView(result.clock) };
      }
    },
  }),
  defineOperation({
    contract: standingAuthorizationRevokeContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.revokeStandingAuthorization({
          humanId: humanCallerId(context),
          id: standingAuthorizationId(input.id),
          expectedVersion: input.expectedVersion,
        }),
      );
      if (result.kind === 'unknown') return { kind: result.kind };
      return {
        kind: result.kind,
        id: input.id,
        version: result.version,
        status: result.kind === 'version_conflict' ? ('active' as const) : ('revoked' as const),
      };
    },
  }),
];

const publishedDurableOperations = [
  EMERGENCY_STOP_OPERATION,
  EMERGENCY_RESUME_OPERATION,
] as const satisfies readonly FinancialAuthorityDurableOperation[];

export const makeFinancialAuthorityOperationComposition = (dependencies: {
  readonly proposal: ProposalOperationDependencies;
  readonly financial: FinancialAuthorityOperationDependencies;
}) => {
  const publishedDigests = new Map<FinancialAuthorityDurableOperation, string>();
  const operations = [
    ...createProposalOperations(dependencies.proposal),
    ...createFinancialAuthorityOperations(dependencies.financial, (operationId) => {
      const published = publishedDigests.get(operationId);
      if (published === undefined || !/^[a-f0-9]{64}$/u.test(published)) {
        throw new Error(`financial authority contract digest is not published: ${operationId}`);
      }
      return published;
    }),
  ];
  const registry = makeOperationRegistry(operations, {
    mintCatalogRevision: () => 'catalog_financial-authority-operations',
  });
  for (const operationId of publishedDurableOperations) {
    const published = registry.describe(OperationIdSchema.parse(operationId));
    if (published === undefined) {
      throw new Error(`financial authority contract is not registered: ${operationId}`);
    }
    publishedDigests.set(operationId, published.contractDigest);
  }
  return { registry };
};
