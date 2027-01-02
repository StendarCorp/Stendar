import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  makeOperationDispatcher,
  type GrantAuthorization,
  makeOperationRegistry,
  type DisclosureProfileBuilder,
  type OperationDispatcher,
  type OperationRegistry,
  type RecordVersionWaitResult,
  requireGrantEvidence,
} from '../contracts/assembly.js';
import {
  DECISION_PROMPT_ENVELOPE_REVISION,
  DECISION_PROMPT_V2_ENVELOPE_REVISION,
  DurableRecordReferenceSchema,
  DurableRecordReferenceWireSchema,
  FIELD_ISSUE_ENVELOPE_REVISION,
  FieldIssueWireSchema,
  MAX_FIELD_ISSUES,
  OperationIdSchema,
  RecordVersionSchema,
  SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
  SafePrincipalSummaryWireSchema,
  VerifiedPrincipalContextSchema,
  decisionPromptV2WireSchema,
  decisionPromptWireSchema,
  type DecisionPrompt,
  type DecisionPromptV2,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import {
  canonicalJsonSha256,
  containsSecretMaterial,
  CREDENTIAL_ID_PATTERN,
  FORMATTED_CREDENTIAL_SECRET_PATTERN,
  ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
} from '../contracts/index.js';
import { signedCursors } from '../contracts/signed-cursor.js';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  kindsWithShape,
  reversedBy,
  reversedBySelf,
  type OperationContract,
  type OperationReversal,
} from '../contracts/operation-contract.js';
import { identityCredentialRevokeContract } from '../identity/operations.js';
import {
  CAPABILITY_CONTROLS_NARROW_OPERATION,
  VALUATION_PARITY_DISABLE_OPERATION,
} from './provider-operations.js';
import { humanId } from '../identity/index.js';
import {
  sealCredentialSecret,
  type RevealedCredentialSecret,
} from '../identity/credentials/assembly.js';
import type { HumanSessionService } from '../identity/sessions/assembly.js';
import type { TransactionContext } from '../resources/index.js';
import {
  CONTROL_CHANGE_CATEGORIES,
  CanonicalRouteSelectorSchema,
  ROUTE_REPLACE_OPERATION,
  RouteSelectorSchema,
  UNSUPPORTED_ROUTE_SELECTOR_KINDS,
  interpretRouteSelector,
  routeMutationMaterial,
  type RouteFallback,
  type RouteMutation,
  EMERGENCY_GRANT_REVOKE_OPERATION,
  ROUTING_RETRY_OPERATION,
  ROUTES_LIST_OPERATION,
  ROUTES_HISTORY_OPERATION,
  ROUTES_REPLACE_OPERATION,
  GRANTS_READ_OPERATION,
} from './index.js';
import {
  routeAuditRecord,
  runRouteChange,
  type AuthorityPersistenceAccess,
  type createAuthorityOwner,
} from './assembly.js';
import {
  CONTROL_CHANGE_CREATE_OPERATION,
  ControlChangeProposalV2Schema,
  ControlChangeCreateProposalWireSchema,
  ControlChangeDecisionMaterialSchema,
  ControlChangeDecisionMaterialWireSchema,
  ControlChangeProposalV2WireSchema,
  ControlChangeSameTermsWireSchema,
  controlChangeRequestId,
  type ControlChangeKindV2,
  type ControlChangeRequestV2,
  CONTROL_CHANGE_READ_OPERATION,
  CONTROL_CHANGE_LIST_OPERATION,
  CONTROL_CHANGE_WITHDRAW_OPERATION,
  CONTROL_CHANGE_SAME_TERMS_OPERATION,
  CONTROL_CHANGE_CREDENTIAL_RECEIPT_OPERATION,
  ISSUANCE_SECRET_REVEAL_OPERATION,
} from './control-changes/index.js';
import type { ControlChangeOwner } from './control-changes/assembly.js';
import {
  CONTROL_CHANGE_ACCEPT_OPERATION,
  decisionChallengeFromHex,
  HexDecisionChallengeSchema,
  hexDecisionChallenge,
  DECISION_BEGIN_OPERATION,
  DECISION_DECLINE_OPERATION,
} from './decisions/index.js';
import {
  DECISION_BEGIN_SHAPES,
  discardSecret,
  type createDecisionOwner,
  type DecisionAuthority,
} from './decisions/assembly.js';
import { STANDING_AUTHORIZATION_REVOKE_OPERATION } from './standing-authorizations/index.js';

export const AUTHORITY_CONTROL_CHANGE_RECORD_TYPE = 'authority.control-change-request';
export const ISSUANCE_SECRET_REVEALED_EVENT = 'authority.issuance-secret.revealed';
export const ISSUANCE_SECRET_REVEAL_WINDOW_MILLISECONDS = 120_000;

const waitMaximumDurationMs = 30_000;
const routeHistoryLimit = 64;
const outputByteBudget = 65_536;
const cursorByteReserve = 1_024;
const listCursorWindowMs = 600_000;

const ListCursorClaimsSchema = z
  .object({
    phase: z.enum(['pending', 'terminal']),
    afterRowid: z.number().int().min(1).nullable(),
    binding: z.string(),
    expiresAt: z.number().int(),
  })
  .strict()
  .refine((claims) => claims.phase === 'terminal' || claims.afterRowid !== null);
const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];
const category = z.enum(CONTROL_CHANGE_CATEGORIES);
const token = z.string().min(1).max(256);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().min(1).max(64);
const encodedBytes = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const unsupportedSelectorKind = z.enum(UNSUPPORTED_ROUTE_SELECTOR_KINDS);

const assignmentSchema = z
  .object({
    version: z.number().int().positive(),
    selectorKey: token,
    routeRevision: z.number().int().positive(),
    assignedHumanId: token,
    humanAuthorityEpoch: z.number().int().positive(),
    status: z.enum(['active', 'invalidated']),
  })
  .strict();

const requestStateSchema = z.enum([
  'pending',
  'requester_withdrawn',
  'approval_expired',
  'accepted',
  'rejected',
]);

const requestViewSchemaFor = <Proposal>(proposal: z.ZodType<Proposal>) =>
  z
    .object({
      id: token,
      requester: SafePrincipalSummaryWireSchema,
      state: requestStateSchema,
      recordVersion: z.number().int().positive(),
      revisionDigest: digest,
      decisionEpoch: z.number().int().positive(),
      category,
      proposal,
      expiresAt: timestamp,
      assignment: assignmentSchema.nullable(),
    })
    .strict();

const requestViewV2Schema = requestViewSchemaFor(ControlChangeProposalV2WireSchema);

const promptV2Schema = decisionPromptWireSchema(ControlChangeDecisionMaterialWireSchema);

const readPromptV2Schema = decisionPromptV2WireSchema(ControlChangeDecisionMaterialWireSchema);

const fallbackSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z
    .object({
      kind: z.literal('human'),
      humanId: token,
      delayMilliseconds: z.number().int().positive(),
    })
    .strict(),
]);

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

const requestIdSchema = z.object({ requestId: token }).strict();

const accessFor = (
  audience: 'human' | 'any',
  principalClass: 'verified' | 'human-session',
  disclosureProfile: string,
  presence: 'none' | 'fresh-human-presence',
  requiredScopes: readonly string[] = [],
) => ({
  audience,
  principalClass,
  requiredScopes: [...requiredScopes],
  presence,
  disclosureProfile,
  sizeBounds: { inputBytes: 16_384, outputBytes: 65_536 },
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
  capabilityFamily: 'authority',
});

const durableReference = (recordId: string) => ({
  revision: 'durable-record-reference.v1' as const,
  kind: 'durable-record-reference' as const,
  recordType: AUTHORITY_CONTROL_CHANGE_RECORD_TYPE,
  recordId,
});

const versionEnvelope = (value: number) => ({
  revision: 'record-version.v1' as const,
  kind: 'record-version' as const,
  value,
});

