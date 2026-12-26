import { z } from 'zod';
import {
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  InstantSchema,
  canonicalInstant,
  OffsetDateTimeSchema,
  compareDecimal,
  decimalToScaled,
  scaledToDecimal,
  type Decimal,
  type EffectFacts,
  RefusedValueError,
} from '../../contracts/index.js';

export const STANDING_AUTHORIZATION_LIST_OPERATION =
  'authority.standing-authorization.list' as const;
export const STANDING_AUTHORIZATION_REVOKE_OPERATION =
  'authority.standing-authorization.revoke' as const;

declare const StandingAuthorizationIdTypeId: unique symbol;

export const STANDING_AUTHORIZATION_DEFAULT_ROLLING_WINDOW_MILLISECONDS = 86_400_000;

export type StandingAuthorizationId = string & {
  readonly [StandingAuthorizationIdTypeId]: typeof StandingAuthorizationIdTypeId;
};

const isStandingAuthorizationId = (value: string): value is StandingAuthorizationId =>
  /^sta_[0-9a-f]{32}$/u.test(value);

export const standingAuthorizationId = (value: string): StandingAuthorizationId => {
  if (!isStandingAuthorizationId(value)) {
    throw new RefusedValueError('standing authorization ID must match the generated identifier');
  }
  return value;
};

const compareByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const strictlyIncreasing =
  <T>(compare: (left: T, right: T) => number) =>
  (values: readonly T[]): boolean =>
    values.every((value, index) => index === 0 || compare(values[index - 1]!, value) < 0);

type DocumentForm = 'canonical' | 'stored' | 'wire';

const filterSchema = <T>(
  item: z.ZodType<T>,
  compare: (left: T, right: T) => number,
  form: DocumentForm,
) =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('any') }).strict(),
    z
      .object({
        kind: z.literal('list'),
        values:
          form === 'wire'
            ? z.array(item).min(1)
            : z.array(item).min(1).refine(strictlyIncreasing(compare)),
      })
      .strict(),
  ]);

const executionBindingSchema = z
  .object({
    bindingId: EffectFactsSchema.shape.bindingId,
    revision: EffectFactsSchema.shape.bindingRevision,
  })
  .strict();

type ExecutionBinding = z.infer<typeof executionBindingSchema>;

const compareExecutionBindings = (left: ExecutionBinding, right: ExecutionBinding): number =>
  compareByCodeUnit(left.bindingId, right.bindingId) || left.revision - right.revision;

const windowMillisecondsSchema = z.number().int().positive();

const expiresAtSchema = (form: DocumentForm) =>
  form === 'canonical' ? InstantSchema : OffsetDateTimeSchema;

export const StandingAuthorizationSubjectSchema = z
  .object({
    principalKind: z.enum(['agent', 'automation']),
    principalId: z.string().min(1),
  })
  .strict();

const documentSchema = (form: DocumentForm) =>
  z
    .object({
      subject: StandingAuthorizationSubjectSchema,
      workspaceId: EffectFactsSchema.shape.workspaceId,
      effectType: EffectFactsSchema.shape.effectType,
      accounts: filterSchema(EffectFactsSchema.shape.accountId, compareByCodeUnit, form),
      instruments: filterSchema(
        EffectFactsSchema.shape.instrumentIds.element,
        compareByCodeUnit,
        form,
      ),
      sides: filterSchema(EffectFactsSchema.shape.side, compareByCodeUnit, form),
      executionPostures: filterSchema(ExecutionPostureSchema, compareByCodeUnit, form),
      executionBindings: filterSchema(executionBindingSchema, compareExecutionBindings, form),
      perActionNotional: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('bounded'), amount: DecimalSchema }).strict(),
        z.object({ kind: z.literal('unbounded') }).strict(),
      ]),
      rollingNotional: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('bounded'),
            amount: DecimalSchema,
            windowMilliseconds: windowMillisecondsSchema,
          })
          .strict(),
        z.object({ kind: z.literal('unbounded') }).strict(),
      ]),
      rollingCount: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('bounded'),
            count: z.number().int().positive(),
            windowMilliseconds: windowMillisecondsSchema,
          })
          .strict(),
        z.object({ kind: z.literal('unbounded') }).strict(),
      ]),
      expiry: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('at'), expiresAt: expiresAtSchema(form) }).strict(),
        z.object({ kind: z.literal('no_expiry') }).strict(),
      ]),
      composition: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('standalone_only') }).strict(),
      ]),
      uncertainty: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('none') }).strict(),
        z
          .object({
            kind: z.literal('bounded'),
            notional: DecimalSchema,
            graceMilliseconds: z.number().int().nonnegative(),
          })
          .strict(),
        z.object({ kind: z.literal('unbounded') }).strict(),
      ]),
    })
    .strict();

