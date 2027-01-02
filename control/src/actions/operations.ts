import { Buffer } from 'node:buffer';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  makeOperationDispatcher,
  type GrantAuthorization,
  type OwnerRepresentationCheck,
  makeOperationRegistry,
  type DisclosureProfileBuilder,
  type OperationDispatcher,
  type OperationRegistry,
  type RecordVersionWaitResult,
  requireGrantEvidence,
} from '../contracts/assembly.js';
import {
  DurableRecordReferenceSchema,
  DurableRecordReferenceWireSchema,
  OperationIdSchema,
  RecordVersionSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import { signedCursors } from '../contracts/signed-cursor.js';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  reversedBy,
  type OperationGrantEvidence,
} from '../contracts/operation-contract.js';
import type { ClockUncertaintyReport } from '../lifecycle/index.js';
import {
  toActionRecordOutput,
  type ActionRow,
  type RestartHoldSetResult,
  type RestartHoldSetting,
  type createActionsOwner,
} from './assembly.js';
import {
  ACTION_CANCEL_OPERATION,
  ACTION_LIST_DEFAULT_LIMIT,
  ACTION_LIST_MAXIMUM_LIMIT,
  ACTION_PENDING_REASONS,
  ACTION_PROPOSE_OPERATION,
  ACTION_RECORD_TYPE,
  ACTION_STATES,
  ACTION_TERMINAL_CAUSES,
  ACTION_ATTEMPT_KINDS,
  ACTION_ATTEMPT_STATUSES,
  ACTION_COVERAGE_KINDS,
  ACTION_WITHDRAW_OPERATION,
  CANCELLATION_REQUEST_STATES,
  actionId,
  isTerminalActionState,
  type ActionAttempt,
  type ActionListCursor,
  type ActionState,
  type CancellationRequest,
} from './index.js';

export const ACTION_READ_OPERATION = 'action.read' as const;
export const ACTION_LIST_OPERATION = 'action.list' as const;
export const ACTION_RESTART_HOLD_READ_OPERATION = 'action.restart-hold.read' as const;
export const ACTION_RESTART_HOLD_SET_OPERATION = 'action.restart-hold.set' as const;
export const ACTION_RESTART_HOLD_CLEAR_OPERATION = 'action.restart-hold.clear' as const;
export const ACTIONS_PROPOSE_SCOPE = 'actions:propose';
export const ACTIONS_READ_SCOPE = 'actions:read';
export const ACTIONS_CANCEL_SCOPE = 'actions:cancel';

const waitMaximumDurationMs = 30_000;
const outputByteBudget = 65_536;
const cursorCharacters = 1_024;
const cursorWindowMilliseconds = 600_000;
const explanationCharacters = 2_000;
const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];

const safeToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const timestamp = z.string().min(1).max(64);
const actionIdSchema = z.string().regex(/^act_[0-9a-f]{32}$/u);
const planIdSchema = z.string().regex(/^pln_[0-9a-f]{32}$/u);
const cancellationRequestIdSchema = z.string().regex(/^acr_[0-9a-f]{32}$/u);
const standingAuthorizationIdSchema = z.string().regex(/^sta_[0-9a-f]{32}$/u);
const decimal = z.string().min(1).max(128);
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonnegativeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const blockerScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const blockerRecordSchema = z.record(z.string(), blockerScalarSchema);

const blockerSchema = z
  .object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
    message: z.string().min(1).max(512),
    details: z
      .record(
        z.string(),
        z.union([blockerScalarSchema, blockerRecordSchema, z.array(blockerRecordSchema).max(16)]),
      )
      .optional(),
  })
  .strict();

