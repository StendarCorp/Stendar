import { requireGrantEvidence } from '@stendar/control/contracts';
import {
  ENROLLMENT_REQUEST_CREATE_OPERATION,
  ENROLLMENT_REQUEST_READ_OPERATION,
  ENROLLMENT_REQUEST_LIST_OPERATION,
  ENROLLMENT_REQUEST_WITHDRAW_OPERATION,
  ENROLLMENT_REQUEST_CLAIM_OPERATION,
  ENROLLMENT_REQUEST_DECLINE_OPERATION,
} from '../index.js';
import { Effect } from 'effect';
import { z } from 'zod';
import { ConnectorSetupGuideUrlSchema } from '@stendar/control/connectors';
import {
  outcomesByKind,
  defineOperation,
  grantsReversedBy,
  reversedBy,
  secretMaterialPaths,
} from '@stendar/control/contracts';
import {
  FIELD_ISSUE_ENVELOPE_REVISION,
  FieldIssueWireSchema,
  MAX_FIELD_ISSUES,
} from '@stendar/control/contracts/domain-envelopes';
import type { ClaimResult, EnrollmentClaims } from '../claim-programs.js';
import {
  CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE,
  ConnectionIdSchema,
  ENROLLMENT_REQUEST_STATES,
  EnrollmentClaimSchema,
  EnrollmentRequestIdSchema,
  EnrollmentRequestSchema,
  type EnrollmentRequest,
} from '../model.js';
import type {
  CreateEnrollmentRequestResult,
  EnrollmentRequests,
  RequestDecisionResult,
} from '../request-programs.js';
import {
  CONNECTIONS_REQUEST_SCOPE,
  acceptedOutput,
  accessFor,
  contractBase,
  cursorBinding,
  cursorCharacters,
  durableCommandFor,
  durableEnvelopes,
  durableExecution,
  durableLifecycle,
  fitPageToOutputBound,
  humanPrincipalOf,
  immediateLifecycle,
  listMaximumLimit,
  makeCursorCodec,
  principalOf,
  recordOf,
  recordReferenceTo,
  rejectedOutput,
  versionEnvelope,
} from './shared.js';

const secretShapedLabelMessage = 'value looks like a credential, key, or recovery code';

type RejectionReason<Result> = Result extends {
  readonly kind: 'rejected';
  readonly reason: infer Reason;
}
  ? Reason
  : never;

const createRejections = [
  'idempotency_conflict',
  'clock_uncertain',
  'connector_unknown',
  'rail_not_supported',
  'rail_not_allowed_in_lineage',
  'validity_out_of_range',
  'target_connection_unknown',
  'pending_limit_reached',
] as const satisfies readonly RejectionReason<CreateEnrollmentRequestResult>[];

const decisionRejections = [
  'idempotency_conflict',
  'clock_uncertain',
  'unknown',
  'not_pending',
] as const satisfies readonly RejectionReason<RequestDecisionResult>[];

const claimRejections = [
  ...decisionRejections,
  'already_claimed',
] as const satisfies readonly RejectionReason<ClaimResult>[];

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);

const durableInput = { idempotencyKey: safeToken, callerRequestId: safeToken };

const decisionInput = z.object({ ...durableInput, requestId: EnrollmentRequestIdSchema }).strict();

const createFields = z.object({
  ...durableInput,
  connectorId: EnrollmentRequestSchema.shape.connectorId,
  rail: EnrollmentRequestSchema.shape.rail,
  label: EnrollmentRequestSchema.shape.label.unwrap().optional(),
  validityMilliseconds: z.number().int().optional(),
});

const createInput = z.discriminatedUnion('kind', [
  createFields.extend({ kind: z.literal('new_connection') }).strict(),
  createFields
    .extend({ kind: z.literal('credential_replacement'), targetConnectionId: ConnectionIdSchema })
    .strict(),
]);

const recordReference = recordReferenceTo(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE);

const claimOutput = EnrollmentClaimSchema.pick({ claimId: true, requestId: true, state: true })
  .extend({ expiresAt: z.iso.datetime({ offset: true }) })
  .strict();

