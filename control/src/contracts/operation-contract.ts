import { fileURLToPath } from 'node:url';
import { getCallSites } from 'node:util';
import { z } from 'zod';
import { OperationIdSchema } from './domain-envelopes.js';

export const OperationOwnerSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z][a-z0-9]*)+$/)
  .max(256);
export const SharedEnvelopeRevisionSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*\.v[1-9][0-9]*$/)
  .max(128);
export const OperationScopeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[.:_-][a-z0-9]+)*$/)
  .max(256);
export const DisclosureProfileSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)+$/)
  .max(256);
export const CapabilityFamilySchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
  .max(64);

export const DISPATCHER_INVOCATION_REJECTION_CODES = [
  'INPUT_INVALID',
  'INPUT_TOO_LARGE',
  'MISSING_SCOPE',
  'OPERATION_DIGEST_STALE',
  'OPERATION_UNAVAILABLE',
  'OPERATION_UNKNOWN',
  'OPERATION_VERSION_STALE',
  'OUTPUT_INVALID',
  'OUTPUT_TOO_LARGE',
] as const;

export const POST_HANDLER_INVOCATION_REJECTION_CODES = [
  'OUTPUT_INVALID',
  'OUTPUT_TOO_LARGE',
] as const satisfies readonly (typeof DISPATCHER_INVOCATION_REJECTION_CODES)[number][];
export type PostHandlerInvocationRejectionCode =
  (typeof POST_HANDLER_INVOCATION_REJECTION_CODES)[number];
const postHandlerInvocationRejectionCodes: ReadonlySet<string> = new Set(
  POST_HANDLER_INVOCATION_REJECTION_CODES,
);
export const isPostHandlerInvocationRejectionCode = (
  code: string,
): code is PostHandlerInvocationRejectionCode => postHandlerInvocationRejectionCodes.has(code);

export const OperationCompatibilitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('exact') }).strict(),
  z
    .object({
      kind: z.literal('reviewed-range'),
      minimumVersion: z.number().int().positive(),
      maximumVersion: z.number().int().positive(),
    })
    .strict(),
]);

export const OperationExecutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('immediate') }).strict(),
  z
    .object({
      kind: z.literal('durable'),
      idempotencyKey: z.literal('required'),
      callerRequestId: z.literal('required'),
    })
    .strict(),
]);

export const OperationStateEffectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('read') }).strict(),
  z.object({ kind: z.literal('inert-create') }).strict(),
  z.object({ kind: z.literal('mutation') }).strict(),
  z.object({ kind: z.literal('human-decision') }).strict(),
  z.object({ kind: z.literal('authority-change') }).strict(),
]);

const OperationReversalSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('self') }).strict(),
  z.object({ kind: z.literal('operation'), operationId: OperationIdSchema }).strict(),
]);

export type OperationReversal = z.infer<typeof OperationReversalSchema>;

export const reversedBySelf = { kind: 'self' } as const satisfies OperationReversal;

export const reversedBy = (operationId: string): OperationReversal => ({
  kind: 'operation',
  operationId: OperationIdSchema.parse(operationId),
});

const reversalTarget = (reversal: OperationReversal): string =>
  reversal.kind === 'self' ? reversal.kind : reversal.operationId;
export const grantsReversedBy = (
  first: OperationReversal,
  ...rest: OperationReversal[]
): { kind: 'grants'; reversals: [OperationReversal, ...OperationReversal[]] } => ({
  kind: 'grants',
  reversals: [
    first,
    ...new Map(
      rest
        .filter((reversal) => reversalTarget(reversal) !== reversalTarget(first))
        .map((reversal) => [reversalTarget(reversal), reversal]),
    ).values(),
  ],
});

const OperationAuthorityEffectSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('grants'),
      reversals: z
        .tuple([OperationReversalSchema], OperationReversalSchema)
        .refine((reversals) => new Set(reversals.map(reversalTarget)).size === reversals.length),
    })
    .strict(),
  z.object({ kind: z.literal('uses') }).strict(),
  z.object({ kind: z.literal('reduces') }).strict(),
  z.object({ kind: z.literal('neither') }).strict(),
]);