const actionOutputSchema = z
  .object({
    id: actionIdSchema,
    version: positiveInteger,
    planId: planIdSchema,
    planDigest: digest,
    state: z.enum(ACTION_STATES),
    terminalCause: z.enum(ACTION_TERMINAL_CAUSES).nullable(),
    pendingReason: z.enum(ACTION_PENDING_REASONS).nullable(),
    coverage: z
      .object({
        kind: z.enum(ACTION_COVERAGE_KINDS),
        standingAuthorizationId: standingAuthorizationIdSchema.nullable(),
      })
      .strict(),
    approvalValidity: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('none') }).strict(),
      z.object({ kind: z.literal('expires'), validUntil: timestamp }).strict(),
      z.object({ kind: z.literal('no_expiry') }).strict(),
    ]),
    financialResult: z
      .object({
        filledQuantity: decimal,
        unfilledQuantity: decimal,
        incurredFees: decimal,
      })
      .strict()
      .nullable(),
    objectiveMet: z.boolean().nullable(),
    blocker: blockerSchema.nullable(),
    attempts: z
      .array(
        z
          .object({
            kind: z.enum(ACTION_ATTEMPT_KINDS),
            ordinal: nonnegativeInteger,
            status: z.enum(ACTION_ATTEMPT_STATUSES),
            createdAt: timestamp,
          })
          .strict(),
      )
      .max(1_024),
  })
  .strict();

const recordReferenceSchema = DurableRecordReferenceWireSchema.extend({
  recordType: z.literal(ACTION_RECORD_TYPE),
}).strict();

const idempotencyMismatchSchema = z
  .object({ kind: z.literal('rejected'), reason: z.literal('idempotency-mismatch') })
  .strict();

const unknownSchema = z.object({ kind: z.literal('unknown') }).strict();

const restartHoldSchema = z.object({ held: z.boolean(), version: nonnegativeInteger }).strict();

const stopInput = z
  .object({
    idempotencyKey: safeToken,
    callerRequestId: safeToken,
    actionId: actionIdSchema,
  })
  .strict();

const accessFor = (
  operationId: string,
  audience: 'any' | 'human',
  principalClass: 'verified' | 'human-session',
  requiredScopes: readonly string[],
) => ({
  audience,
  principalClass,
  requiredScopes: [...requiredScopes],
  presence: 'none' as const,
  disclosureProfile: `${operationId}.result`,
  sizeBounds: { inputBytes: 16_384, outputBytes: outputByteBudget },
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
  owner: 'control.actions',
  contractVersion,
  description,
  input,
  output,
  sharedEnvelopeRevisions: [...sharedEnvelopeRevisions],
  compatibility: { kind: 'exact' as const },
  capabilityFamily: 'actions',
});

const durableExecution = {
  kind: 'durable' as const,
  idempotencyKey: 'required' as const,
  callerRequestId: 'required' as const,
};