export const StandingAuthorizationDocumentSchema = documentSchema('canonical');

export const StandingAuthorizationStoredDocumentSchema = documentSchema('stored');

export const StandingAuthorizationDocumentWireSchema = documentSchema('wire');

export type StandingAuthorizationSubject = z.infer<typeof StandingAuthorizationSubjectSchema>;
export type StandingAuthorizationDocument = z.infer<typeof StandingAuthorizationDocumentSchema>;

export const canonicalStandingAuthorizationDocument = (
  document: StandingAuthorizationDocument,
): StandingAuthorizationDocument =>
  document.expiry.kind === 'at'
    ? {
        ...document,
        expiry: { kind: 'at', expiresAt: canonicalInstant(document.expiry.expiresAt) },
      }
    : document;

export type StandingAuthorizationMatchField =
  | 'subject'
  | 'workspaceId'
  | 'effectType'
  | 'accounts'
  | 'instruments'
  | 'sides'
  | 'executionPostures'
  | 'executionBindings'
  | 'perActionNotional'
  | 'expiry';

export type StandingAuthorizationMatch =
  | { readonly kind: 'match' }
  | { readonly kind: 'no_match'; readonly field: StandingAuthorizationMatchField };

type Filter<T> =
  | { readonly kind: 'any' }
  | { readonly kind: 'list'; readonly values: readonly T[] };

const accepts = <T>(filter: Filter<T>, accept: (value: T) => boolean): boolean =>
  filter.kind === 'any' || filter.values.some(accept);

const acceptsValue = (filter: Filter<string>, value: string): boolean =>
  accepts(filter, (candidate) => candidate === value);

const parseExpiresAt = (expiresAt: string): string => {
  const parsed = InstantSchema.safeParse(expiresAt);
  if (!parsed.success) {
    throw new TypeError('standing authorization expiry must be an offset datetime', {
      cause: parsed.error,
    });
  }
  return parsed.data;
};

const expiresAtMilliseconds = (expiresAt: string): number => Date.parse(parseExpiresAt(expiresAt));

const parseCanonicalDecimal = (value: unknown, message: string): Decimal => {
  const parsed = DecimalSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError(message, { cause: parsed.error });
  }
  return parsed.data;
};

const perActionAmount = (document: StandingAuthorizationDocument): Decimal | null =>
  document.perActionNotional.kind === 'bounded'
    ? parseCanonicalDecimal(
        document.perActionNotional.amount,
        'standing authorization per-action notional must be a canonical decimal',
      )
    : null;

const parseEffectFacts = (value: unknown): EffectFacts => {
  const parsed = EffectFactsSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError('standing authorization effect facts are invalid', { cause: parsed.error });
  }
  return parsed.data;
};

const parseStandingAuthorizationDocument = (value: unknown): StandingAuthorizationDocument => {
  const parsed = StandingAuthorizationDocumentSchema.safeParse(value);
  if (!parsed.success) {
    throw new TypeError('standing authorization document is invalid', { cause: parsed.error });
  }
  return parsed.data;
};

