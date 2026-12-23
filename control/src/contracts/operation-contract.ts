import { fileURLToPath } from 'node:url';
import { getCallSites } from 'node:util';
import { z } from 'zod';
import { OperationIdSchema, type VerifiedPrincipalContext } from './domain-envelopes.js';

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

export const OWNER_CONFIRMATION_REJECTION_CODE = 'OWNER_CONFIRMATION_REQUIRED' as const;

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
    ownerDecision: z.literal('required').optional(),
    ownerDecisionThrough: z
      .object({
        association: z.literal('unrestricted'),
        ownerConfirms: z.enum(['always', 'when-it-widens']),
      })
      .strict()
      .optional(),
    ownerView: z.literal('workspace').optional(),
    linkedAgentRead: z.literal('unrestricted').optional(),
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

const RESULT_OUTCOMES = ['succeeded', 'refused'] as const;
const ResultOutcomeSchema = z.enum(RESULT_OUTCOMES);
export type ResultOutcome = z.infer<typeof ResultOutcomeSchema>;
const ResultKindSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]*$/)
  .max(64);
const DiagnosticCodeSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/);
const ResultOutcomesSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('by-result-kind'),
      outcomes: z.record(ResultKindSchema, ResultOutcomeSchema),
    })
    .strict(),
  z.object({ kind: z.literal('by-accepted-flag'), refusedCode: DiagnosticCodeSchema }).strict(),
  z.object({ kind: z.literal('always-succeeded') }).strict(),
]);
type DeclaredResultOutcomes = z.infer<typeof ResultOutcomesSchema>;
type KindedOutput<Output> = Extract<Output, { readonly kind: string }>;
export type KindOutcomes<Output> = Readonly<Record<KindedOutput<Output>['kind'], ResultOutcome>>;
type KindlessResultOutcomes<Output> = [Output] extends [{ readonly accepted: boolean }]
  ? { readonly kind: 'by-accepted-flag'; readonly refusedCode: string }
  : { readonly kind: 'always-succeeded' };
export type ResultOutcomes<Output = unknown> = [KindedOutput<Output>] extends [never]
  ? KindlessResultOutcomes<Output>
  : { readonly kind: 'by-result-kind'; readonly outcomes: KindOutcomes<Output> };

export const outcomesByKind = <const Outcomes extends Readonly<Record<string, ResultOutcome>>>(
  outcomes: Outcomes,
) => ({ kind: 'by-result-kind' as const, outcomes });

export const outcomesByAcceptedFlag = (refusedCode: string) => ({
  kind: 'by-accepted-flag' as const,
  refusedCode,
});

export const outcomesAlwaysSucceeded = () => ({ kind: 'always-succeeded' as const });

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
export interface OperationGrantEvidence {
  readonly principal: VerifiedPrincipalContext;
  readonly operationId: string;
  readonly inputDigest: string;
  readonly throughAssociation?: {
    readonly requiredScopes: readonly string[];
    readonly ownerConfirms: boolean;
    readonly listedAs: 'always' | 'when-it-widens';
  };
  readonly decidedForOwnerId?: string;
  readonly answering?: { readonly confirmationId: string };
}

export interface OwnerDecidedThrough {
  readonly associationId: string;
  readonly decisionRecordId: string;
}

export const setterColumnCheck = (column: string): string =>
  `CHECK (${column} IS NULL OR (length(${column}) = 36 AND ${column} GLOB 'cra_*' AND substr(${column}, 5) NOT GLOB '*[^0-9a-f]*'))`;

export const decidedByEvidence = (
  humanId: string,
  through: OwnerDecidedThrough | null | undefined,
): Readonly<Record<string, string>> =>
  through === null || through === undefined
    ? {}
    : {
        decidedForOwnerId: humanId,
        throughAssociationId: through.associationId,
        decisionRecordId: through.decisionRecordId,
      };

export class OwnerConfirmationNeeded extends Error {
  readonly reason: 'always' | 'widens';
  readonly judgedFactJson: string;
  constructor(input: { readonly reason: 'always' | 'widens'; readonly judgedFactJson: string }) {
    super(
      input.reason === 'widens'
        ? "the change would give a credential more authority, or what it changes can't be judged, so the owner confirms it"
        : 'the owner confirms this decision each time',
    );
    this.name = 'OwnerConfirmationNeeded';
    this.reason = input.reason;
    this.judgedFactJson = input.judgedFactJson;
  }
}