const durableLifecycle = (cancellationRequest: 'request-only' | 'not-applicable') => ({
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
  cancellationRequest:
    cancellationRequest === 'request-only'
      ? { kind: 'request-only' as const, providerConfirmationRequired: true as const }
      : { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: invocationRejectionCodes,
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

export const actionProposeContract = {
  ...contractBase(
    ACTION_PROPOSE_OPERATION,
    'Propose a stored plan by identity and digest as one action for the verified principal',
    z
      .object({
        idempotencyKey: safeToken,
        callerRequestId: safeToken,
        planId: planIdSchema,
        planDigest: digest,
        explanation: z.string().min(1).max(explanationCharacters).optional(),
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('accepted'),
          record: recordReferenceSchema,
          version: RecordVersionSchema,
          action: actionOutputSchema,
          replayed: z.boolean(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.enum(['unknown-plan', 'idempotency-mismatch', 'plan-expired']),
        })
        .strict(),
      z
        .object({
          kind: z.literal('rejected'),
          reason: z.literal('clock-uncertain'),
          clock: z
            .object({
              state: z.enum(['stabilizing', 'behind-last-trusted']),
              retryAfterMilliseconds: z.number().int().nonnegative(),
            })
            .strict(),
        })
        .strict(),
    ]),
    ['operation-reference.v1', 'durable-record-reference.v1', 'record-version.v1'],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'inert-create' as const },
  authorityEffect: { kind: 'uses' as const },
  access: accessFor(ACTION_PROPOSE_OPERATION, 'any', 'verified', [ACTIONS_PROPOSE_SCOPE]),
  lifecycle: durableLifecycle('not-applicable'),
};

export const actionReadContract = {
  ...contractBase(
    ACTION_READ_OPERATION,
    'Read one action visible to the verified principal',
    z.object({ actionId: actionIdSchema }).strict(),
    z.union([
      z.object({ kind: z.literal('visible'), action: actionOutputSchema }).strict(),
      unknownSchema,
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
  access: {
    ...accessFor(ACTION_READ_OPERATION, 'any', 'verified', [ACTIONS_READ_SCOPE]),
    ownerView: 'workspace' as const,
  },
  lifecycle: immediateLifecycle('observed-at'),
};

export const actionListContract = {
  ...contractBase(
    ACTION_LIST_OPERATION,
    'List actions visible to the verified principal, newest first',
    z
      .object({
        cursor: z.string().min(1).max(cursorCharacters).optional(),
        limit: z.number().int().min(1).max(ACTION_LIST_MAXIMUM_LIMIT).optional(),
        states: z.array(z.enum(ACTION_STATES)).min(1).max(ACTION_STATES.length).optional(),
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('listed'),
          actions: z.array(actionOutputSchema).max(ACTION_LIST_MAXIMUM_LIMIT),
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
  access: {
    ...accessFor(ACTION_LIST_OPERATION, 'any', 'verified', [ACTIONS_READ_SCOPE]),
    ownerView: 'workspace' as const,
  },
  lifecycle: {
    ...immediateLifecycle('observed-at'),
    pagination: {
      kind: 'opaque-cursor' as const,
      scopedToPrincipal: true as const,
      expiring: true as const,
    },
  },
};

const cancellationRecordsSchema = z
  .object({
    kind: z.enum(['stopped', 'requested', 'already_open']),
    request: z
      .object({ id: cancellationRequestIdSchema, state: z.enum(CANCELLATION_REQUEST_STATES) })
      .strict(),
    action: actionOutputSchema,
    replayed: z.boolean(),
  })
  .strict();

interface StatedCancellation {
  readonly kind: z.output<typeof cancellationRecordsSchema>['kind'];
  readonly request: { readonly state: (typeof CANCELLATION_REQUEST_STATES)[number] };
  readonly action: StatedEnd;
}

interface StatedEnd {
  readonly state: (typeof ACTION_STATES)[number];
  readonly terminalCause: (typeof ACTION_TERMINAL_CAUSES)[number] | null;
}

const cancelledBy = (
  cause: 'cancellation_requested' | 'requester_withdrawn',
  { state, terminalCause }: StatedEnd,
): boolean => state === 'cancelled' && terminalCause === cause;

export const statesOneCancellation = ({ kind, request, action }: StatedCancellation): boolean =>
  (kind === 'stopped') === (request.state === 'stopped_before_attempt') &&
  (kind !== 'stopped' || cancelledBy('cancellation_requested', action));

export const statesOneWithdrawal = ({ action }: { readonly action: StatedEnd }): boolean =>
  cancelledBy('requester_withdrawn', action);

export const statesOneEnd = ({ action }: { readonly action: StatedEnd }): boolean =>
  isTerminalActionState(action.state);

export const actionCancelContract = {
  ...contractBase(
    ACTION_CANCEL_OPERATION,
    'Request cancellation of an action visible to the verified principal',
    stopInput,
    z.union([
      cancellationRecordsSchema,
      z.object({ kind: z.literal('terminal'), action: actionOutputSchema }).strict(),
      unknownSchema,
      idempotencyMismatchSchema,
    ]),
    ['operation-reference.v1'],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    stopped: 'succeeded' as const,
    requested: 'succeeded' as const,
    already_open: 'succeeded' as const,
    terminal: 'refused' as const,
    unknown: 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(ACTION_CANCEL_OPERATION, 'any', 'verified', [ACTIONS_CANCEL_SCOPE]),
  lifecycle: durableLifecycle('request-only'),
};

export const actionWithdrawContract = {
  ...contractBase(
    ACTION_WITHDRAW_OPERATION,
    'Withdraw a pending proposal for its creator before execution starts',
    stopInput,
    z.union([
      z
        .object({
          kind: z.literal('withdrawn'),
          action: actionOutputSchema,
          replayed: z.boolean(),
        })
        .strict(),
      z.object({ kind: z.literal('not_withdrawable'), action: actionOutputSchema }).strict(),
      unknownSchema,
      idempotencyMismatchSchema,
    ]),
    ['operation-reference.v1'],
  ),
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    withdrawn: 'succeeded' as const,
    not_withdrawable: 'refused' as const,
    unknown: 'refused' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(ACTION_WITHDRAW_OPERATION, 'any', 'verified', [ACTIONS_CANCEL_SCOPE]),
  lifecycle: durableLifecycle('not-applicable'),
};

export const actionRestartHoldReadContract = {
  ...contractBase(
    ACTION_RESTART_HOLD_READ_OPERATION,
    'Read the global restart hold setting',
    z.object({}).strict(),
    z
      .object({
        kind: z.literal('hold'),
        held: z.boolean(),
        version: nonnegativeInteger,
        setByHumanId: safeToken.nullable(),
        recordedAt: timestamp.nullable(),
      })
      .strict(),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ hold: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(ACTION_RESTART_HOLD_READ_OPERATION, 'human', 'human-session', []),
  lifecycle: immediateLifecycle('observed-at'),
};

const restartHoldChangeOutput = <Changed extends 'set' | 'cleared'>(changed: Changed) =>
  z.union([
    z.object({ kind: z.literal(changed), hold: restartHoldSchema }).strict(),
    z.object({ kind: z.literal('version_conflict'), hold: restartHoldSchema }).strict(),
  ]);

export const actionRestartHoldSetContract = {
  ...contractBase(
    ACTION_RESTART_HOLD_SET_OPERATION,
    'Set the global restart hold at the expected version',
    z.object({ expectedVersion: nonnegativeInteger }).strict(),
    restartHoldChangeOutput('set'),
    ['operation-reference.v1'],
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    set: 'succeeded' as const,
    version_conflict: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(ACTION_RESTART_HOLD_SET_OPERATION, 'human', 'human-session', []),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const actionRestartHoldClearContract = {
  ...contractBase(
    ACTION_RESTART_HOLD_CLEAR_OPERATION,
    'Clear the global restart hold at the expected version',
    z.object({ expectedVersion: nonnegativeInteger }).strict(),
    restartHoldChangeOutput('cleared'),
    ['operation-reference.v1'],
    2,
  ),
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    cleared: 'succeeded' as const,
    version_conflict: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(ACTION_RESTART_HOLD_SET_OPERATION)),
  access: accessFor(ACTION_RESTART_HOLD_CLEAR_OPERATION, 'human', 'human-session', []),
  lifecycle: immediateLifecycle('not-applicable'),
};

export const actionsOperationScopeSources = [
  actionProposeContract,
  actionReadContract,
  actionListContract,
  actionCancelContract,
  actionWithdrawContract,
  actionRestartHoldReadContract,
  actionRestartHoldSetContract,
  actionRestartHoldClearContract,
] as const;

type Program<Result> = Effect.Effect<Result, unknown>;

interface StopProgramInput {
  readonly principal: unknown;
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
  readonly operationContractDigest: string;
}

export interface ActionsOperationDependencies {
  readonly owner: Pick<
    ReturnType<typeof createActionsOwner>,
    'read' | 'readSnapshot' | 'listSnapshot' | 'recover' | 'observeRecordVersion'
  >;
  readonly acceptProposal: (request: {
    readonly principal: unknown;
    readonly body: {
      readonly planId: string;
      readonly planDigest: string;
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
      readonly explanation: { readonly text: string } | null;
      readonly operationContractDigest: string;
    };
  }) => Program<
    | { readonly kind: 'accepted'; readonly action: ActionRow; readonly replayed: boolean }
    | {
        readonly kind: 'rejected';
        readonly reason: 'unknown-plan' | 'idempotency-mismatch' | 'plan-expired';
      }
    | {
        readonly kind: 'rejected';
        readonly reason: 'clock-uncertain';
        readonly clock: ClockUncertaintyReport;
      }
  >;
  readonly requestCancellation: (input: StopProgramInput) => Program<
    | {
        readonly kind: 'stopped' | 'requested' | 'already_open';
        readonly request: CancellationRequest;
        readonly action: ActionRow;
        readonly replayed: boolean;
      }
    | { readonly kind: 'terminal'; readonly action: ActionRow }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'rejected'; readonly reason: 'idempotency-mismatch' }
  >;
  readonly withdrawProposal: (
    input: StopProgramInput,
  ) => Program<
    | { readonly kind: 'withdrawn'; readonly action: ActionRow; readonly replayed: boolean }
    | { readonly kind: 'not_withdrawable'; readonly action: ActionRow }
    | { readonly kind: 'unknown' }
    | { readonly kind: 'rejected'; readonly reason: 'idempotency-mismatch' }
  >;
  readonly restartHold: {
    readonly read: () => Program<RestartHoldSetting>;
    readonly set: (
      input: { readonly humanId: string; readonly expectedVersion: number } & (
        | { readonly held: true }
        | { readonly held: false; readonly grant: OperationGrantEvidence }
      ),
    ) => Program<RestartHoldSetResult>;
  };
  readonly now: () => number;
}

const durableReference = (recordId: string) => ({
  revision: 'durable-record-reference.v1' as const,
  kind: 'durable-record-reference' as const,
  recordType: ACTION_RECORD_TYPE,
  recordId,
});

const versionEnvelope = (value: number) => ({
  revision: 'record-version.v1' as const,
  kind: 'record-version' as const,
  value,
});

const humanSession = (context: unknown) => {
  const principal = VerifiedPrincipalContextSchema.safeParse(context);
  if (!principal.success || principal.data.kind !== 'human-session') {
    throw new TypeError('the restart hold is a human setting');
  }
  return principal.data;
};

const holdsScopes = (principal: VerifiedPrincipalContext, scopes: readonly string[]): boolean =>
  principal.kind === 'human-session' ||
  scopes.every((scope) => principal.scopes.some((candidate) => candidate === scope));

const listCaller = (principal: VerifiedPrincipalContext) =>
  principal.kind === 'human-session'
    ? {
        principalKind: 'human' as const,
        principalId: String(principal.humanId),
        workspaceId: String(principal.workspaceId),
      }
    : {
        principalKind: principal.principalKind,
        principalId: String(principal.principalId),
        workspaceId: String(principal.workspaceId),
      };

const listCursorBinding = (principal: VerifiedPrincipalContext): string =>
  canonicalJsonSha256({
    operationId: ACTION_LIST_OPERATION,
    ...listCaller(principal),
    ownerAssociationId:
      principal.kind === 'human-session' ? null : (principal.representing?.associationId ?? null),
  });

const CursorClaimsSchema = z
  .object({
    binding: digest,
    states: z.array(z.enum(ACTION_STATES)).nullable(),
    createdAt: timestamp,
    id: actionIdSchema,
    expiresAt: z.number().int(),
  })
  .strict();

const recoverableOperations = [
  ACTION_PROPOSE_OPERATION,
  ACTION_CANCEL_OPERATION,
  ACTION_WITHDRAW_OPERATION,
] as const;

type RecoverableOperation = (typeof recoverableOperations)[number];

const isRecoverableOperation = (operationId: string): operationId is RecoverableOperation =>
  recoverableOperations.some((candidate) => candidate === operationId);

const recoverableContracts = {
  [ACTION_PROPOSE_OPERATION]: actionProposeContract,
  [ACTION_CANCEL_OPERATION]: actionCancelContract,
  [ACTION_WITHDRAW_OPERATION]: actionWithdrawContract,
} as const satisfies { readonly [Operation in RecoverableOperation]: unknown };

const actionOutput = (action: ActionRow, attempts: readonly ActionAttempt[]) => ({
  ...toActionRecordOutput(action, attempts),
  blocker: blockerSchema.nullable().parse(action.blocker),
});

const actionsOperations = (
  dependencies: ActionsOperationDependencies & {
    readonly contractDigest: (operationId: RecoverableOperation) => string;
  },
) => {
  const writtenSnapshot = async (principal: unknown, action: ActionRow) => {
    const snapshot = await Effect.runPromise(
      dependencies.owner.readSnapshot(principal, action.record.id),
    );
    if (snapshot.kind !== 'visible') {
      throw new TypeError('the action written for this caller is not visible');
    }
    return actionOutput(snapshot.action, snapshot.attempts);
  };

  const cursors = signedCursors({
    claims: CursorClaimsSchema,
    windowMilliseconds: cursorWindowMilliseconds,
  });

  const stopInputFor = (
    operationId: typeof ACTION_CANCEL_OPERATION | typeof ACTION_WITHDRAW_OPERATION,
    input: z.infer<typeof stopInput>,
    context: unknown,
  ): StopProgramInput => ({
    principal: context,
    actionId: input.actionId,
    idempotencyKey: input.idempotencyKey,
    callerRequestId: input.callerRequestId,
    operationContractDigest: dependencies.contractDigest(operationId),
  });

  const propose = defineOperation({
    contract: actionProposeContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.acceptProposal({
          principal: context,
          body: {
            planId: input.planId,
            planDigest: input.planDigest,
            idempotencyKey: input.idempotencyKey,
            callerRequestId: input.callerRequestId,
            explanation: input.explanation === undefined ? null : { text: input.explanation },
            operationContractDigest: dependencies.contractDigest(ACTION_PROPOSE_OPERATION),
          },
        }),
      );
      if (result.kind === 'accepted') {
        const action = await writtenSnapshot(context, result.action);
        return {
          kind: 'accepted' as const,
          record: durableReference(result.action.record.id),
          version: versionEnvelope(action.version),
          action,
          replayed: result.replayed,
        };
      }
      if (result.reason === 'clock-uncertain') {
        return {
          kind: 'rejected' as const,
          reason: result.reason,
          clock: {
            state: result.clock.state,
            retryAfterMilliseconds: result.clock.retryAfterMilliseconds,
          },
        };
      }
      return { kind: 'rejected' as const, reason: result.reason };
    },
  });

  const read = defineOperation({
    contract: actionReadContract,
    handler: async (input, context) => {
      const snapshot = await Effect.runPromise(
        dependencies.owner.readSnapshot(context, input.actionId),
      );
      if (snapshot.kind !== 'visible') return { kind: 'unknown' as const };
      return {
        kind: 'visible' as const,
        action: actionOutput(snapshot.action, snapshot.attempts),
      };
    },
  });

  const list = defineOperation({
    contract: actionListContract,
    handler: async (input, context) => {
      const invalid = { kind: 'invalid-request' as const };
      const verified = VerifiedPrincipalContextSchema.safeParse(context);
      if (!verified.success) return invalid;
      const principal = verified.data;
      const now = dependencies.now();
      if (!Number.isSafeInteger(now)) return invalid;
      const caller = listCaller(principal);
      const binding = listCursorBinding(principal);
      let cursor: ActionListCursor | null = null;
      if (input.cursor !== undefined) {
        const opened = cursors.open(input.cursor, now);
        if (opened.kind === 'invalid' || opened.claims.binding !== binding) return invalid;
        const { claims } = opened;
        cursor = {
          ...caller,
          states: claims.states,
          createdAt: claims.createdAt,
          id: actionId(claims.id),
        };
      }
      const page = await Effect.runPromise(
        dependencies.owner.listSnapshot(context, {
          cursor,
          limit: input.limit ?? ACTION_LIST_DEFAULT_LIMIT,
          ...(input.states === undefined ? {} : { states: input.states }),
        }),
      );
      if (page.kind !== 'listed') return invalid;
      const actions = page.actions.map((action) =>
        actionOutput(action, page.attempts.get(action.record.id) ?? []),
      );
      const requestedStates = input.states;
      const states: readonly ActionState[] | null =
        requestedStates === undefined
          ? null
          : ACTION_STATES.filter((state) => requestedStates.includes(state));
      const encodedBytes = (count: number, continued: boolean): number =>
        Buffer.byteLength(
          JSON.stringify({
            kind: 'listed',
            actions: actions.slice(0, count),
            nextCursor: continued ? 'x'.repeat(cursorCharacters) : null,
          }),
        );
      let count = actions.length;
      let continuation =
        page.nextCursor === null
          ? null
          : { createdAt: page.nextCursor.createdAt, id: page.nextCursor.id };
      while (count > 1 && encodedBytes(count, continuation !== null) > outputByteBudget) {
        count -= 1;
        const last = page.actions[count - 1];
        continuation =
          last === undefined ? null : { createdAt: last.createdAt, id: last.record.id };
      }
      return {
        kind: 'listed' as const,
        actions: actions.slice(0, count),
        nextCursor:
          continuation === null
            ? null
            : cursors.seal({
                binding,
                states: states === null ? null : [...states],
                createdAt: continuation.createdAt,
                id: continuation.id,
                expiresAt: now + cursorWindowMilliseconds,
              }),
      };
    },
  });

  const cancel = defineOperation({
    contract: actionCancelContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.requestCancellation(stopInputFor(ACTION_CANCEL_OPERATION, input, context)),
      );
      switch (result.kind) {
        case 'stopped':
        case 'requested':
        case 'already_open':
          return {
            kind: result.kind,
            request: { id: result.request.id, state: result.request.state },
            action: await writtenSnapshot(context, result.action),
            replayed: result.replayed,
          };
        case 'terminal':
          return { kind: result.kind, action: await writtenSnapshot(context, result.action) };
        case 'unknown':
          return { kind: result.kind };
        case 'rejected':
          return { kind: result.kind, reason: result.reason };
        default: {
          const unreachable: never = result;
          throw new TypeError(`unknown cancellation result ${String(unreachable)}`);
        }
      }
    },
  });

  const withdraw = defineOperation({
    contract: actionWithdrawContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        dependencies.withdrawProposal(stopInputFor(ACTION_WITHDRAW_OPERATION, input, context)),
      );
      switch (result.kind) {
        case 'withdrawn':
          return {
            kind: result.kind,
            action: await writtenSnapshot(context, result.action),
            replayed: result.replayed,
          };
        case 'not_withdrawable':
          return { kind: result.kind, action: await writtenSnapshot(context, result.action) };
        case 'unknown':
          return { kind: result.kind };
        case 'rejected':
          return { kind: result.kind, reason: result.reason };
        default: {
          const unreachable: never = result;
          throw new TypeError(`unknown withdrawal result ${String(unreachable)}`);
        }
      }
    },
  });

  const readRestartHold = defineOperation({
    contract: actionRestartHoldReadContract,
    handler: async (_input, context) => {
      humanSession(context);
      const hold = await Effect.runPromise(dependencies.restartHold.read());
      return {
        kind: 'hold' as const,
        held: hold.held,
        version: hold.version,
        setByHumanId: hold.setByHumanId,
        recordedAt: hold.recordedAt,
      };
    },
  });

  const restartHoldOutcome = <Changed extends 'set' | 'cleared'>(
    changed: Changed,
    result: RestartHoldSetResult,
  ) => {
    const hold = { held: result.hold.held, version: result.hold.version };
    return result.kind === 'version_conflict'
      ? { kind: result.kind, hold }
      : { kind: changed, hold };
  };

  const setRestartHold = defineOperation({
    contract: actionRestartHoldSetContract,
    handler: async (input, context) =>
      restartHoldOutcome(
        'set',
        await Effect.runPromise(
          dependencies.restartHold.set({
            humanId: String(humanSession(context).humanId),
            held: true,
            expectedVersion: input.expectedVersion,
          }),
        ),
      ),
  });

  const clearRestartHold = defineOperation({
    contract: actionRestartHoldClearContract,
    handler: async (input, context, grant) =>
      restartHoldOutcome(
        'cleared',
        await Effect.runPromise(
          dependencies.restartHold.set({
            humanId: String(humanSession(context).humanId),
            held: false,
            expectedVersion: input.expectedVersion,
            grant: requireGrantEvidence(grant),
          }),
        ),
      ),
  });

  return [propose, read, list, cancel, withdraw, readRestartHold, setRestartHold, clearRestartHold];
};

export interface ActionsOperationComposition {
  readonly registry: OperationRegistry;
  readonly dispatcher: OperationDispatcher;
  readonly recover: (
    principal: unknown,
    operationId: string,
    idempotencyKey: string,
  ) => Effect.Effect<
    | { readonly kind: 'unknown' }
    | {
        readonly kind: 'recovered';
        readonly record: ReturnType<typeof durableReference>;
        readonly version: ReturnType<typeof versionEnvelope>;
      },
    unknown
  >;
  readonly wait: (
    principal: unknown,
    record: {
      readonly recordType: string;
      readonly recordId: string;
    },
    lastObservedVersion: { readonly value: number },
    durationMs: number,
  ) => Effect.Effect<
    { readonly kind: 'unknown' } | RecordVersionWaitResult,
    | Effect.Error<ReturnType<ActionsOperationDependencies['owner']['read']>>
    | Effect.Error<ReturnType<ActionsOperationDependencies['owner']['observeRecordVersion']>>
  >;
}

export const makeActionsOperationComposition = (
  dependencies: ActionsOperationDependencies & {
    readonly grantAuthorization?: GrantAuthorization;
    readonly ownerRepresentation?: OwnerRepresentationCheck;
  },
): ActionsOperationComposition => {
  const publishedDigests = new Map<RecoverableOperation, string>();
  const operations = actionsOperations({
    ...dependencies,
    contractDigest: (operationId) => {
      const published = publishedDigests.get(operationId);
      if (published === undefined || !/^[a-f0-9]{64}$/u.test(published)) {
        throw new Error(`actions contract digest is not published: ${operationId}`);
      }
      return published;
    },
  });
  const registry = makeOperationRegistry(operations, {
    mintCatalogRevision: () => 'catalog_actions-operations',
  });
  for (const operationId of recoverableOperations) {
    const published = registry.describe(OperationIdSchema.parse(operationId));
    if (published === undefined)
      throw new Error(`actions contract is not registered: ${operationId}`);
    publishedDigests.set(operationId, published.contractDigest);
  }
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
    ...(dependencies.ownerRepresentation === undefined
      ? {}
      : { ownerRepresentation: dependencies.ownerRepresentation }),
  });
  const recover: ActionsOperationComposition['recover'] = (caller, operationId, idempotencyKey) =>
    Effect.gen(function* () {
      const verified = VerifiedPrincipalContextSchema.safeParse(caller);
      if (!verified.success || !isRecoverableOperation(operationId)) {
        return { kind: 'unknown' as const };
      }
      const principal = verified.data;
      const contract = recoverableContracts[operationId];
      if (!holdsScopes(principal, contract.access.requiredScopes)) {
        return { kind: 'unknown' as const };
      }
      const recovered = yield* dependencies.owner.recover({
        principal,
        body: { operationId, idempotencyKey },
      });
      if (recovered.kind !== 'recovered') return { kind: 'unknown' as const };
      return {
        kind: 'recovered' as const,
        record: durableReference(recovered.actionId),
        version: versionEnvelope(recovered.version),
      };
    });
  const wait: ActionsOperationComposition['wait'] = (
    caller,
    record,
    lastObservedVersion,
    durationMs,
  ) =>
    Effect.gen(function* () {
      if (record.recordType !== ACTION_RECORD_TYPE) return { kind: 'unknown' as const };
      if (!Number.isSafeInteger(durationMs) || durationMs < 1) return { kind: 'unknown' as const };
      const verified = VerifiedPrincipalContextSchema.safeParse(caller);
      if (!verified.success || !holdsScopes(verified.data, [ACTIONS_READ_SCOPE])) {
        return { kind: 'unknown' as const };
      }
      const principal = verified.data;
      const visible = yield* dependencies.owner.read(principal, record.recordId);
      if (visible.kind !== 'visible') return { kind: 'unknown' as const };
      const parsedRecord = DurableRecordReferenceSchema.safeParse(
        durableReference(record.recordId),
      );
      const parsedVersion = RecordVersionSchema.safeParse(
        versionEnvelope(lastObservedVersion.value),
      );
      if (!parsedRecord.success || !parsedVersion.success) return { kind: 'unknown' as const };
      return yield* dispatcher.waitForRecordVersion({
        record: parsedRecord.data,
        lastObservedVersion: parsedVersion.data,
        durationMs: Math.min(durationMs, waitMaximumDurationMs),
        observe: dependencies.owner.observeRecordVersion(record.recordId),
      });
    });
  return { registry, dispatcher, recover, wait };
};
