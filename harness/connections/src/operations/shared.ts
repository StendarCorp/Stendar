import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  canonicalJsonSha256,
} from '@stendar/control/contracts';
import { signedCursors } from '@stendar/control/contracts/signed-cursor';
import {
  DurableRecordReferenceWireSchema,
  OperationIdSchema,
  RecordVersionSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { ConnectionHumanViewWireSchema, type ConnectionsPrincipal } from '../model.js';

export const CONNECTIONS_REQUEST_SCOPE = 'connections:request';
export const CONNECTIONS_READ_SCOPE = 'connections:read';

const owner = 'harness.connections';
const capabilityFamily = 'provider-credentials';
const waitMaximumDurationMs = 30_000;
const outputByteBudget = 65_536;
export const listMaximumLimit = 50;
export const cursorCharacters = 1_024;
const cursorWindowMilliseconds = 600_000;
const invocationRejectionCodes = [...DISPATCHER_INVOCATION_REJECTION_CODES];

export const accessFor = (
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

export const contractBase = <Input, Output>(
  operationId: string,
  description: string,
  input: z.ZodType<Input>,
  output: z.ZodType<Output>,
  sharedEnvelopeRevisions: readonly string[],
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner,
  contractVersion: 1,
  description,
  input,
  output,
  sharedEnvelopeRevisions: [...sharedEnvelopeRevisions],
  compatibility: { kind: 'exact' as const },
  capabilityFamily,
});

export const durableExecution = {
  kind: 'durable' as const,
  idempotencyKey: 'required' as const,
  callerRequestId: 'required' as const,
};

export const durableLifecycle = (cancellationRequest: 'not-applicable') => ({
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
  cancellationRequest: { kind: cancellationRequest },
  stableInvocationRejectionCodes: invocationRejectionCodes,
});

export const immediateLifecycle = (freshness: 'observed-at') => ({
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness: { kind: freshness, staleAfter: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: invocationRejectionCodes,
});

export const durableEnvelopes = [
  'operation-reference.v1',
  'durable-record-reference.v1',
  'record-version.v1',
] as const;

interface StatedRequest {
  readonly expiresAt: string;
  readonly expiresAtMilliseconds: number;
}

export const statesOneExpiry = ({ expiresAt, expiresAtMilliseconds }: StatedRequest): boolean =>
  Date.parse(expiresAt) === expiresAtMilliseconds;

interface RecordedRequest {
  readonly record: { readonly recordId: string };
  readonly request: StatedRequest & { readonly requestId: string };
}

const recordsRequest = ({ record, request }: RecordedRequest): boolean =>
  record.recordId === request.requestId && statesOneExpiry(request);

export const recordsOneRequest = (
  answer: RecordedRequest & {
    readonly version: { readonly value: number };
    readonly request: { readonly version: number };
  },
): boolean => recordsRequest(answer) && answer.version.value === answer.request.version;

export const recordsOneFailure = (
  answer: RecordedRequest & {
    readonly reason: string;
    readonly request: { readonly lastFailureReason: string | null };
  },
): boolean => recordsRequest(answer) && answer.reason === answer.request.lastFailureReason;

interface StatedConnection {
  readonly connectionId: string;
  readonly observation?: { readonly connectionId: string } | null;
}

export const observesItself = ({ connectionId, observation }: StatedConnection): boolean =>
  observation === undefined || observation === null || observation.connectionId === connectionId;

export const recordsOneConnection = ({
  record,
  version,
  connection,
}: {
  readonly record: { readonly recordId: string };
  readonly version: { readonly value: number };
  readonly connection: StatedConnection & { readonly version: number };
}): boolean =>
  record.recordId === connection.connectionId &&
  version.value === connection.version &&
  observesItself(connection);

export const recordReferenceTo = <RecordType extends string>(recordType: RecordType) =>
  DurableRecordReferenceWireSchema.extend({ recordType: z.literal(recordType) }).strict();

export const acceptedOutput = <Record extends z.ZodType, Shape extends z.ZodRawShape>(
  record: Record,
  shape: Shape,
) =>
  z
    .object({
      kind: z.literal('accepted'),
      record,
      version: RecordVersionSchema,
      ...shape,
      replayed: z.boolean(),
    })
    .strict();

export const rejectedOutput = <Reasons extends readonly [string, ...string[]]>(reasons: Reasons) =>
  z.object({ kind: z.literal('rejected'), reason: z.enum(reasons) }).strict();

export const recordOf = <RecordType extends string>(recordType: RecordType, recordId: string) => ({
  revision: 'durable-record-reference.v1' as const,
  kind: 'durable-record-reference' as const,
  recordType,
  recordId,
});

export const versionEnvelope = (value: number) => ({
  revision: 'record-version.v1' as const,
  kind: 'record-version' as const,
  value,
});

export const connectionView = ConnectionHumanViewWireSchema;

export const connectionsPrincipal = (context: VerifiedPrincipalContext): ConnectionsPrincipal =>
  context.kind === 'human-session'
    ? {
        kind: 'human',
        humanId: context.humanId,
        sessionId: context.sessionId,
        workspaceId: context.workspaceId,
      }
    : {
        kind: context.principalKind,
        principalId: context.principalId,
        workspaceId: context.workspaceId,
      };

export const principalOf = (context: unknown): ConnectionsPrincipal =>
  connectionsPrincipal(VerifiedPrincipalContextSchema.parse(context));

export const humanPrincipalOf = (context: unknown, refusal: string) => {
  const principal = principalOf(context);
  if (principal.kind !== 'human') throw new TypeError(refusal);
  return principal;
};

export const durableCommandFor =
  (contractDigest: (operationId: string) => string) =>
  (
    operationId: string,
    input: { readonly idempotencyKey: string; readonly callerRequestId: string },
    principal: ConnectionsPrincipal,
  ) => ({
    principal,
    idempotencyKey: input.idempotencyKey,
    callerRequestId: input.callerRequestId,
    operationContractDigest: contractDigest(operationId),
  });

export const cursorBinding = (input: {
  readonly principal: ConnectionsPrincipal;
  readonly operationId: string;
  readonly filter: unknown;
}): string =>
  canonicalJsonSha256({
    operationId: input.operationId,
    principalKind: input.principal.kind,
    principalId:
      input.principal.kind === 'human' ? input.principal.humanId : input.principal.principalId,
    workspaceId: input.principal.workspaceId,
    filter: input.filter,
  });

export const fitPageToOutputBound = <Item, Position>(input: {
  readonly envelope: { readonly kind: 'listed' } & Readonly<Record<string, string>>;
  readonly items: readonly Item[];
  readonly next: Position | null;
  readonly positionOf: (item: Item) => Position;
}): { readonly items: readonly Item[]; readonly next: Position | null } => {
  const encodedBytes = (count: number, continued: boolean): number =>
    Buffer.byteLength(
      JSON.stringify({
        ...input.envelope,
        items: input.items.slice(0, count),
        nextCursor: continued ? 'x'.repeat(cursorCharacters) : null,
      }),
    );
  let count = input.items.length;
  let next = input.next;
  while (count > 1 && encodedBytes(count, next !== null) > outputByteBudget) {
    count -= 1;
    const last = input.items[count - 1];
    next = last === undefined ? null : input.positionOf(last);
  }
  return { items: input.items.slice(0, count), next };
};

export const makeCursorCodec = () => {
  const cursors = signedCursors({
    claims: z
      .object({
        after: z.string().min(1),
        binding: z.string().regex(/^[0-9a-f]{64}$/u),
        expiresAt: z.number().int(),
      })
      .strict(),
    windowMilliseconds: cursorWindowMilliseconds,
  });
  const encode = (input: {
    readonly after: string;
    readonly binding: string;
    readonly now: number;
  }): string =>
    cursors.seal({
      after: input.after,
      binding: input.binding,
      expiresAt: input.now + cursorWindowMilliseconds,
    });
  const resume = async <Position>(input: {
    readonly cursor: string | undefined;
    readonly binding: string;
    readonly now: number;
    readonly positionOf: (after: string) => Promise<Position | null>;
  }): Promise<
    | { readonly kind: 'start' }
    | { readonly kind: 'after'; readonly position: Position }
    | { readonly kind: 'invalid' }
  > => {
    if (input.cursor === undefined) return { kind: 'start' };
    const opened = cursors.open(input.cursor, input.now);
    if (opened.kind === 'invalid' || opened.claims.binding !== input.binding) {
      return { kind: 'invalid' };
    }
    const position = await input.positionOf(opened.claims.after);
    return position === null ? { kind: 'invalid' } : { kind: 'after', position };
  };
  return { encode, resume };
};