export class OwnerAnswerRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`the owner's answer to the ask was refused (${reason})`);
    this.name = 'OwnerAnswerRefused';
    this.reason = reason;
  }
}

export const refusalIssueCode = (reason: string): string =>
  reason.toUpperCase().replaceAll('-', '_');

export const STORED_RECORD_UNREADABLE_ISSUE = 'STORED_RECORD_UNREADABLE';

export const OUTPUT_REJECTION_CODES = ['OUTPUT_INVALID', 'OUTPUT_TOO_LARGE'] as const;

export class StoredRecordUnreadable extends Error {
  constructor(cause: unknown) {
    super(
      "a stored record this change has to read can't be read, so nothing changed and no ask was made",
      { cause },
    );
    this.name = 'StoredRecordUnreadable';
  }
}

const inCauses = <T>(thrown: unknown, found: (value: unknown) => value is T): T | undefined => {
  const seen = new Set<unknown>();
  let current = thrown;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    if (found(current)) return current;
    seen.add(current);
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
};

export const ownerAnswerRefused = (thrown: unknown): OwnerAnswerRefused | undefined =>
  inCauses(thrown, (value): value is OwnerAnswerRefused => value instanceof OwnerAnswerRefused);

export const storedRecordUnreadable = (thrown: unknown): StoredRecordUnreadable | undefined =>
  inCauses(
    thrown,
    (value): value is StoredRecordUnreadable => value instanceof StoredRecordUnreadable,
  );

export const ownerConfirmationNeeded = (thrown: unknown): OwnerConfirmationNeeded | undefined =>
  inCauses(
    thrown,
    (value): value is OwnerConfirmationNeeded => value instanceof OwnerConfirmationNeeded,
  );

export const grantDeciderId = (grant: OperationGrantEvidence): string => {
  if (grant.principal.kind === 'human-session') return String(grant.principal.humanId);
  if (grant.decidedForOwnerId === undefined) {
    throw new TypeError('a linked credential decides only for the owner its association names');
  }
  return grant.decidedForOwnerId;
};

export const requireGrantEvidence = (
  grant: OperationGrantEvidence | undefined,
): OperationGrantEvidence => {
  if (grant === undefined) {
    throw new TypeError('a grant handler runs only with the owner decision it was admitted by');
  }
  return grant;
};

export type OperationHandler<Input = unknown, Output = unknown, Context = undefined> = (
  input: Input,
  context: Context,
  grant?: OperationGrantEvidence,
) => Promise<Output>;

type RegisteredHandler<Input, Output, Context> = {
  register(input: Input, context: Context, grant?: OperationGrantEvidence): Promise<Output>;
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

const KindedResultSchema = z
  .object({
    kind: z.string(),
    reason: z.unknown().optional(),
    blocker: z.unknown().optional(),
  })
  .loose();
const BlockerCodeSchema = z.object({ code: z.unknown() }).loose();
const AcceptedFlagSchema = z.object({ accepted: z.boolean() }).loose();

const refusalCode = (result: z.infer<typeof KindedResultSchema>): string => {
  const reason = DiagnosticCodeSchema.safeParse(result.reason);
  if (reason.success) return reason.data;
  const blocker = BlockerCodeSchema.safeParse(result.blocker);
  if (blocker.success) {
    const code = DiagnosticCodeSchema.safeParse(blocker.data.code);
    if (code.success) return code.data;
  }
  return DiagnosticCodeSchema.safeParse(result.kind).success ? result.kind : 'refused';
};

const outputInvalid: InvocationOutcome = { kind: 'refused', code: 'OUTPUT_INVALID' };

export const invocationOutcome = (
  resultOutcomes: DeclaredResultOutcomes,
  output: unknown,
): InvocationOutcome => {
  switch (resultOutcomes.kind) {
    case 'always-succeeded':
      return { kind: 'succeeded' };
    case 'by-accepted-flag': {
      const flagged = AcceptedFlagSchema.safeParse(output);
      if (!flagged.success) return outputInvalid;
      return flagged.data.accepted
        ? { kind: 'succeeded' }
        : { kind: 'refused', code: resultOutcomes.refusedCode };
    }
    case 'by-result-kind': {
      const result = KindedResultSchema.safeParse(output);
      if (!result.success) return outputInvalid;
      return Object.hasOwn(resultOutcomes.outcomes, result.data.kind) &&
        resultOutcomes.outcomes[result.data.kind] === 'succeeded'
        ? { kind: 'succeeded' }
        : { kind: 'refused', code: refusalCode(result.data) };
    }
  }
};