export const OperationAccessSchema = z
  .object({
    audience: z.enum(['human', 'non-human', 'any']),
    principalClass: z.enum(['verified', 'human-session', 'agent-or-automation']),
    requiredScopes: z.array(OperationScopeSchema).max(128),
    presence: z.enum(['none', 'fresh-human-presence']),
    disclosureProfile: DisclosureProfileSchema,
    sizeBounds: z
      .object({
        inputBytes: z.number().int().positive(),
        outputBytes: z.number().int().positive(),
      })
      .strict(),
    secretInputFields: z
      .array(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/))
      .min(1)
      .max(8)
      .refine((names) => new Set(names).size === names.length)
      .optional(),
  })
  .strict();

const NotApplicableSchema = z.object({ kind: z.literal('not-applicable') }).strict();

export const OperationLifecycleSchema = z
  .object({
    recovery: z.discriminatedUnion('kind', [
      NotApplicableSchema,
      z
        .object({
          kind: z.literal('idempotency-binding'),
          binding: z.literal('principal-operation-key'),
          mismatch: z.literal('reject'),
        })
        .strict(),
    ]),
    wait: z.discriminatedUnion('kind', [
      NotApplicableSchema,
      z
        .object({
          kind: z.literal('bounded-record-observation'),
          maximumDurationMs: z.number().int().positive(),
          disconnectEffect: z.literal('none'),
        })
        .strict(),
    ]),
    pagination: z.discriminatedUnion('kind', [
      NotApplicableSchema,
      z
        .object({
          kind: z.literal('opaque-cursor'),
          scopedToPrincipal: z.literal(true),
          expiring: z.literal(true),
        })
        .strict(),
    ]),
    freshness: z.discriminatedUnion('kind', [
      NotApplicableSchema,
      z
        .object({
          kind: z.literal('observed-at'),
          staleAfter: z.enum(['not-applicable', 'included']),
        })
        .strict(),
    ]),
    cancellationRequest: z.discriminatedUnion('kind', [
      NotApplicableSchema,
      z
        .object({
          kind: z.literal('request-only'),
          providerConfirmationRequired: z.literal(true),
        })
        .strict(),
    ]),
    stableInvocationRejectionCodes: z
      .array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/))
      .min(1)
      .max(128),
  })
  .strict();

export type OperationLifecycle = z.infer<typeof OperationLifecycleSchema>;

export interface KeyRecoveryLifecycle {
  readonly recovery: Extract<
    OperationLifecycle['recovery'],
    { readonly kind: 'idempotency-binding' }
  >;
}

export const recoversByIdempotencyKey = <Lifecycle extends Pick<OperationLifecycle, 'recovery'>>(
  lifecycle: Lifecycle,
): lifecycle is Lifecycle & KeyRecoveryLifecycle =>
  lifecycle.recovery.kind === 'idempotency-binding';

export const RESULT_OUTCOMES = ['succeeded', 'refused'] as const;
export const ResultOutcomeSchema = z.enum(RESULT_OUTCOMES);
export type ResultOutcome = z.infer<typeof ResultOutcomeSchema>;
export const ResultKindSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*$/)
  .max(64);
export const ResultOutcomesSchema = z.record(ResultKindSchema, ResultOutcomeSchema);
type KindedOutput<Output> = Extract<Output, { readonly kind: string }>;
export type ResultOutcomes<Output = unknown> = [KindedOutput<Output>] extends [never]
  ? Readonly<Record<string, ResultOutcome>>
  : Readonly<Record<KindedOutput<Output>['kind'], ResultOutcome>>;

export const OperationContractBoundarySchema = z
  .object({
    operationId: OperationIdSchema,
    owner: OperationOwnerSchema,
    contractVersion: z.number().int().positive(),
    description: z.string().min(1).max(1024).optional(),
    input: z.instanceof(z.ZodType),
    output: z.instanceof(z.ZodType),
    sharedEnvelopeRevisions: z.array(SharedEnvelopeRevisionSchema).min(1).max(64),
    compatibility: OperationCompatibilitySchema,
    execution: OperationExecutionSchema,
    stateEffect: OperationStateEffectSchema,
    authorityEffect: OperationAuthorityEffectSchema,
    access: OperationAccessSchema,
    lifecycle: OperationLifecycleSchema,
    resultOutcomes: ResultOutcomesSchema,
    capabilityFamily: CapabilityFamilySchema.optional(),
    aliases: z.array(OperationIdSchema).optional(),
  })
  .strict();