const accepted = <Shape extends z.ZodRawShape>(shape: Shape) =>
  acceptedOutput(recordReference, shape);

export const enrollmentRequestCreateContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_CREATE_OPERATION,
    'Create an inert enrollment request for a connector and rail on behalf of the verified principal',
    createInput,
    z.union([
      accepted({
        request: EnrollmentRequestSchema,
        setupGuideUrl: ConnectorSetupGuideUrlSchema.nullable(),
      }),
      rejectedOutput(createRejections),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.literal('invalid-request'),
          fieldIssues: z.array(FieldIssueWireSchema).min(1).max(MAX_FIELD_ISSUES),
        })
        .strict(),
    ]),
    [...durableEnvelopes, FIELD_ISSUE_ENVELOPE_REVISION],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'inert-create' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(ENROLLMENT_REQUEST_CREATE_OPERATION, 'any', 'verified', [
    CONNECTIONS_REQUEST_SCOPE,
  ]),
  lifecycle: durableLifecycle('not-applicable'),
};

export const enrollmentRequestReadContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_READ_OPERATION,
    'Read one enrollment request visible to the verified principal',
    z.object({ requestId: EnrollmentRequestIdSchema }).strict(),
    z.union([
      z.object({ kind: z.literal('visible'), request: EnrollmentRequestSchema }).strict(),
      z.object({ kind: z.literal('unknown') }).strict(),
    ]),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    visible: 'succeeded' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(ENROLLMENT_REQUEST_READ_OPERATION, 'any', 'verified', [
    CONNECTIONS_REQUEST_SCOPE,
  ]),
  lifecycle: immediateLifecycle('observed-at'),
};

export const enrollmentRequestListContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_LIST_OPERATION,
    'List enrollment requests visible to the verified principal, oldest first',
    z
      .object({
        states: z
          .array(z.enum(ENROLLMENT_REQUEST_STATES))
          .min(1)
          .max(ENROLLMENT_REQUEST_STATES.length)
          .optional(),
        cursor: z.string().min(1).max(cursorCharacters).optional(),
        limit: z.number().int().min(1).max(listMaximumLimit).optional(),
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('listed'),
          items: z.array(EnrollmentRequestSchema).max(listMaximumLimit),
          nextCursor: z.string().min(1).max(cursorCharacters).nullable(),
        })
        .strict(),
      z.object({ kind: z.literal('invalid-request') }).strict(),
    ]),
    ['operation-reference.v1', 'pagination.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    listed: 'succeeded' as const,
    'invalid-request': 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(ENROLLMENT_REQUEST_LIST_OPERATION, 'any', 'verified', [
    CONNECTIONS_REQUEST_SCOPE,
  ]),
  lifecycle: {
    ...immediateLifecycle('observed-at'),
    pagination: {
      kind: 'opaque-cursor' as const,
      scopedToPrincipal: true as const,
      expiring: true as const,
    },
  },
};

export const enrollmentRequestWithdrawContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_WITHDRAW_OPERATION,
    'Withdraw a pending enrollment request for the principal that created it',
    decisionInput,
    z.union([accepted({ request: EnrollmentRequestSchema }), rejectedOutput(decisionRejections)]),
    durableEnvelopes,
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(ENROLLMENT_REQUEST_WITHDRAW_OPERATION, 'any', 'verified', [
    CONNECTIONS_REQUEST_SCOPE,
  ]),
  lifecycle: durableLifecycle('not-applicable'),
};

export const enrollmentRequestClaimContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_CLAIM_OPERATION,
    'Claim a pending enrollment request for the current human session',
    decisionInput,
    z.union([accepted({ claim: claimOutput }), rejectedOutput(claimRejections)]),
    durableEnvelopes,
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(ENROLLMENT_REQUEST_DECLINE_OPERATION)),
  access: accessFor(ENROLLMENT_REQUEST_CLAIM_OPERATION, 'human', 'human-session', []),
  lifecycle: durableLifecycle('not-applicable'),
};