const requestViewOf = <Proposal>(request: ControlChangeRequestV2, proposal: Proposal) => ({
  id: request.id,
  requester: {
    revision: SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
    kind: 'safe-principal-summary' as const,
    principalId: request.requester.id,
    principalKind: request.requester.kind,
    ...(request.requesterDisplayName === null ? {} : { displayName: request.requesterDisplayName }),
  },
  state: request.state,
  recordVersion: request.recordVersion,
  revisionDigest: request.revisionDigest,
  decisionEpoch: request.decisionEpoch,
  category: request.category,
  proposal,
  expiresAt: request.expiresAt,
  assignment:
    request.assignment === null
      ? null
      : {
          version: request.assignment.version,
          selectorKey: request.assignment.selectorKey,
          routeRevision: request.assignment.routeRevision,
          assignedHumanId: request.assignment.assignedHumanId,
          humanAuthorityEpoch: request.assignment.humanAuthorityEpoch,
          status: request.assignment.status,
        },
});

const requestViewV2 = (request: ControlChangeRequestV2) => requestViewOf(request, request.proposal);

const maximumListedRequestView = requestViewV2({
  id: controlChangeRequestId(`ccr_${'a'.repeat(32)}`),
  requester: { kind: 'agent', id: 'a'.repeat(256) },
  requesterDisplayName: 'n'.repeat(256),
  workspaceId: 'w'.repeat(128),
  category: 'financial_authority',
  proposal: ControlChangeProposalV2Schema.parse({
    kind: 'issue_credential',
    principalKind: 'automation',
    displayName: 'b'.repeat(256),
    scopes: Array.from(
      { length: 16 },
      (_, index) => `${'a'.repeat(62)}${index.toString(16).padStart(2, '0')}`,
    ),
    expiresAt: '9999-12-31T23:59:59.999Z',
  }),
  revisionDigest: 'c'.repeat(64),
  disclosureDigest: 'd'.repeat(64),
  expiresAt: '9999-12-31T23:59:59.999+14:00',
  state: 'requester_withdrawn',
  pendingReason: null,
  decisionEpoch: Number.MAX_SAFE_INTEGER,
  recordVersion: Number.MAX_SAFE_INTEGER,
  callerRequestId: 'e'.repeat(128),
  assignment: {
    version: 1,
    requestVersion: Number.MAX_SAFE_INTEGER,
    revisionDigest: 'f'.repeat(64),
    decisionEpoch: Number.MAX_SAFE_INTEGER,
    selectorKey: 'control_change_category:financial_authority',
    routeRevision: Number.MAX_SAFE_INTEGER,
    assignedHumanId: humanId('h'.repeat(128)),
    humanAuthorityEpoch: Number.MAX_SAFE_INTEGER,
    fallback: { kind: 'none' },
    runtimeInstanceId: 'r'.repeat(128),
    cause: 'initial_resolution',
    assignedAt: '9999-12-31T23:59:59.999+14:00',
    status: 'invalidated',
  },
});

const listedRequestLimit = (() => {
  const cursor = 'x'.repeat(cursorByteReserve);
  const pageBytes = (count: number): number =>
    Buffer.byteLength(
      JSON.stringify({
        kind: 'listed',
        requests: Array.from({ length: count }, () => maximumListedRequestView),
        nextCursor: cursor,
      }),
    );
  let count = 1;
  while (count < 64 && pageBytes(count + 1) <= outputByteBudget) count += 1;
  if (pageBytes(count) > outputByteBudget) {
    throw new Error('control-change list page exceeds its output bound');
  }
  return count;
})();

const publishedPromptOf = <Prompt extends DecisionPrompt | DecisionPromptV2, Material>(
  prompt: Prompt,
  material: Material,
) => ({
  ...prompt,
  allowedDecisions: [...prompt.allowedDecisions],
  material,
});

const publishedPromptV2 = <Prompt extends DecisionPrompt | DecisionPromptV2>(prompt: Prompt) =>
  publishedPromptOf(prompt, ControlChangeDecisionMaterialSchema.parse(prompt.material));

const decodeBytes = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'base64url'));

interface DecisionChallengeEncoding {
  readonly schema: z.ZodString;
  readonly encode: (challenge: Uint8Array) => string;
  readonly decode: (encoded: string) => Uint8Array;
}

interface RequestContract<View, Prompt, ReadPrompt> {
  readonly view: z.ZodType<View>;
  readonly prompt: z.ZodType<Prompt>;
  readonly readPrompt: z.ZodType<ReadPrompt>;
  readonly render: (request: ControlChangeRequestV2) => View | undefined;
  readonly renderPrompt: (prompt: DecisionPrompt) => Prompt;
  readonly renderReadPrompt: (prompt: DecisionPromptV2) => ReadPrompt;
  readonly challenge: DecisionChallengeEncoding;
}

const m3RequestContract = {
  view: requestViewV2Schema,
  prompt: promptV2Schema,
  readPrompt: readPromptV2Schema,
  render: requestViewV2,
  renderPrompt: (prompt: DecisionPrompt) => publishedPromptV2(prompt),
  renderReadPrompt: (prompt: DecisionPromptV2) => publishedPromptV2(prompt),
  challenge: {
    schema: HexDecisionChallengeSchema,
    encode: hexDecisionChallenge,
    decode: decisionChallengeFromHex,
  },
};

const canReadDecisionPrompt = (
  principal: VerifiedPrincipalContext,
  request: ControlChangeRequestV2,
): boolean =>
  principal.kind === 'human-session' &&
  (request.proposal.kind !== 'change_capability_controls' || request.state === 'pending') &&
  request.assignment !== null &&
  String(request.assignment.assignedHumanId) === String(principal.humanId);

const fallbackView = (fallback: RouteFallback) =>
  fallback.kind === 'none'
    ? { kind: 'none' as const }
    : {
        kind: 'human' as const,
        humanId: fallback.humanId,
        delayMilliseconds: fallback.delayMilliseconds,
      };

const CONTROL_CHANGE_REVERSALS = {
  issue_credential: reversedBy(identityCredentialRevokeContract.operationId),
  change_credential_scopes: reversedBy(identityCredentialRevokeContract.operationId),
  change_route_management_grant: reversedBySelf,
  create_standing_authorization: reversedBy(STANDING_AUTHORIZATION_REVOKE_OPERATION),
  change_policy: reversedBySelf,
  grant_emergency_authority: reversedBy(EMERGENCY_GRANT_REVOKE_OPERATION),
  change_valuation_settings: reversedBy(VALUATION_PARITY_DISABLE_OPERATION),
  change_capability_controls: reversedBy(CAPABILITY_CONTROLS_NARROW_OPERATION),
} as const satisfies Readonly<Record<ControlChangeKindV2, OperationReversal>>;