export type OperationContract = z.infer<typeof OperationContractBoundarySchema>;
export type OperationHandler<Input = unknown, Output = unknown, Context = undefined> = (
  input: Input,
  context: Context,
) => Promise<Output>;

type RegisteredHandler<Input, Output, Context> = {
  register(input: Input, context: Context): Promise<Output>;
}['register'];

export interface OperationDefinition<Input = unknown, Output = unknown, Context = unknown> {
  readonly contract: OperationContract & {
    readonly input: z.ZodType<Input>;
    readonly output: z.ZodType<Output>;
  };
  readonly handler: RegisteredHandler<Input, Output, Context>;
}

const handlerOrigins = new WeakMap<object, string>();

const callerModulePath = (): string => {
  const scriptName = getCallSites(3)[2]?.scriptName ?? '';
  return scriptName.startsWith('file:') ? fileURLToPath(scriptName) : scriptName;
};

export const operationOrigin = (definition: { readonly handler: object }): string | undefined =>
  handlerOrigins.get(definition.handler);

export const defineOperation = <Input, Output, Context = unknown>(
  definition: OperationDefinition<Input, Output, Context>,
): OperationDefinition<Input, Output, Context> => {
  if (!handlerOrigins.has(definition.handler)) {
    handlerOrigins.set(definition.handler, callerModulePath());
  }
  return definition;
};

type ResultFields<Result, Kind extends string> = Exclude<
  keyof Extract<Result, { readonly kind: Kind }>,
  'kind'
>;

export type ResultShapes<
  Result extends { readonly kind: string },
  Payload extends string,
  Begun extends Result['kind'],
> = {
  readonly [Kind in Result['kind']]: Kind extends Begun
    ? 'begun'
    : [ResultFields<Result, Kind>] extends [never]
      ? 'bare'
      : [ResultFields<Result, Kind>] extends [Payload]
        ? `with-${Payload}`
        : never;
};

export const kindsWithShape = <Kind extends string, Shape extends string>(
  shapes: Readonly<Record<Kind, Shape>>,
  shape: Shape,
): readonly [Kind, ...Kind[]] => {
  const named = (value: string): value is Kind => value in shapes;
  const matching = Object.keys(shapes)
    .filter(named)
    .filter((kind) => shapes[kind] === shape);
  const first = matching.at(0);
  if (first === undefined) {
    throw new TypeError(`no result kind answers with the shape ${shape}`);
  }
  return [first, ...matching.slice(1)];
};

export type InvocationOutcome =
  | { readonly kind: 'succeeded' }
  | { readonly kind: 'refused'; readonly code: string };

const RefusalCodeSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
const RefusalDetailSchema = z
  .object({
    kind: z.string(),
    reason: z.unknown().optional(),
    blocker: z.object({ code: z.unknown() }).loose().optional(),
  })
  .loose();

const refusalCode = (detail: z.infer<typeof RefusalDetailSchema>): string => {
  const reason = RefusalCodeSchema.safeParse(detail.reason);
  if (reason.success) return reason.data;
  const blocker = RefusalCodeSchema.safeParse(detail.blocker?.code);
  if (blocker.success) return blocker.data;
  return RefusalCodeSchema.safeParse(detail.kind).success ? detail.kind : 'refused';
};

export const invocationOutcome = (
  resultOutcomes: Readonly<Record<string, ResultOutcome>>,
  output: unknown,
): InvocationOutcome => {
  if (Object.keys(resultOutcomes).length === 0) return { kind: 'succeeded' };
  const detail = RefusalDetailSchema.safeParse(output);
  if (!detail.success) return { kind: 'refused', code: 'OUTPUT_INVALID' };
  return Object.hasOwn(resultOutcomes, detail.data.kind) &&
    resultOutcomes[detail.data.kind] === 'succeeded'
    ? { kind: 'succeeded' }
    : { kind: 'refused', code: refusalCode(detail.data) };
};
