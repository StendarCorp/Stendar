import { Effect } from 'effect';
import { z } from 'zod';
import { ActionRecordSchema, TERMINAL_ACTION_STATES } from '@stendar/control/actions';
import { outcomesByKind, defineOperation } from '@stendar/control/contracts';
import type { DisconnectResult, makeDisconnection } from '../disconnection-programs.js';
import {
  CONNECTION_RECORD_TYPE,
  ConnectionAgentViewSchema,
  ConnectionIdSchema,
  type ConnectionListPosition,
  CONNECTIONS_DISCONNECT_OPERATION,
  CONNECTIONS_LIST_OPERATION,
  CONNECTIONS_OBSERVE_OPERATION,
  CONNECTIONS_READ_OPERATION,
  ConnectionsIdempotencyBindingSchema,
  type ConnectionsPrincipal,
} from '../index.js';
import type { ObservationRuns, RefreshResult } from '../observation-programs.js';
import type { ConnectionReads } from '../read-programs.js';
import {
  CONNECTIONS_READ_SCOPE,
  acceptedOutput,
  accessFor,
  connectionView,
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

const capabilityFamily = 'connector-sync';

type RejectionReason<Result> = Result extends {
  readonly kind: 'rejected';
  readonly reason: infer Reason;
}
  ? Reason
  : never;

const observeRejections = [
  'idempotency_conflict',
  'unknown',
  'not_active',
] as const satisfies readonly RejectionReason<RefreshResult>[];

const disconnectRejections = [
  'idempotency_conflict',
  'unknown',
  'already_disconnected',
] as const satisfies readonly RejectionReason<DisconnectResult>[];

const durableInput = z
  .object({
    idempotencyKey: ConnectionsIdempotencyBindingSchema.shape.idempotencyKey,
    callerRequestId: ConnectionsIdempotencyBindingSchema.shape.callerRequestId,
    connectionId: ConnectionIdSchema,
  })
  .strict();

const outstandingAcknowledgment = z.string().regex(/^[0-9a-f]{64}$/u);

const disconnectInput = durableInput
  .extend({ acknowledgeOutstanding: outstandingAcknowledgment.optional() })
  .strict();

const outstandingActionLimit = 500;

const actionIdPattern = /^act_[0-9a-f]{32}$/u;

const outstandingActions = z
  .array(
    z
      .object({
        actionId: z.string().regex(actionIdPattern),
        state: ActionRecordSchema.shape.state.exclude(TERMINAL_ACTION_STATES),
      })
      .strict(),
  )
  .min(1)
  .max(outstandingActionLimit);

const outstandingObligationsOutput = z
  .object({
    kind: z.literal('rejected'),
    reason: z.literal('outstanding_obligations'),
    actions: outstandingActions,
    openActionCount: z.number().int().min(1),
    acknowledgment: outstandingAcknowledgment,
  })
  .strict();

const agentAndHumanVariants = <Agent extends z.ZodRawShape, Human extends z.ZodRawShape>(
  agent: Agent,
  human: Human,
) =>
  [
    z.object({ view: z.literal('agent'), ...agent }).strict(),
    z.object({ view: z.literal('human'), ...human }).strict(),
  ] as const;

const nextCursorSchema = z.string().min(1).max(cursorCharacters).nullable();

const accepted = <Shape extends z.ZodRawShape>(shape: Shape) =>
  acceptedOutput(recordReferenceTo(CONNECTION_RECORD_TYPE), shape);

export const connectionReadContract = {
  ...contractBase(
    CONNECTIONS_READ_OPERATION,
    'Read one connection in the verified principal workspace, as the agent view for every non-human principal',
    z.object({ connectionId: ConnectionIdSchema }).strict(),
    z.union([
      ...agentAndHumanVariants(
        { kind: z.literal('visible'), connection: ConnectionAgentViewSchema },
        { kind: z.literal('visible'), connection: connectionView },
      ),
      z.object({ kind: z.literal('unknown') }).strict(),
    ]),
    ['operation-reference.v1'],
  ),
  capabilityFamily,
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    visible: 'succeeded' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(CONNECTIONS_READ_OPERATION, 'any', 'verified', [CONNECTIONS_READ_SCOPE]),
  lifecycle: immediateLifecycle('observed-at'),
};

export const connectionListContract = {
  ...contractBase(
    CONNECTIONS_LIST_OPERATION,
    'List connections in the verified principal workspace, oldest first, as agent views for every non-human principal',
    z
      .object({
        cursor: z.string().min(1).max(cursorCharacters).optional(),
        limit: z.number().int().min(1).max(listMaximumLimit).optional(),
      })
      .strict(),
    z.union([
      ...agentAndHumanVariants(
        {
          kind: z.literal('listed'),
          items: z.array(ConnectionAgentViewSchema).max(listMaximumLimit),
          nextCursor: nextCursorSchema,
        },
        {
          kind: z.literal('listed'),
          items: z.array(connectionView).max(listMaximumLimit),
          nextCursor: nextCursorSchema,
        },
      ),
      z.object({ kind: z.literal('invalid-request') }).strict(),
    ]),
    ['operation-reference.v1', 'pagination.v1'],
  ),
  capabilityFamily,
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    listed: 'succeeded' as const,
    'invalid-request': 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(CONNECTIONS_LIST_OPERATION, 'any', 'verified', [CONNECTIONS_READ_SCOPE]),
  lifecycle: {
    ...immediateLifecycle('observed-at'),
    pagination: {
      kind: 'opaque-cursor' as const,
      scopedToPrincipal: true as const,
      expiring: true as const,
    },
  },
};

export const connectionObserveContract = {
  ...contractBase(
    CONNECTIONS_OBSERVE_OPERATION,
    'Request an observation of an active connection as the human',
    durableInput,
    z.union([accepted({}), rejectedOutput(observeRejections)]),
    durableEnvelopes,
  ),
  capabilityFamily,
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(CONNECTIONS_OBSERVE_OPERATION, 'human', 'human-session', []),
  lifecycle: durableLifecycle('not-applicable'),
};

export const connectionDisconnectContract = {
  ...contractBase(
    CONNECTIONS_DISCONNECT_OPERATION,
    'Disconnect a connection as the human, removing its stored key and leaving the key to be revoked at the provider',
    disconnectInput,
    z.union([
      accepted({
        connection: connectionView,
        providerRevocation: z.literal('required_by_human'),
      }),
      rejectedOutput(disconnectRejections),
      outstandingObligationsOutput,
    ]),
    durableEnvelopes,
  ),
  capabilityFamily,
  execution: durableExecution,
  resultOutcomes: outcomesByKind({
    accepted: 'succeeded' as const,
    rejected: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(CONNECTIONS_DISCONNECT_OPERATION, 'human', 'human-session', []),
  lifecycle: durableLifecycle('not-applicable'),
};

export const connectionOperationScopeSources = [
  connectionReadContract,
  connectionListContract,
  connectionObserveContract,
  connectionDisconnectContract,
] as const;

const humanOf = (context: unknown) =>
  humanPrincipalOf(context, 'connection observation and disconnection are human operations');

const connectionReference = (connectionId: string) =>
  recordOf(CONNECTION_RECORD_TYPE, connectionId);

const humanOnly = <View>(principal: ConnectionsPrincipal, view: View): View => {
  if (principal.kind !== 'human') {
    throw new TypeError('a connection human view is visible only to a human');
  }
  return view;
};

export const createConnectionOperations = (dependencies: {
  readonly reads: ConnectionReads;
  readonly runs: ObservationRuns;
  readonly disconnection: ReturnType<typeof makeDisconnection>;
  readonly contractDigest: (operationId: string) => string;
  readonly now: () => number;
}) => {
  const { reads, runs, disconnection, contractDigest, now } = dependencies;
  const durable = durableCommandFor(contractDigest);
  const cursors = makeCursorCodec();

  const read = defineOperation({
    contract: connectionReadContract,
    handler: async (input, context) => {
      const principal = principalOf(context);
      const result = await Effect.runPromise(
        reads.read({ principal, connectionId: input.connectionId }),
      );
      if (result.kind === 'unknown') return { kind: 'unknown' as const };
      if (result.kind === 'human') {
        return {
          kind: 'visible' as const,
          view: result.kind,
          connection: humanOnly(principal, result.connection),
        };
      }
      return { kind: 'visible' as const, view: result.kind, connection: result.connection };
    },
  });

  const list = defineOperation({
    contract: connectionListContract,
    handler: async (input, context) => {
      const invalid = { kind: 'invalid-request' as const };
      const principal = principalOf(context);
      const listedAt = now();
      if (!Number.isSafeInteger(listedAt)) return invalid;
      const binding = cursorBinding({
        principal,
        operationId: CONNECTIONS_LIST_OPERATION,
        filter: {},
      });
      const resumed = await cursors.resume({
        cursor: input.cursor,
        binding,
        now: listedAt,
        positionOf: (connectionId) =>
          Effect.runPromise(reads.positionOf({ principal, connectionId })),
      });
      if (resumed.kind === 'invalid') return invalid;
      const page = await Effect.runPromise(
        reads.list({
          principal,
          after: resumed.kind === 'after' ? resumed.position : null,
          limit: input.limit ?? listMaximumLimit,
        }),
      );
      const continueAt = (next: ConnectionListPosition | null) =>
        next === null ? null : cursors.encode({ after: next.connectionId, binding, now: listedAt });
      if (page.kind === 'agent') {
        return {
          kind: 'listed' as const,
          view: page.kind,
          items: [...page.items],
          nextCursor: continueAt(page.next),
        };
      }
      const fitted = fitPageToOutputBound({
        envelope: { kind: 'listed', view: page.kind },
        items: humanOnly(principal, page.items),
        next: page.next,
        positionOf: (last) => ({ createdAt: last.createdAt, connectionId: last.connectionId }),
      });
      return {
        kind: 'listed' as const,
        view: page.kind,
        items: [...fitted.items],
        nextCursor: continueAt(fitted.next),
      };
    },
  });

  const observe = defineOperation({
    contract: connectionObserveContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        runs.requestRefresh({
          ...durable(CONNECTIONS_OBSERVE_OPERATION, input, humanOf(context)),
          connectionId: input.connectionId,
        }),
      );
      if (result.kind === 'rejected') return { kind: 'rejected' as const, reason: result.reason };
      return {
        kind: 'accepted' as const,
        record: connectionReference(result.connectionId),
        version: versionEnvelope(result.version),
        replayed: result.kind === 'replayed',
      };
    },
  });

  const disconnect = defineOperation({
    contract: connectionDisconnectContract,
    handler: async (input, context) => {
      const result = await Effect.runPromise(
        disconnection.disconnect({
          ...durable(CONNECTIONS_DISCONNECT_OPERATION, input, humanOf(context)),
          connectionId: input.connectionId,
          ...(input.acknowledgeOutstanding === undefined
            ? {}
            : { acknowledgeOutstanding: input.acknowledgeOutstanding }),
        }),
      );
      if (result.kind === 'rejected') {
        return result.reason === 'outstanding_obligations'
          ? {
              kind: 'rejected' as const,
              reason: result.reason,
              actions: outstandingActions.parse(result.actions.slice(0, outstandingActionLimit)),
              openActionCount: result.actions.length,
              acknowledgment: result.acknowledgment,
            }
          : { kind: 'rejected' as const, reason: result.reason };
      }
      return {
        kind: 'accepted' as const,
        record: connectionReference(result.connection.connectionId),
        version: versionEnvelope(result.connection.version),
        connection: result.connection,
        providerRevocation: result.providerRevocation,
        replayed: result.kind === 'replayed',
      };
    },
  });

  return [read, list, observe, disconnect];
};