const requestOperationContracts = <View, Prompt, ReadPrompt>(
  contract: RequestContract<View, Prompt, ReadPrompt>,
) => {
  const requestViewContractBase = <Input, Output>(
    operationId: string,
    description: string,
    input: z.ZodType<Input>,
    output: z.ZodType<Output>,
    sharedEnvelopeRevisions: readonly string[],
    contractVersion = 2,
  ) =>
    contractBase(
      operationId,
      description,
      input,
      output,
      [...sharedEnvelopeRevisions, SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION],
      contractVersion,
    );
  const decisionInput = {
    requestId: token,
    expectedRecordVersion: z.number().int().positive(),
    expectedRevisionDigest: digest,
    expectedAssignmentVersion: z.number().int().positive(),
    sessionId: token,
    challengeId: token,
    challenge: contract.challenge.schema,
    signature: encodedBytes,
  };
  const decisionOutputFor = <Outcome extends 'accepted' | 'rejected'>(outcome: Outcome) =>
    z.union([
      z
        .object({
          kind: z.literal('decided'),
          outcome: z.literal(outcome),
          credentialId: token.nullable(),
          request: contract.view,
        })
        .strict(),
      z.object({ kind: z.literal('unknown') }).strict(),
      z.object({ kind: z.literal('forbidden') }).strict(),
      z.object({ kind: z.literal('unsupported') }).strict(),
      z.object({ kind: z.literal('authentication_required') }).strict(),
      z.object({ kind: z.literal('clock_uncertain') }).strict(),
      z
        .object({
          kind: z.enum([
            'already_decided',
            'requester_withdrawn',
            'approval_expired',
            'action_stale',
            'assignment_stale',
            'challenge_expired',
          ]),
          request: contract.view,
        })
        .strict(),
    ]);
  const decisionContract = <Input, Outcome extends 'accepted' | 'rejected'>(
    operationId: string,
    description: string,
    input: z.ZodType<Input>,
    outcome: Outcome,
    authorityEffect: OperationContract['authorityEffect'],
  ) => ({
    ...requestViewContractBase(
      operationId,
      description,
      input,
      decisionOutputFor(outcome),
      ['operation-reference.v1'],
      3,
    ),
    execution: { kind: 'immediate' as const },
    resultOutcomes: outcomesByKind({
      decided: 'succeeded' as const,
      unknown: 'refused' as const,
      forbidden: 'refused' as const,
      unsupported: 'refused' as const,
      authentication_required: 'refused' as const,
      clock_uncertain: 'refused' as const,
      already_decided: 'refused' as const,
      requester_withdrawn: 'refused' as const,
      approval_expired: 'refused' as const,
      action_stale: 'refused' as const,
      assignment_stale: 'refused' as const,
      challenge_expired: 'refused' as const,
    }),
    stateEffect: { kind: 'human-decision' as const },
    authorityEffect,
    access: accessFor('human', 'human-session', `${operationId}.result`, 'fresh-human-presence'),
    lifecycle: immediateLifecycle('not-applicable'),
  });
  const acceptInput = z.object(decisionInput).strict();
  return {
    read: {
      ...requestViewContractBase(
        CONTROL_CHANGE_READ_OPERATION,
        'Read a control-change request visible to the requester or assignee. The assignee prompt carries no decision challenge, so its challenge expiry is null. For a pending standing authorization, emergency grant or credential, the assignee also gets sameTerms: the active grants and the other pending requests with the same terms, and whether Stendar refuses to accept the request while one of those grants is active.',
        requestIdSchema,
        z.union([
          z.object({ kind: z.literal('unknown') }).strict(),
          z
            .object({
              kind: z.literal('visible'),
              request: contract.view,
              prompt: contract.readPrompt.nullable(),
              sameTerms: ControlChangeSameTermsWireSchema.nullable(),
            })
            .strict(),
        ]),
        ['operation-reference.v1', DECISION_PROMPT_V2_ENVELOPE_REVISION],
        3,
      ),
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({
        unknown: 'refused' as const,
        visible: 'succeeded' as const,
      }),
      stateEffect: { kind: 'read' as const },
      authorityEffect: { kind: 'neither' as const },
      access: accessFor('any', 'verified', 'authority.control-change.read.result', 'none'),
      lifecycle: immediateLifecycle('observed-at'),
    },
    list: {
      ...requestViewContractBase(
        CONTROL_CHANGE_LIST_OPERATION,
        'List control-change requests visible to the requester or assignee',
        z
          .object({
            cursor: z.string().min(1).max(cursorByteReserve).optional(),
          })
          .strict(),
        z.union([
          z.object({ kind: z.literal('invalid-request') }).strict(),
          z
            .object({
              kind: z.literal('listed'),
              requests: z.array(contract.view).max(listedRequestLimit),
              nextCursor: z.string().min(1).max(cursorByteReserve).nullable(),
            })
            .strict(),
        ]),
        ['operation-reference.v1', 'pagination.v1'],
      ),
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({
        'invalid-request': 'refused' as const,
        listed: 'succeeded' as const,
      }),
      stateEffect: { kind: 'read' as const },
      authorityEffect: { kind: 'neither' as const },
      access: accessFor('any', 'verified', 'authority.control-change.list.result', 'none'),
      lifecycle: {
        recovery: { kind: 'not-applicable' as const },
        wait: { kind: 'not-applicable' as const },
        pagination: {
          kind: 'opaque-cursor' as const,
          scopedToPrincipal: true as const,
          expiring: true as const,
        },
        freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
        cancellationRequest: { kind: 'not-applicable' as const },
        stableInvocationRejectionCodes: invocationRejectionCodes,
      },
    },
    withdraw: {
      ...requestViewContractBase(
        CONTROL_CHANGE_WITHDRAW_OPERATION,
        'Withdraw a pending control-change request for its requester',
        requestIdSchema,
        z.union([
          z.object({ kind: z.literal('unknown') }).strict(),
          z.object({ kind: z.literal('forbidden') }).strict(),
          z
            .object({
              kind: z.enum(['already_decided', 'approval_expired', 'requester_withdrawn']),
              request: contract.view,
            })
            .strict(),
        ]),
        ['operation-reference.v1'],
      ),
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({
        unknown: 'refused' as const,
        forbidden: 'refused' as const,
        already_decided: 'refused' as const,
        approval_expired: 'refused' as const,
        requester_withdrawn: 'succeeded' as const,
      }),
      stateEffect: { kind: 'mutation' as const },
      authorityEffect: { kind: 'neither' as const },
      access: accessFor('any', 'verified', 'authority.control-change.withdraw.result', 'none'),
      lifecycle: immediateLifecycle('not-applicable'),
    },
    begin: {
      ...requestViewContractBase(
        DECISION_BEGIN_OPERATION,
        'Begin a human decision challenge for the assigned control-change request',
        z
          .object({
            requestId: token,
            sessionId: token,
            proof: sessionProofSchema,
          })
          .strict(),
        z.union([
          z
            .object({
              kind: z.literal('begun'),
              challengeId: token,
              challenge: contract.challenge.schema,
              expiresAt: timestamp,
              prompt: contract.prompt,
            })
            .strict(),
          z.object({ kind: z.enum(kindsWithShape(DECISION_BEGIN_SHAPES, 'bare')) }).strict(),
          z
            .object({
              kind: z.enum(kindsWithShape(DECISION_BEGIN_SHAPES, 'with-request')),
              request: contract.view,
            })
            .strict(),
        ]),
        ['operation-reference.v1', DECISION_PROMPT_ENVELOPE_REVISION],
      ),
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({
        begun: 'succeeded' as const,
        unknown: 'refused' as const,
        authentication_required: 'refused' as const,
        challenge_limit: 'refused' as const,
        challenge_capacity: 'refused' as const,
        clock_uncertain: 'refused' as const,
        material_changed: 'refused' as const,
        approval_expired: 'refused' as const,
        requester_withdrawn: 'refused' as const,
        already_decided: 'refused' as const,
        assignment_stale: 'refused' as const,
      }),
      stateEffect: { kind: 'mutation' as const },
      authorityEffect: { kind: 'neither' as const },
      access: accessFor(
        'human',
        'human-session',
        'authority.decision.begin.result',
        'fresh-human-presence',
      ),
      lifecycle: immediateLifecycle('not-applicable'),
    },
    accept: decisionContract(
      CONTROL_CHANGE_ACCEPT_OPERATION,
      'Accept a control-change request as its assigned human. The answer is action_stale when the request has moved on since the prompt, which includes an active grant that already has the terms of a standing authorization or emergency grant request, because Stendar accepts no second one while that grant stays active.',
      acceptInput,
      'accepted',
      grantsReversedBy(
        CONTROL_CHANGE_REVERSALS.issue_credential,
        ...Object.values(CONTROL_CHANGE_REVERSALS),
      ),
    ),
    decline: decisionContract(
      DECISION_DECLINE_OPERATION,
      'Reject a control-change request or request changes to it as its assigned human',
      z.object({ ...decisionInput, outcome: z.enum(['rejected', 'changes_requested']) }).strict(),
      'rejected',
      { kind: 'reduces' },
    ),
    retry: {
      ...requestViewContractBase(
        ROUTING_RETRY_OPERATION,
        'Retry routing for an unassigned control-change request',
        z
          .object({
            requestId: token,
            expectedRecordVersion: z.number().int().positive(),
            expectedRevisionDigest: digest,
          })
          .strict(),
        z.union([
          z.object({ kind: z.literal('unknown') }).strict(),
          z.object({ kind: z.literal('forbidden') }).strict(),
          z.object({ kind: z.literal('invalid-request') }).strict(),
          z
            .object({
              kind: z.enum([
                'already_decided',
                'approval_expired',
                'requester_withdrawn',
                'assignment-exists',
                'stale',
                'unavailable',
                'assigned',
              ]),
              request: contract.view,
            })
            .strict(),
        ]),
        ['operation-reference.v1'],
      ),
      execution: { kind: 'immediate' as const },
      resultOutcomes: outcomesByKind({
        unknown: 'refused' as const,
        forbidden: 'refused' as const,
        'invalid-request': 'refused' as const,
        already_decided: 'refused' as const,
        approval_expired: 'refused' as const,
        requester_withdrawn: 'refused' as const,
        'assignment-exists': 'succeeded' as const,
        stale: 'refused' as const,
        unavailable: 'refused' as const,
        assigned: 'succeeded' as const,
      }),
      stateEffect: { kind: 'mutation' as const },
      authorityEffect: { kind: 'neither' as const },
      access: accessFor('human', 'human-session', 'authority.routing.retry.result', 'none'),
      lifecycle: immediateLifecycle('not-applicable'),
    },
    acceptInput,
  };
};