export const matchStandingAuthorization = (input: {
  readonly document: StandingAuthorizationDocument;
  readonly facts: EffectFacts;
  readonly proposer: StandingAuthorizationSubject;
  readonly now: number;
}): StandingAuthorizationMatch => {
  const document = parseStandingAuthorizationDocument(input.document);
  const { proposer, now } = input;
  const facts = parseEffectFacts(input.facts);
  if (!Number.isFinite(now)) {
    throw new TypeError('standing authorization clock must be a finite number');
  }
  const conditions: readonly (readonly [StandingAuthorizationMatchField, () => boolean])[] = [
    [
      'subject',
      () =>
        document.subject.principalKind === proposer.principalKind &&
        document.subject.principalId === proposer.principalId,
    ],
    ['workspaceId', () => document.workspaceId === facts.workspaceId],
    ['effectType', () => document.effectType === facts.effectType],
    ['accounts', () => acceptsValue(document.accounts, facts.accountId)],
    [
      'instruments',
      () =>
        facts.instrumentIds.every((instrumentId) =>
          acceptsValue(document.instruments, instrumentId),
        ),
    ],
    ['sides', () => acceptsValue(document.sides, facts.side)],
    ['executionPostures', () => acceptsValue(document.executionPostures, facts.executionPosture)],
    [
      'executionBindings',
      () =>
        accepts(
          document.executionBindings,
          (binding) =>
            binding.bindingId === facts.bindingId && binding.revision === facts.bindingRevision,
        ),
    ],
    [
      'perActionNotional',
      () => {
        const amount = perActionAmount(document);
        return amount === null || compareDecimal(facts.worstCaseNotional, amount) <= 0;
      },
    ],
    [
      'expiry',
      () =>
        document.expiry.kind === 'no_expiry' ||
        now < expiresAtMilliseconds(document.expiry.expiresAt),
    ],
  ];
  for (const [field, holds] of conditions) {
    if (!holds()) return { kind: 'no_match', field };
  }
  return { kind: 'match' };
};

export interface StandingAuthorizationWindowTotals {
  readonly notional: Decimal;
  readonly count: number;
}

export interface StandingAuthorizationRemaining {
  readonly notional:
    | { readonly kind: 'bounded'; readonly amount: Decimal }
    | { readonly kind: 'unbounded' };
  readonly count:
    | { readonly kind: 'bounded'; readonly count: number }
    | { readonly kind: 'unbounded' };
}

const flooredDifference = (amount: Decimal, total: Decimal): Decimal => {
  const difference = decimalToScaled(amount) - decimalToScaled(total);
  return scaledToDecimal(difference > 0n ? difference : 0n);
};

const parseWindowNotional = (value: unknown): Decimal =>
  parseCanonicalDecimal(
    value,
    'standing authorization window notional must be a canonical decimal',
  );

const parseRemainingNotional = (value: unknown): Decimal =>
  parseCanonicalDecimal(
    value,
    'standing authorization remaining notional must be a canonical decimal',
  );

const nonNegativeSafeInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

const positiveSafeInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

const parseRollingBounds = (input: {
  readonly document: StandingAuthorizationDocument;
  readonly totals: StandingAuthorizationWindowTotals;
}): {
  readonly notional: { readonly bound: Decimal; readonly total: Decimal } | null;
  readonly count: { readonly bound: number; readonly total: number } | null;
} => {
  const document = parseStandingAuthorizationDocument(input.document);
  const { rollingNotional, rollingCount } = document;
  if (rollingCount.kind === 'bounded' && !positiveSafeInteger(rollingCount.count)) {
    throw new TypeError('standing authorization rolling count must be a positive safe integer');
  }
  if (rollingCount.kind === 'bounded' && !nonNegativeSafeInteger(input.totals.count)) {
    throw new TypeError('standing authorization window count must be a non-negative safe integer');
  }
  return {
    notional:
      rollingNotional.kind === 'unbounded'
        ? null
        : {
            bound: parseCanonicalDecimal(
              rollingNotional.amount,
              'standing authorization rolling notional must be a canonical decimal',
            ),
            total: parseWindowNotional(input.totals.notional),
          },
    count:
      rollingCount.kind === 'unbounded'
        ? null
        : { bound: rollingCount.count, total: input.totals.count },
  };
};