export const enrollmentRequestDeclineContract = {
  ...contractBase(
    ENROLLMENT_REQUEST_DECLINE_OPERATION,
    'Decline a pending enrollment request as the human',
    decisionInput,
    z.union([accepted({ request: EnrollmentRequestSchema }), rejectedOutput(decisionRejections)]),
    durableEnvelopes,
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'human-decision' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(ENROLLMENT_REQUEST_DECLINE_OPERATION, 'human', 'human-session', []),
  lifecycle: durableLifecycle('not-applicable'),
};

export const acceptsDeclineOf = (
  requestId: string,
  answer: {
    readonly record: { readonly recordId: string };
    readonly version: { readonly value: number };
    readonly request: {
      readonly requestId: string;
      readonly state: string;
      readonly version: number;
    };
  },
): boolean =>
  answer.record.recordId === requestId &&
  answer.request.requestId === requestId &&
  answer.request.state === 'declined' &&
  answer.version.value === answer.request.version;

export const requestOperationScopeSources = [
  enrollmentRequestCreateContract,
  enrollmentRequestReadContract,
  enrollmentRequestListContract,
  enrollmentRequestWithdrawContract,
  enrollmentRequestClaimContract,
  enrollmentRequestDeclineContract,
] as const;

const durableReference = (requestId: string) =>
  recordOf(CONNECTION_ENROLLMENT_REQUEST_RECORD_TYPE, requestId);

const acceptedRequest = (request: EnrollmentRequest, replayed: boolean) => ({
  kind: 'accepted' as const,
  record: durableReference(request.requestId),
  version: versionEnvelope(request.version),
  request,
  replayed,
});

const requestOutput = (result: RequestDecisionResult) =>
  result.kind === 'rejected'
    ? { kind: 'rejected' as const, reason: result.reason }
    : acceptedRequest(result.request, result.kind === 'replayed');

const humanOf = (context: unknown) =>
  humanPrincipalOf(context, 'enrollment request claims and declines are human operations');

const pagePositionOf = (request: EnrollmentRequest) => ({
  createdAt: request.createdAt,
  requestId: request.requestId,
});

export const createEnrollmentRequestOperations = (dependencies: {
  readonly requests: EnrollmentRequests;
  readonly claims: EnrollmentClaims;
  readonly contractDigest: (operationId: string) => string;
  readonly now: () => number;
}) => {
  const { requests, claims, contractDigest, now } = dependencies;
  const cursors = makeCursorCodec();
  const durable = durableCommandFor(contractDigest);

  const create = defineOperation({
    contract: enrollmentRequestCreateContract,
    handler: async (input, context) => {
      const command = durable(ENROLLMENT_REQUEST_CREATE_OPERATION, input, principalOf(context));
      if (input.label !== undefined && secretMaterialPaths(input.label).length > 0) {
        return {
          kind: 'rejected' as const,
          reason: 'invalid-request' as const,
          fieldIssues: [
            {
              revision: FIELD_ISSUE_ENVELOPE_REVISION,
              kind: 'field-issue' as const,
              path: ['label'],
              code: 'SECRET_MATERIAL_SHAPED',
              message: secretShapedLabelMessage,
            },
          ],
        };
      }
      const result = await Effect.runPromise(
        requests.create({
          ...command,
          connectorId: input.connectorId,
          rail: input.rail,
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(input.validityMilliseconds === undefined
            ? {}
            : { validityMilliseconds: input.validityMilliseconds }),
          ...(input.kind === 'new_connection'
            ? { kind: input.kind, targetConnectionId: null }
            : { kind: input.kind, targetConnectionId: input.targetConnectionId }),
        }),
      );
      return result.kind === 'rejected'
        ? { kind: 'rejected' as const, reason: result.reason }
        : {
            ...acceptedRequest(result.request, result.kind === 'replayed'),
            setupGuideUrl: result.setupGuideUrl,
          };
    },
  });

  const read = defineOperation({
    contract: enrollmentRequestReadContract,
    handler: async (input, context) => {
      const request = await Effect.runPromise(
        requests.read({ principal: principalOf(context), requestId: input.requestId }),
      );
      return request === null
        ? { kind: 'unknown' as const }
        : { kind: 'visible' as const, request };
    },
  });

  const list = defineOperation({
    contract: enrollmentRequestListContract,
    handler: async (input, context) => {
      const invalid = { kind: 'invalid-request' as const };
      const principal = principalOf(context);
      const listedAt = now();
      if (!Number.isSafeInteger(listedAt)) return invalid;
      const requestedStates = input.states ?? ENROLLMENT_REQUEST_STATES;
      const states = ENROLLMENT_REQUEST_STATES.filter((state) => requestedStates.includes(state));
      const binding = cursorBinding({
        principal,
        operationId: ENROLLMENT_REQUEST_LIST_OPERATION,
        filter: { states },
      });
      const resumed = await cursors.resume({
        cursor: input.cursor,
        binding,
        now: listedAt,
        positionOf: async (requestId) => {
          const request = await Effect.runPromise(requests.read({ principal, requestId }));
          return request === null ? null : pagePositionOf(request);
        },
      });
      if (resumed.kind === 'invalid') return invalid;
      const page = await Effect.runPromise(
        requests.list({
          principal,
          states,
          cursor: resumed.kind === 'after' ? resumed.position : null,
          limit: input.limit ?? listMaximumLimit,
        }),
      );
      const fitted = fitPageToOutputBound({
        envelope: { kind: 'listed' },
        items: page.items,
        next: page.nextCursor,
        positionOf: pagePositionOf,
      });
      return {
        kind: 'listed' as const,
        items: [...fitted.items],
        nextCursor:
          fitted.next === null
            ? null
            : cursors.encode({ after: fitted.next.requestId, binding, now: listedAt }),
      };
    },
  });

  const withdraw = defineOperation({
    contract: enrollmentRequestWithdrawContract,
    handler: async (input, context) =>
      requestOutput(
        await Effect.runPromise(
          requests.withdraw({
            ...durable(ENROLLMENT_REQUEST_WITHDRAW_OPERATION, input, principalOf(context)),
            requestId: input.requestId,
          }),
        ),
      ),
  });

  const claim = defineOperation({
    contract: enrollmentRequestClaimContract,
    handler: async (input, context, grant) => {
      const command = durable(ENROLLMENT_REQUEST_CLAIM_OPERATION, input, humanOf(context));
      const result = await Effect.runPromise(
        claims.claim({
          ...command,
          requestId: input.requestId,
          grant: requireGrantEvidence(grant),
        }),
      );
      if (result.kind === 'rejected') return { kind: 'rejected' as const, reason: result.reason };
      const current = await Effect.runPromise(
        requests.read({ principal: command.principal, requestId: result.claim.requestId }),
      );
      if (current === null) {
        throw new TypeError('the claimed enrollment request is not visible to its claimant');
      }
      return {
        kind: 'accepted' as const,
        record: durableReference(current.requestId),
        version: versionEnvelope(current.version),
        claim: {
          claimId: result.claim.claimId,
          requestId: result.claim.requestId,
          state: result.claim.state,
          expiresAt: new Date(result.claim.expiresAtMilliseconds).toISOString(),
        },
        replayed: result.kind === 'replayed',
      };
    },
  });

  const decline = defineOperation({
    contract: enrollmentRequestDeclineContract,
    handler: async (input, context) => {
      const output = requestOutput(
        await Effect.runPromise(
          requests.decline({
            ...durable(ENROLLMENT_REQUEST_DECLINE_OPERATION, input, humanOf(context)),
            requestId: input.requestId,
          }),
        ),
      );
      const parsed = enrollmentRequestDeclineContract.output.safeParse(output);
      if (
        parsed.success &&
        parsed.data.kind === 'accepted' &&
        !acceptsDeclineOf(input.requestId, parsed.data)
      ) {
        throw new TypeError('the decline answer does not describe the declined request');
      }
      return output;
    },
  });

  return [create, read, list, withdraw, claim, decline];
};