type RequestState = z.output<typeof requestStateSchema>;

const statesBesideKind: Readonly<Record<string, readonly RequestState[]>> = {
  already_decided: ['accepted', 'rejected'],
  approval_expired: ['approval_expired'],
  requester_withdrawn: ['requester_withdrawn'],
};

export const statesOneRequestState = (answer: {
  readonly kind: string;
  readonly outcome?: string;
  readonly request: { readonly state: RequestState };
}): boolean =>
  answer.outcome === undefined
    ? (statesBesideKind[answer.kind] ?? ['pending']).includes(answer.request.state)
    : answer.outcome === answer.request.state;

interface StatedPrompt {
  readonly requestKind: string;
  readonly challengeExpiresAt: string | null;
  readonly material: { readonly kind: string };
}

const namesItsMaterial = ({ requestKind, material }: StatedPrompt): boolean =>
  requestKind === material.kind;

export const beginsOneDecision = ({
  expiresAt,
  prompt,
}: {
  readonly expiresAt: string;
  readonly prompt: StatedPrompt;
}): boolean => expiresAt === prompt.challengeExpiresAt && namesItsMaterial(prompt);

export const promptsForItsRequest = ({
  request,
  prompt,
}: Pick<
  Extract<
    z.output<(typeof controlChangeRequestContracts)['read']['output']>,
    { readonly kind: 'visible' }
  >,
  'request' | 'prompt'
>): boolean => {
  if (prompt === null) return true;
  const { assignment, requester } = request;
  if (assignment === null) return false;
  const material: Readonly<Record<string, unknown>> = prompt.material;
  return (
    isDeepStrictEqual(
      {
        requestId: prompt.requestId,
        requestKind: prompt.requestKind,
        requestVersion: prompt.requestVersion,
        actor: prompt.actor,
        route: prompt.route,
        expiresAt: prompt.expiresAt,
        revisionDigest: prompt.revisionDigest,
        authorityRequested: prompt.authorityRequested,
      },
      {
        requestId: request.id,
        requestKind: request.proposal.kind,
        requestVersion: request.recordVersion,
        actor: { kind: requester.principalKind, id: requester.principalId },
        route: {
          selectorKey: assignment.selectorKey,
          routeRevision: assignment.routeRevision,
          assignedHumanId: assignment.assignedHumanId,
          assignmentVersion: assignment.version,
        },
        expiresAt: request.expiresAt,
        revisionDigest: request.revisionDigest,
        authorityRequested: request.category,
      },
    ) &&
    Object.entries(request.proposal).every(([field, value]) =>
      isDeepStrictEqual(material[field], value),
    )
  );
};

export const controlChangeRequestContracts = requestOperationContracts(m3RequestContract);

const credentialIdSchema = z.string().regex(CREDENTIAL_ID_PATTERN);
const issuanceSecretSchema = z.string().regex(FORMATTED_CREDENTIAL_SECRET_PATTERN);