export const remainingCapacity = (input: {
  readonly document: StandingAuthorizationDocument;
  readonly totals: StandingAuthorizationWindowTotals;
}): StandingAuthorizationRemaining => {
  const { notional, count } = parseRollingBounds(input);
  return {
    notional:
      notional === null
        ? { kind: 'unbounded' }
        : { kind: 'bounded', amount: flooredDifference(notional.bound, notional.total) },
    count:
      count === null
        ? { kind: 'unbounded' }
        : { kind: 'bounded', count: Math.max(count.bound - count.total, 0) },
  };
};

export const isSufficient = (input: {
  readonly document: StandingAuthorizationDocument;
  readonly totals: StandingAuthorizationWindowTotals;
  readonly facts: EffectFacts;
}): boolean => {
  const { notional, count } = parseRollingBounds(input);
  const facts = parseEffectFacts(input.facts);
  const notionalSufficient =
    notional === null ||
    decimalToScaled(notional.total) + decimalToScaled(facts.worstCaseNotional) <=
      decimalToScaled(notional.bound);
  const countSufficient = count === null || count.total + facts.count <= count.bound;
  return notionalSufficient && countSufficient;
};

export interface NarrowestCandidate {
  readonly sequence: number;
  readonly document: StandingAuthorizationDocument;
  readonly remaining: StandingAuthorizationRemaining;
}

const anyFilterCount = (document: StandingAuthorizationDocument): number =>
  [
    document.accounts,
    document.instruments,
    document.sides,
    document.executionPostures,
    document.executionBindings,
  ].filter((filter) => filter.kind === 'any').length;

const compareBoundedFirst = <T>(
  left: T | null,
  right: T | null,
  compareBounded: (left: T, right: T) => number,
): number => {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return compareBounded(left, right);
};

const remainingNotionalAmount = (remaining: StandingAuthorizationRemaining): Decimal | null =>
  remaining.notional.kind === 'bounded' ? parseRemainingNotional(remaining.notional.amount) : null;

const expiryMilliseconds = (document: StandingAuthorizationDocument): number | null =>
  document.expiry.kind === 'at' ? expiresAtMilliseconds(document.expiry.expiresAt) : null;

export const compareNarrowest = (left: NarrowestCandidate, right: NarrowestCandidate): number =>
  anyFilterCount(left.document) - anyFilterCount(right.document) ||
  compareBoundedFirst(
    perActionAmount(left.document),
    perActionAmount(right.document),
    compareDecimal,
  ) ||
  compareBoundedFirst(
    remainingNotionalAmount(left.remaining),
    remainingNotionalAmount(right.remaining),
    compareDecimal,
  ) ||
  compareBoundedFirst(
    expiryMilliseconds(left.document),
    expiryMilliseconds(right.document),
    (leftExpiry, rightExpiry) => leftExpiry - rightExpiry,
  ) ||
  left.sequence - right.sequence;

export const selectNarrowest = <C extends NarrowestCandidate>(
  candidates: readonly C[],
): C | null => {
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.sequence)) {
      throw new TypeError('standing authorization sequence must be a finite safe integer');
    }
    if (candidate.remaining.notional.kind === 'bounded') {
      parseRemainingNotional(candidate.remaining.notional.amount);
    }
  }
  if (new Set(candidates.map((candidate) => candidate.sequence)).size !== candidates.length) {
    throw new TypeError('standing authorization candidates must have distinct sequences');
  }
  return [...candidates].sort(compareNarrowest)[0] ?? null;
};