export const routesHistoryContract = {
  ...contractBase(
    ROUTES_HISTORY_OPERATION,
    'Read approval route revision history',
    z.object({ selector: RouteSelectorSchema }).strict(),
    z.union([
      z
        .object({
          kind: z.literal('history'),
          revisions: z
            .array(
              z
                .object({
                  selectorKey: token,
                  revision: z.number().int().positive(),
                  mutation: z.enum(['replace', 'remove']),
                  primaryHumanId: token.nullable(),
                  fallback: fallbackSchema,
                  actorHumanId: token,
                  challengeId: token,
                })
                .strict(),
            )
            .max(routeHistoryLimit),
        })
        .strict(),
      z
        .object({
          kind: z.literal('unsupported-selector'),
          selectorKind: unsupportedSelectorKind,
        })
        .strict(),
      z.object({ kind: z.literal('invalid-selector') }).strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    history: 'succeeded' as const,
    'unsupported-selector': 'refused' as const,
    'invalid-selector': 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('human', 'human-session', 'authority.routes.history.result', 'none'),
  lifecycle: immediateLifecycle('observed-at'),
};

export const grantsReadContract = {
  ...contractBase(
    GRANTS_READ_OPERATION,
    'Read approval-routing grants for the human principal',
    z.object({}).strict(),
    z
      .object({
        kind: z.literal('read'),
        grants: z
          .array(
            z
              .object({
                id: token,
                humanId: token,
                permission: z.literal('approval_routing:manage'),
                scope: z.literal('global'),
                revokedAt: timestamp.nullable(),
              })
              .strict(),
          )
          .max(32),
      })
      .strict(),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ read: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('human', 'human-session', 'authority.grants.read.result', 'none'),
  lifecycle: immediateLifecycle('observed-at'),
};

export const issuanceSecretRevealContract = {
  ...contractBase(
    ISSUANCE_SECRET_REVEAL_OPERATION,
    'Reveal one parked credential secret to the deciding human session',
    z.object({ credentialId: credentialIdSchema }).strict(),
    z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('revealed'),
          credentialId: credentialIdSchema,
          secret: issuanceSecretSchema,
        })
        .strict(),
      z
        .object({
          kind: z.literal('already_revealed'),
          credentialId: credentialIdSchema,
        })
        .strict(),
      z
        .object({
          kind: z.literal('expired'),
          credentialId: credentialIdSchema,
        })
        .strict(),
      z.object({ kind: z.literal('unknown') }).strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    revealed: 'succeeded' as const,
    already_revealed: 'refused' as const,
    expired: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('human', 'human-session', ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE, 'none'),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const controlChangeCredentialReceiptContract = {
  ...contractBase(
    CONTROL_CHANGE_CREDENTIAL_RECEIPT_OPERATION,
    'Name the exact credential that an accepted credential request issued, for a human who can read the request. A pending request is reported as pending, so no credential is named while the decision can still change.',
    requestIdSchema,
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('unknown') }).strict(),
      z.object({ kind: z.literal('pending') }).strict(),
      z
        .object({
          kind: z.literal('issued'),
          credentialId: credentialIdSchema,
        })
        .strict(),
      z
        .object({
          kind: z.literal('not-issued'),
          state: requestStateSchema.exclude(['pending']),
        })
        .strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    unknown: 'refused' as const,
    pending: 'succeeded' as const,
    issued: 'succeeded' as const,
    'not-issued': 'succeeded' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(
    'human',
    'human-session',
    'authority.control-change.credential-receipt.result',
    'none',
  ),
  lifecycle: immediateLifecycle('observed-at'),
};

export const keysItsSelector = (route: {
  readonly selector: z.output<typeof CanonicalRouteSelectorSchema>;
  readonly selectorKey: string;
}): boolean => {
  const interpreted = interpretRouteSelector(route.selector);
  return interpreted.kind === 'supported' && interpreted.selectorKey === route.selectorKey;
};

export const routesListContract = {
  ...contractBase(
    ROUTES_LIST_OPERATION,
    'List active approval routes',
    z.object({}).strict(),
    z
      .object({
        kind: z.literal('listed'),
        routes: z
          .array(
            z
              .object({
                selector: CanonicalRouteSelectorSchema,
                selectorKey: token,
                revision: z.number().int().positive(),
                primaryHumanId: token,
                fallback: fallbackSchema,
                broken: z.boolean(),
              })
              .strict(),
          )
          .max(64),
      })
      .strict(),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ listed: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('human', 'human-session', 'authority.routes.list.result', 'none'),
  lifecycle: immediateLifecycle('observed-at'),
};

export const routesReplaceContract = {
  ...contractBase(
    ROUTES_REPLACE_OPERATION,
    'Replace an approval route with a fresh human challenge',
    z
      .object({
        selector: RouteSelectorSchema,
        expectedRevision: z.number().int().positive().nullable(),
        primaryHumanId: token,
        fallback: fallbackSchema,
        challengeId: token,
        signature: encodedBytes,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('replaced'),
          selectorKey: token,
          revision: z.number().int().positive(),
        })
        .strict(),
      z.object({ kind: z.literal('forbidden') }).strict(),
      z.object({ kind: z.literal('authentication_required') }).strict(),
      z.object({ kind: z.literal('clock_uncertain') }).strict(),
      z
        .object({
          kind: z.literal('unsupported-selector'),
          selectorKind: unsupportedSelectorKind,
        })
        .strict(),
      z.object({ kind: z.literal('invalid-selector') }).strict(),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.enum([
            'challenge-mismatch',
            'inactive-human',
            'unknown-human',
            'fallback-equals-primary',
            'single-human-fallback',
            'stale-revision',
            'invalid-delay',
            'invalid-revision',
            'invalid-recorded-at',
          ]),
        })
        .strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    replaced: 'succeeded' as const,
    forbidden: 'refused' as const,
    authentication_required: 'refused' as const,
    clock_uncertain: 'refused' as const,
    'unsupported-selector': 'refused' as const,
    'invalid-selector': 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'authority-change' as const },
  authorityEffect: grantsReversedBy(reversedBySelf),
  access: accessFor(
    'human',
    'human-session',
    'authority.routes.replace.result',
    'fresh-human-presence',
  ),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const controlChangeCreateContract = {
  ...contractBase(
    CONTROL_CHANGE_CREATE_OPERATION,
    'Create an inert control-change request for the verified principal. When the request is assigned to the calling human, the answer also carries sameTerms: the active grants and the other pending requests with the terms of a standing authorization, emergency grant or credential request, and whether Stendar refuses to accept the request while such a grant is active. Every other caller gets sameTerms: null.',
    z
      .object({
        idempotencyKey: token,
        callerRequestId: token,
        proposal: ControlChangeCreateProposalWireSchema,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('accepted'),
          record: DurableRecordReferenceWireSchema,
          version: RecordVersionSchema,
          request: requestViewV2Schema,
          sameTerms: ControlChangeSameTermsWireSchema.nullable(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.enum([
            'invalid-request',
            'idempotency-mismatch',
            'clock-uncertain',
            'admission-limited',
          ]),
          limit: z.enum(['principal', 'credential']).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.literal('invalid-request'),
          fieldIssues: z.array(FieldIssueWireSchema).min(1).max(MAX_FIELD_ISSUES),
        })
        .strict(),
    ]),
    [
      'operation-reference.v1',
      'durable-record-reference.v1',
      'record-version.v1',
      FIELD_ISSUE_ENVELOPE_REVISION,
      SAFE_PRINCIPAL_SUMMARY_ENVELOPE_REVISION,
    ],
    4,
  ),
  execution: {
    kind: 'durable' as const,
    idempotencyKey: 'required' as const,
    callerRequestId: 'required' as const,
  },
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'inert-create' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('any', 'verified', 'authority.control-change.create.result', 'none'),
  lifecycle: {
    recovery: {
      kind: 'idempotency-binding' as const,
      binding: 'principal-operation-key' as const,
      mismatch: 'reject' as const,
    },
    wait: {
      kind: 'bounded-record-observation' as const,
      maximumDurationMs: waitMaximumDurationMs,
      disconnectEffect: 'none' as const,
    },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: invocationRejectionCodes,
  },
};

export const controlChangeSameTermsContract = {
  ...contractBase(
    CONTROL_CHANGE_SAME_TERMS_OPERATION,
    'Report the active grants and the pending requests that already have the terms of a proposed standing authorization, emergency grant or credential, for the human session that would create the request. The answer creates nothing and writes nothing. A proposal with no grant terms, and every caller that is not a human session, get sameTerms: null.',
    z.object({ proposal: ControlChangeCreateProposalWireSchema }).strict(),
    z.union([
      z.object({ kind: z.literal('invalid-request') }).strict(),
      z
        .object({
          kind: z.literal('previewed'),
          sameTerms: ControlChangeSameTermsWireSchema.nullable(),
        })
        .strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    'invalid-request': 'refused' as const,
    previewed: 'succeeded' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor('any', 'verified', 'authority.control-change.same-terms.result', 'none'),
  lifecycle: immediateLifecycle('observed-at'),
};

export interface AuthorityOperationDependencies {
  readonly controlChanges: ControlChangeOwner;
  readonly decisions: ReturnType<typeof createDecisionOwner>;
  readonly authority: ReturnType<typeof createAuthorityOwner>;
  readonly sessions: HumanSessionService;
  readonly access: AuthorityPersistenceAccess;
  readonly appendRouteAudit: (
    context: TransactionContext,
    record: ReturnType<typeof routeAuditRecord>,
  ) => void;
  readonly now: () => number;
  readonly monotonicNow: () => number | Promise<number>;
  readonly readClock: () => 'trusted' | 'clock_uncertain' | Promise<'trusted' | 'clock_uncertain'>;
  readonly contractDigest: () => string;
  readonly appendIssuanceAudit: (record: {
    readonly id: string;
    readonly recordedAt: string;
    readonly scope: string;
    readonly eventType: typeof ISSUANCE_SECRET_REVEALED_EVENT;
    readonly evidence: {
      readonly credentialId: string;
      readonly humanId: string;
      readonly sessionId: string;
    };
    readonly actorId: string;
    readonly subjectCredentialIds: readonly [string];
  }) => Promise<void>;
}

const authorityOperations = (dependencies: AuthorityOperationDependencies) => {
  const pendingIssuanceSecrets = new Map<
    string,
    {
      readonly humanId: string;
      readonly sessionId: string;
      readonly expiresAtMonotonic: number;
      readonly secret: RevealedCredentialSecret;
    }
  >();
  const issuanceTombstones = new Map<
    string,
    {
      readonly humanId: string;
      readonly sessionId: string;
      readonly kind: 'already_revealed' | 'expired';
    }
  >();
  let revealQueue: Promise<void> = Promise.resolve();
  const enqueueReveal = <T>(work: () => Promise<T>): Promise<T> => {
    const run = revealQueue.then(work, work);
    revealQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const releaseIssuanceForSession = (sessionId: string) => {
    for (const [credentialId, parked] of pendingIssuanceSecrets) {
      if (parked.sessionId !== sessionId) continue;
      discardSecret(parked.secret);
      pendingIssuanceSecrets.delete(credentialId);
    }
    for (const [credentialId, tombstone] of issuanceTombstones) {
      if (tombstone.sessionId === sessionId) issuanceTombstones.delete(credentialId);
    }
  };
  const sweepExpiredIssuanceSecrets = (now: number) => {
    for (const [credentialId, parked] of pendingIssuanceSecrets) {
      if (now < parked.expiresAtMonotonic) continue;
      discardSecret(parked.secret);
      pendingIssuanceSecrets.delete(credentialId);
      issuanceTombstones.set(credentialId, {
        humanId: parked.humanId,
        sessionId: parked.sessionId,
        kind: 'expired',
      });
    }
  };
  dependencies.sessions.observeSessionRelease((released) => {
    releaseIssuanceForSession(released.sessionId);
  });
  const parkIssuanceSecret = async (input: {
    readonly credentialId: string;
    readonly humanId: string;
    readonly sessionId: string;
    readonly secret: RevealedCredentialSecret;
  }): Promise<void> => {
    let revealedAt: number;
    try {
      revealedAt = await dependencies.monotonicNow();
    } catch {
      discardSecret(input.secret);
      return;
    }
    const previous = pendingIssuanceSecrets.get(input.credentialId);
    if (previous !== undefined) discardSecret(previous.secret);
    pendingIssuanceSecrets.set(input.credentialId, {
      humanId: input.humanId,
      sessionId: input.sessionId,
      expiresAtMonotonic: revealedAt + ISSUANCE_SECRET_REVEAL_WINDOW_MILLISECONDS,
      secret: input.secret,
    });
    const current = await Effect.runPromise(dependencies.sessions.readSession(input.sessionId));
    if (current.kind !== 'session') releaseIssuanceForSession(input.sessionId);
  };
  const principal = (
    context: unknown,
  ): VerifiedPrincipalContext | { readonly kind: 'unverified' } => {
    const parsed = VerifiedPrincipalContextSchema.safeParse(context);
    return parsed.success ? parsed.data : { kind: 'unverified' };
  };
  const listBinding = (caller: VerifiedPrincipalContext): string =>
    canonicalJsonSha256(
      caller.kind === 'human-session'
        ? {
            principalId: caller.humanId,
            principalKind: 'human',
            workspaceId: caller.workspaceId,
          }
        : {
            principalId: caller.principalId,
            principalKind: caller.principalKind,
            workspaceId: caller.workspaceId,
          },
    );
  const listCursors = signedCursors({
    claims: ListCursorClaimsSchema,
    windowMilliseconds: listCursorWindowMs,
  });
  const holdsRoutingGrant = async (human: VerifiedPrincipalContext): Promise<boolean> => {
    if (human.kind !== 'human-session') return false;
    const grants = await Effect.runPromise(
      dependencies.authority.readGrants(humanId(human.humanId)),
    );
    return grants.filter((grant) => grant.revokedAt === null).length === 1;
  };

  const create = defineOperation({
    contract: controlChangeCreateContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.controlChanges.create({
          principal: context,
          body: {
            idempotencyKey: input.idempotencyKey,
            callerRequestId: input.callerRequestId,
            operationId: CONTROL_CHANGE_CREATE_OPERATION,
            operationContractDigest: dependencies.contractDigest(),
            proposal: input.proposal,
          },
        }),
      );
      if (result.kind !== 'accepted') return result;
      const caller = principal(context);
      return {
        kind: 'accepted' as const,
        record: durableReference(result.request.id),
        version: versionEnvelope(result.request.recordVersion),
        request: requestViewV2(result.request),
        sameTerms:
          caller.kind !== 'unverified' && canReadDecisionPrompt(caller, result.request)
            ? await Effect.runPromise(
                dependencies.controlChanges.sameTerms(context, result.request.id),
              )
            : null,
      };
    },
  });

  const sameTermsPreview = defineOperation({
    contract: controlChangeSameTermsContract,
    handler: async (input, context) => {
      const caller = principal(context);
      if (caller.kind !== 'human-session') return { kind: 'previewed' as const, sameTerms: null };
      return Effect.runPromise(
        dependencies.controlChanges.sameTermsForProposal(context, input.proposal),
      );
    },
  });

  const defineRequestOperations = <View, Prompt, ReadPrompt>(
    contract: RequestContract<View, Prompt, ReadPrompt>,
    contracts: ReturnType<typeof requestOperationContracts<View, Prompt, ReadPrompt>>,
  ) => {
    const viewOf = (request: ControlChangeRequestV2): View => {
      const view = contract.render(request);
      if (view === undefined) {
        throw new TypeError(
          `control-change kind ${request.proposal.kind} is outside the published contract`,
        );
      }
      return view;
    };

    const read = defineOperation({
      contract: contracts.read,
      handler: async (input, context) => {
        const result = await Effect.runPromise(
          dependencies.controlChanges.read(context, input.requestId),
        );
        if (result.kind !== 'visible') return { kind: 'unknown' as const };
        const view = contract.render(result.request);
        if (view === undefined) return { kind: 'unknown' as const };
        const caller = principal(context);
        const assignee =
          caller.kind !== 'unverified' && canReadDecisionPrompt(caller, result.request);
        return {
          kind: 'visible' as const,
          request: view,
          prompt: assignee
            ? contract.renderReadPrompt(
                await Effect.runPromise(dependencies.decisions.readPrompt(result.request)),
              )
            : null,
          sameTerms: assignee
            ? await Effect.runPromise(
                dependencies.controlChanges.sameTerms(context, input.requestId),
              )
            : null,
        };
      },
    });

    const list = defineOperation({
      contract: contracts.list,
      handler: async (input, context) => {
        const caller = principal(context);
        if (caller.kind === 'unverified') return { kind: 'invalid-request' as const };
        const now = dependencies.now();
        if (!Number.isSafeInteger(now)) return { kind: 'invalid-request' as const };
        let position: {
          readonly phase: 'pending' | 'terminal';
          readonly afterRowid: number | null;
        } = { phase: 'pending', afterRowid: null };
        if (input.cursor !== undefined) {
          const opened = listCursors.open(input.cursor, now);
          if (opened.kind === 'invalid' || opened.claims.binding !== listBinding(caller)) {
            return { kind: 'invalid-request' as const };
          }
          position = { phase: opened.claims.phase, afterRowid: opened.claims.afterRowid };
        }
        const result = await Effect.runPromise(
          dependencies.controlChanges.listVisible(context, {
            ...position,
            limit: listedRequestLimit,
          }),
        );
        if (result.kind !== 'listed') return result;
        let count = result.entries.length;
        let continuation = result.continuation;
        const renderedViews = (size: number) =>
          result.entries.slice(0, size).flatMap((entry) => {
            const view = contract.render(entry.request);
            return view === undefined ? [] : [view];
          });
        const encoded = (size: number, cursor: string | null): number =>
          Buffer.byteLength(
            JSON.stringify({
              kind: 'listed',
              requests: renderedViews(size),
              nextCursor: cursor,
            }),
          );
        while (
          count > 0 &&
          encoded(count, continuation === null ? null : 'x'.repeat(cursorByteReserve)) >
            outputByteBudget
        ) {
          count -= 1;
          const last = result.entries[count - 1];
          continuation = last === undefined ? null : { phase: last.phase, afterRowid: last.rowid };
        }
        const nextCursor =
          continuation === null
            ? null
            : listCursors.seal({
                binding: listBinding(caller),
                ...continuation,
                expiresAt: now + listCursorWindowMs,
              });
        if (nextCursor !== null && nextCursor.length > cursorByteReserve) {
          return { kind: 'invalid-request' as const };
        }
        return {
          kind: 'listed' as const,
          requests: renderedViews(count),
          nextCursor,
        };
      },
    });

    const withdraw = defineOperation({
      contract: contracts.withdraw,
      handler: async (input, context) => {
        const result = await Effect.runPromise(
          dependencies.controlChanges.withdraw(context, input.requestId),
        );
        if (result.kind === 'unknown' || result.kind === 'forbidden') return { kind: result.kind };
        return { kind: result.kind, request: viewOf(result.request) };
      },
    });

    const begin = defineOperation({
      contract: contracts.begin,
      handler: async (input, context) => {
        const result = await Effect.runPromise(
          dependencies.decisions.beginDecision({
            principal: context,
            requestId: input.requestId,
            sessionId: input.sessionId,
            proof: {
              ...input.proof,
              signature: decodeBytes(input.proof.signature),
            },
          }),
        );
        if (result.kind === 'begun') {
          return {
            kind: 'begun' as const,
            challengeId: result.challengeId,
            challenge: contract.challenge.encode(result.challenge),
            expiresAt: result.expiresAt,
            prompt: contract.renderPrompt(result.prompt),
          };
        }
        if (!('request' in result)) return { kind: result.kind };
        return { kind: result.kind, request: viewOf(result.request) };
      },
    });

    const { acceptInput } = contracts;
    const decideWith = async (
      input: z.infer<typeof acceptInput>,
      context: unknown,
      authority: DecisionAuthority,
    ) => {
      const result = await Effect.runPromise(
        dependencies.decisions.decide({
          ...authority,
          principal: context,
          requestId: input.requestId,
          expectedRecordVersion: input.expectedRecordVersion,
          expectedRevisionDigest: input.expectedRevisionDigest,
          expectedAssignmentVersion: input.expectedAssignmentVersion,
          sessionId: input.sessionId,
          challengeId: input.challengeId,
          challenge: contract.challenge.decode(input.challenge),
          signature: decodeBytes(input.signature),
        }),
      );
      if (result.kind === 'decided') {
        const caller = principal(context);
        if (result.secret !== null && result.credentialId !== null) {
          if (caller.kind === 'human-session' && caller.sessionId === input.sessionId) {
            await parkIssuanceSecret({
              credentialId: result.credentialId,
              humanId: caller.humanId,
              sessionId: caller.sessionId,
              secret: result.secret,
            });
          } else {
            discardSecret(result.secret);
          }
        }
        return {
          kind: 'decided' as const,
          outcome: result.outcome,
          credentialId: result.credentialId,
          request: viewOf(result.request),
        };
      }
      if (!('request' in result)) return { kind: result.kind };
      return { kind: result.kind, request: viewOf(result.request) };
    };

    const decidedAs = <Outcome extends 'accepted' | 'rejected'>(
      outcome: Outcome,
      result: Awaited<ReturnType<typeof decideWith>>,
    ) => {
      if (result.kind !== 'decided') return result;
      if (result.outcome !== outcome) {
        throw new TypeError(`decision recorded ${result.outcome} for a ${outcome} operation`);
      }
      return { ...result, outcome };
    };

    const accept = defineOperation({
      contract: contracts.accept,
      handler: async (input, context, grant) =>
        decidedAs(
          'accepted',
          await decideWith(input, context, {
            outcome: 'accepted',
            grant: requireGrantEvidence(grant),
          }),
        ),
    });

    const decline = defineOperation({
      contract: contracts.decline,
      handler: async (input, context) =>
        decidedAs('rejected', await decideWith(input, context, { outcome: input.outcome })),
    });

    const retry = defineOperation({
      contract: contracts.retry,
      handler: async (input, context) => {
        const result = await Effect.runPromise(
          dependencies.controlChanges.retryRouting({ principal: context, body: input }),
        );
        if (
          result.kind === 'unknown' ||
          result.kind === 'forbidden' ||
          result.kind === 'invalid-request'
        ) {
          return { kind: result.kind };
        }
        return { kind: result.kind, request: viewOf(result.request) };
      },
    });

    return { read, list, withdraw, begin, accept, decline, retry };
  };
  const { read, list, withdraw, begin, accept, decline, retry } = defineRequestOperations(
    m3RequestContract,
    controlChangeRequestContracts,
  );

  const listRoutes = defineOperation({
    contract: routesListContract,
    handler: async () => {
      const routes = await Effect.runPromise(dependencies.authority.listRoutes());
      return {
        kind: 'listed' as const,
        routes: routes.map((route) => ({
          selector: route.selector,
          selectorKey: route.selectorKey,
          revision: route.revision,
          primaryHumanId: route.primaryHumanId,
          fallback: fallbackView(route.fallback),
          broken: route.broken,
        })),
      };
    },
  });

  const routeHistory = defineOperation({
    contract: routesHistoryContract,
    handler: async (input) => {
      const result = await Effect.runPromise(
        dependencies.authority.readRouteHistory(input.selector),
      );
      if (result.kind !== 'history') return result;
      return {
        kind: 'history' as const,
        revisions: result.revisions.slice(-routeHistoryLimit).map((revision) => ({
          selectorKey: revision.selectorKey,
          revision: revision.revision,
          mutation: revision.mutation,
          primaryHumanId: revision.primaryHumanId,
          fallback: fallbackView(revision.fallback),
          actorHumanId: revision.actorHumanId,
          challengeId: revision.challengeId,
        })),
      };
    },
  });

  const replaceRoute = defineOperation({
    contract: routesReplaceContract,
    handler: async (input, context, grant) => {
      const caller = principal(context);
      if (caller.kind !== 'human-session' || !(await holdsRoutingGrant(caller))) {
        return { kind: 'forbidden' as const };
      }
      if ((await dependencies.readClock()) !== 'trusted')
        return { kind: 'clock_uncertain' as const };
      const now = dependencies.now();
      if (!Number.isSafeInteger(now)) return { kind: 'clock_uncertain' as const };
      let fallback: RouteFallback;
      try {
        fallback =
          input.fallback.kind === 'none'
            ? { kind: 'none' }
            : {
                kind: 'human',
                humanId: humanId(input.fallback.humanId),
                delayMilliseconds: input.fallback.delayMilliseconds,
              };
      } catch {
        return { kind: 'rejected' as const, reason: 'unknown-human' as const };
      }
      const actor = humanId(caller.humanId);
      const mutation: RouteMutation = {
        operation: ROUTE_REPLACE_OPERATION,
        selector: input.selector,
        expectedRevision: input.expectedRevision,
        primaryHumanId: input.primaryHumanId,
        fallback,
      };
      const material = routeMutationMaterial(mutation);
      if (!('digest0' in material)) return material;
      const signature = decodeBytes(input.signature);
      const result = await Effect.runPromise(
        runRouteChange({
          grant: requireGrantEvidence(grant),
          routeTransaction: dependencies.sessions.resource,
          access: dependencies.access,
          mutation,
          challenge: {
            challengeId: input.challengeId,
            humanId: actor,
            operation: mutation.operation,
            materialVersions: material,
          },
          consumeChallenge: (transaction, evidence) =>
            dependencies.sessions.consumeDecisionChallenge(transaction, {
              challengeId: evidence.challengeId,
              signature,
              operation: evidence.operation,
              materialVersions: evidence.materialVersions,
              humanId: evidence.humanId,
              sessionId: caller.sessionId,
              callerClock: 'transaction-only',
            }),
          appendAudit: dependencies.appendRouteAudit,
          recordedAt: new Date(now).toISOString(),
        }),
      );
      if (result.kind === 'challenge-refused') {
        return result.reason === 'clock-uncertain'
          ? { kind: 'clock_uncertain' as const }
          : { kind: 'authentication_required' as const };
      }
      if (result.kind === 'replaced') {
        return {
          kind: 'replaced' as const,
          selectorKey: result.selectorKey,
          revision: result.revision,
        };
      }
      if (result.kind === 'rejected' && result.reason === 'missing-grant') {
        return { kind: 'forbidden' as const };
      }
      if (result.kind === 'rejected' && result.reason === 'authentication-required') {
        return { kind: 'authentication_required' as const };
      }
      if (result.kind === 'removed') {
        throw new Error('route replace returned removal');
      }
      return result;
    },
  });

  const readGrants = defineOperation({
    contract: grantsReadContract,
    handler: async (_input, context) => {
      const caller = principal(context);
      if (caller.kind !== 'human-session') {
        throw new TypeError('approval-routing grants are read for a human session');
      }
      const grants = await Effect.runPromise(
        dependencies.authority.readGrants(humanId(caller.humanId)),
      );
      return {
        kind: 'read' as const,
        grants: grants.map((grant) => ({
          id: grant.id,
          humanId: grant.humanId,
          permission: grant.permission,
          scope: grant.scope,
          revokedAt: grant.revokedAt,
        })),
      };
    },
  });

  const reveal = defineOperation({
    contract: issuanceSecretRevealContract,
    handler: async (input, context) =>
      enqueueReveal(async () => {
        const caller = principal(context);
        if (caller.kind !== 'human-session') return { kind: 'unknown' as const };
        const now = await dependencies.monotonicNow();
        sweepExpiredIssuanceSecrets(now);
        const parked = pendingIssuanceSecrets.get(input.credentialId);
        const tombstone = issuanceTombstones.get(input.credentialId);
        const sameSession = (humanId: string, sessionId: string) =>
          humanId === caller.humanId && sessionId === caller.sessionId;
        const sessionLive = async (): Promise<boolean> => {
          const current = await Effect.runPromise(
            dependencies.sessions.readSession(caller.sessionId),
          );
          return current.kind === 'session';
        };
        if (parked !== undefined && sameSession(parked.humanId, parked.sessionId)) {
          if (!(await sessionLive())) {
            discardSecret(parked.secret);
            pendingIssuanceSecrets.delete(input.credentialId);
            issuanceTombstones.delete(input.credentialId);
            return { kind: 'unknown' as const };
          }
          pendingIssuanceSecrets.delete(input.credentialId);
          let secret: string;
          try {
            secret = parked.secret.reveal();
          } catch {
            return { kind: 'unknown' as const };
          }
          const revealed = {
            kind: 'revealed' as const,
            credentialId: input.credentialId,
            secret,
          };
          if (
            containsSecretMaterial(
              revealed,
              new Set(),
              false,
              ISSUANCE_SECRET_SINGLE_REVEAL_PROFILE,
            )
          ) {
            throw new Error('issuance secret disclosure rejected');
          }
          try {
            await dependencies.appendIssuanceAudit({
              id: `ais_${randomBytes(16).toString('hex')}`,
              recordedAt: new Date(dependencies.now()).toISOString(),
              scope: caller.workspaceId,
              eventType: ISSUANCE_SECRET_REVEALED_EVENT,
              evidence: {
                credentialId: input.credentialId,
                humanId: caller.humanId,
                sessionId: caller.sessionId,
              },
              actorId: caller.humanId,
              subjectCredentialIds: [input.credentialId],
            });
          } catch (error) {
            const resealed = sealCredentialSecret(secret);
            if (resealed !== undefined && (await sessionLive())) {
              pendingIssuanceSecrets.set(input.credentialId, { ...parked, secret: resealed });
            } else {
              discardSecret(resealed);
            }
            throw error;
          }
          issuanceTombstones.set(input.credentialId, {
            humanId: parked.humanId,
            sessionId: parked.sessionId,
            kind: 'already_revealed',
          });
          return revealed;
        }
        if (tombstone !== undefined && sameSession(tombstone.humanId, tombstone.sessionId)) {
          if (!(await sessionLive())) {
            issuanceTombstones.delete(input.credentialId);
            return { kind: 'unknown' as const };
          }
          return tombstone.kind === 'already_revealed'
            ? { kind: 'already_revealed' as const, credentialId: input.credentialId }
            : { kind: 'expired' as const, credentialId: input.credentialId };
        }
        return { kind: 'unknown' as const };
      }),
  });

  const credentialReceipt = defineOperation({
    contract: controlChangeCredentialReceiptContract,
    handler: (input, context) =>
      Effect.runPromise(dependencies.controlChanges.credentialReceipt(context, input.requestId)),
  });

  return {
    operations: [
      create,
      sameTermsPreview,
      read,
      list,
      withdraw,
      begin,
      accept,
      decline,
      retry,
      listRoutes,
      routeHistory,
      replaceRoute,
      readGrants,
      reveal,
      credentialReceipt,
    ],
  };
};

export interface AuthorityOperationComposition {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly recover: (
    principal: unknown,
    idempotencyKey: string,
  ) => Effect.Effect<
    | { readonly kind: 'unknown' }
    | {
        readonly kind: 'recovered';
        readonly record: {
          readonly revision: 'durable-record-reference.v1';
          readonly kind: 'durable-record-reference';
          readonly recordType: string;
          readonly recordId: string;
        };
        readonly version: {
          readonly revision: 'record-version.v1';
          readonly kind: 'record-version';
          readonly value: number;
        };
      },
    Error
  >;
  readonly wait: (
    principal: unknown,
    record: {
      readonly recordType: string;
      readonly recordId: string;
    },
    lastObservedVersion: { readonly value: number },
    durationMs: number,
  ) => Effect.Effect<{ readonly kind: 'unknown' } | RecordVersionWaitResult, Error>;
}

export const makeAuthorityOperationComposition = (
  dependencies: Omit<AuthorityOperationDependencies, 'contractDigest'> & {
    readonly grantAuthorization?: GrantAuthorization;
  },
): AuthorityOperationComposition => {
  let publishedDigest = '';
  const assembled = authorityOperations({
    ...dependencies,
    contractDigest: () => {
      if (!/^[a-f0-9]{64}$/.test(publishedDigest)) {
        throw new Error('authority contract digest is not published');
      }
      return publishedDigest;
    },
  });
  const operations = assembled.operations;
  const registry = makeOperationRegistry(operations, {
    mintCatalogRevision: () => 'catalog_authority-operations',
  });
  const published = registry.describe(OperationIdSchema.parse(CONTROL_CHANGE_CREATE_OPERATION));
  if (published === undefined) throw new Error('authority create contract is not registered');
  publishedDigest = published.contractDigest;
  const disclosureProfiles: Record<string, DisclosureProfileBuilder> = {};
  for (const operation of operations) {
    disclosureProfiles[operation.contract.access.disclosureProfile] = (output) => output;
  }
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles,
    waitPollIntervalMs: 5,
    ...(dependencies.grantAuthorization === undefined
      ? {}
      : { grantAuthorization: dependencies.grantAuthorization }),
  });
  const recover: AuthorityOperationComposition['recover'] = (caller, idempotencyKey) =>
    Effect.gen(function* () {
      const recovered = yield* dependencies.controlChanges.recover({
        principal: caller,
        body: { operationId: CONTROL_CHANGE_CREATE_OPERATION, idempotencyKey },
      });
      if (recovered.kind !== 'recovered') return { kind: 'unknown' as const };
      return {
        kind: 'recovered' as const,
        record: durableReference(recovered.requestId),
        version: versionEnvelope(recovered.recordVersion),
      };
    });
  const wait: AuthorityOperationComposition['wait'] = (
    caller,
    record,
    lastObservedVersion,
    durationMs,
  ) =>
    Effect.gen(function* () {
      if (record.recordType !== AUTHORITY_CONTROL_CHANGE_RECORD_TYPE) {
        return { kind: 'unknown' as const };
      }
      if (!Number.isSafeInteger(durationMs) || durationMs < 1) return { kind: 'unknown' as const };
      const visible = yield* dependencies.controlChanges.read(caller, record.recordId);
      if (visible.kind !== 'visible') return { kind: 'unknown' as const };
      const parsedRecord = DurableRecordReferenceSchema.safeParse({
        revision: 'durable-record-reference.v1',
        kind: 'durable-record-reference',
        recordType: record.recordType,
        recordId: record.recordId,
      });
      const parsedVersion = RecordVersionSchema.safeParse({
        revision: 'record-version.v1',
        kind: 'record-version',
        value: lastObservedVersion.value,
      });
      if (!parsedRecord.success || !parsedVersion.success) return { kind: 'unknown' as const };
      const waited = yield* dispatcher.waitForRecordVersion({
        record: parsedRecord.data,
        lastObservedVersion: parsedVersion.data,
        durationMs: Math.min(durationMs, waitMaximumDurationMs),
        observe: dependencies.controlChanges.observeRecordVersion(record.recordId),
      });
      return waited;
    });
  return {
    registry,
    dispatcher,
    recover,
    wait,
  };
};
