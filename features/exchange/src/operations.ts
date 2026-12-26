import type {
  PlanBuild,
  PlanBuildResult,
  PlanDraft,
  PolicyExpectation,
  ReadOnlyAccess,
  StorePlan,
} from '@stendar/control/actions';
import type { CapabilityControlsDocument } from '@stendar/control/authority/capability-controls';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  type ValuationBasisReader,
} from '@stendar/control/contracts';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { Effect } from 'effect';
import { z } from 'zod';
import {
  ExchangeQuoteSchema,
  readInstrumentQuote,
  type ExchangeExecutionBinding,
} from './binding.js';
import { ExchangePlanInputV2Schema, type ExchangePlanInputV2 } from './envelope-v2.js';
import { EXCHANGE_EFFECT_TYPE, exchangeInstrumentId } from './envelope.js';
import {
  ExchangePlanBlockerSchema,
  ExchangePreviewV2Schema,
  ExchangeReadinessSchema,
  exchangePreviewValidUntil,
  planExchangeV2,
  secretShapedAccountIdBlocker,
  type ExchangePlanV2Blocked,
  type ExchangeReadinessEntry,
} from './planning-v2.js';

const EXCHANGE_PLAN_SCOPE = 'exchange:plan';

const blockerSchema = ExchangePlanBlockerSchema;

const policyExpectationSchema = z
  .object({
    revision: z.number().int().positive(),
    decision: z.enum(['allow', 'approval_required', 'deny']),
    ruleName: z.string().min(1).max(128).nullable(),
    control: z.enum(['policy_rule', 'default_decision', 'raise_limit', 'standing_authorization']),
  })
  .strict() satisfies z.ZodType<PolicyExpectation>;

const [quantityInputs, quoteNotionalInputs] = ExchangePlanInputV2Schema.options;

const exchangePlanInputSchema = z.union([
  ...quantityInputs.options,
  ...quoteNotionalInputs.options,
]);

const exchangePlanOutputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('planned'),
      planId: z.string().regex(/^pln_[0-9a-f]{32}$/u),
      planDigest: z.string().regex(/^[a-f0-9]{64}$/u),
      preview: ExchangePreviewV2Schema,
      validUntil: exchangePreviewValidUntil,
      policyExpectation: policyExpectationSchema,
      readiness: ExchangeReadinessSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('blocked'),
      blocker: blockerSchema,
      readiness: ExchangeReadinessSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('clock_uncertain'),
      clock: z
        .object({
          state: z.enum(['stabilizing', 'behind-last-trusted']),
          retryAfterMilliseconds: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict(),
]);

type ExchangePlanOutput = z.infer<typeof exchangePlanOutputSchema>;

export const exchangePlanContract = {
  operationId: OperationIdSchema.parse('exchange.plan'),
  owner: 'feature.exchange',
  contractVersion: 1,
  description:
    'Plan an exchange as an inert plan with a preview and an informative policy expectation',
  input: exchangePlanInputSchema,
  output: exchangePlanOutputSchema,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({
    planned: 'succeeded' as const,
    blocked: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'any' as const,
    principalClass: 'verified' as const,
    requiredScopes: [EXCHANGE_PLAN_SCOPE],
    presence: 'none' as const,
    disclosureProfile: 'exchange.plan.result',
    sizeBounds: { inputBytes: 4096, outputBytes: 65536 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
  capabilityFamily: 'exchange-execution',
};

const exchangeQuoteReadInputSchema = quantityInputs.options[0]
  .pick({ bindingId: true, accountId: true, baseAsset: true, quoteAsset: true })
  .strict();

const exchangeQuoteReadOutputSchema = z.discriminatedUnion('kind', [
  ExchangeQuoteSchema.pick({ instrumentId: true, bid: true, ask: true, observedAt: true })
    .extend({ kind: z.literal('quote') })
    .strict(),
  z.object({ kind: z.literal('blocked'), blocker: blockerSchema }).strict(),
]);

type ExchangeQuoteReadOutput = z.infer<typeof exchangeQuoteReadOutputSchema>;

export const exchangeQuoteReadContract = {
  operationId: OperationIdSchema.parse('exchange.quote.read'),
  owner: 'feature.exchange',
  contractVersion: 1,
  description: "Read the venue's current bid and ask for a pair on an execution binding",
  input: exchangeQuoteReadInputSchema,
  output: exchangeQuoteReadOutputSchema,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  resultOutcomes: outcomesByKind({ quote: 'succeeded' as const, blocked: 'refused' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'any' as const,
    principalClass: 'verified' as const,
    requiredScopes: [EXCHANGE_PLAN_SCOPE],
    presence: 'none' as const,
    disclosureProfile: 'exchange.quote.read.result',
    sizeBounds: { inputBytes: 4096, outputBytes: 4096 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'observed-at' as const, staleAfter: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
  capabilityFamily: 'exchange-execution',
};

export const exchangeOperationScopeSources = [
  exchangePlanContract,
  exchangeQuoteReadContract,
] as const;

export type ExchangeOperationsDependencies = {
  readonly bindingSource: 'static' | 'connections';
  readonly readOnlyAccess: (bindingId: string) => ReadOnlyAccess;
  readonly storePlan: StorePlan;
  readonly resolveBinding: (input: {
    readonly bindingId: string;
    readonly workspaceId: string;
  }) => Effect.Effect<ExchangeExecutionBinding | null>;
  readonly valuation: ValuationBasisReader;
  readonly readControls: (input: {
    readonly bindingId: string;
    readonly workspaceId: string;
  }) => Effect.Effect<CapabilityControlsDocument | null>;
};

const BINDING_UNKNOWN = {
  static: {
    code: 'EXECUTION_BINDING_UNKNOWN',
    message: 'no execution binding with this binding ID is available',
  },
  connections: {
    code: 'EXECUTION_BINDING_UNKNOWN',
    message:
      'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase',
  },
} as const;

const LIMIT_ORDERS_PAUSED = {
  code: 'ORDER_TYPE_PAUSED',
  message:
    'live limit orders are paused in the beta. Plan a market order with --worst-price instead',
} as const;

const QUOTE_UNAVAILABLE = {
  code: 'QUOTE_UNAVAILABLE',
  message: 'the venue quote for this pair could not be read; retry the read',
} as const;

const PLAN_REJECTED = {
  code: 'PLAN_REJECTED',
  message: 'plan storage rejected the exchange plan',
} as const;

const policyReadiness = (policyExpectation: PolicyExpectation): ExchangeReadinessEntry[] => [
  { control: { kind: 'standing_authorization' }, result: 'informative' },
  {
    control: {
      kind: policyExpectation.control === 'default_decision' ? 'default_decision' : 'policy_rule',
    },
    result: 'informative',
  },
];

const LIMITS_UNREADABLE_ENTRY: ExchangeReadinessEntry = {
  control: { kind: 'limit_records' },
  result: 'fail',
};

const hasRollingLimit = ({ limits }: CapabilityControlsDocument): boolean =>
  [limits.rollingNotional, limits.rollingOrderCount].some(({ kind }) => kind === 'value');

const blockedOutput = (blocked: ExchangePlanV2Blocked): ExchangePlanOutput => ({
  kind: 'blocked',
  blocker: { ...blocked.blocker },
  readiness: [...blocked.readiness],
});

type PlannedExchange = Pick<
  PlanDraft,
  'envelope' | 'digest' | 'effectFacts' | 'preview' | 'executionPosture' | 'validUntil'
>;

const planDraft = (
  planned: PlannedExchange,
  controls: CapabilityControlsDocument | null,
): PlanBuildResult => ({
  kind: 'plan',
  draft: { effectType: EXCHANGE_EFFECT_TYPE, ...planned },
  countsUnderConnection: controls !== null && hasRollingLimit(controls),
});

const plannedFields = (result: {
  readonly envelope: PlanDraft['envelope'] & {
    readonly executionPosture: PlanDraft['executionPosture'];
    readonly validUntil: string;
  };
  readonly digest: string;
  readonly effectFacts: PlanDraft['effectFacts'];
  readonly preview: PlanDraft['preview'];
}): PlannedExchange => ({
  envelope: result.envelope,
  digest: result.digest,
  effectFacts: result.effectFacts,
  preview: result.preview,
  executionPosture: result.envelope.executionPosture,
  validUntil: result.envelope.validUntil,
});

export const createExchangeOperations = (dependencies: ExchangeOperationsDependencies) => {
  const store = (context: unknown, build: PlanBuild) =>
    Effect.runPromise(dependencies.storePlan(context, build));

  const storePlanned = async (
    input: ExchangePlanInputV2,
    context: unknown,
    workspaceId: string,
    binding: ExchangeExecutionBinding,
  ): Promise<ExchangePlanOutput> => {
    const controls = await Effect.runPromise(
      dependencies.readControls({ bindingId: binding.bindingId, workspaceId }),
    );
    const preparation = await Effect.runPromise(
      planExchangeV2({
        input,
        workspaceId,
        binding,
        access: dependencies.readOnlyAccess(binding.bindingId),
        controls,
        valuation: dependencies.valuation,
      }),
    );
    if (preparation.kind === 'blocked') return blockedOutput(preparation);
    let buildBlocker: ExchangePlanV2Blocked | null = null;
    const stored = await store(context, (nowMilliseconds) => {
      const result = preparation.build(nowMilliseconds);
      if (result.kind === 'blocked') {
        buildBlocker = result;
        return { kind: 'blocked', blocker: result.blocker };
      }
      return planDraft(plannedFields(result), controls);
    });
    const readiness = [...preparation.readiness];
    switch (stored.kind) {
      case 'stored':
        return {
          kind: 'planned',
          planId: stored.plan.id,
          planDigest: stored.plan.digest,
          preview: ExchangePreviewV2Schema.parse(stored.plan.preview),
          validUntil: stored.plan.validUntil,
          policyExpectation: stored.policyExpectation,
          readiness: [
            ...readiness,
            ...policyReadiness(stored.policyExpectation),
            ...(stored.waitsForLimits ? [LIMITS_UNREADABLE_ENTRY] : []),
          ],
        };
      case 'rejected':
        return { kind: 'blocked', blocker: PLAN_REJECTED, readiness };
      case 'blocked':
        return buildBlocker === null ? { ...stored, readiness } : blockedOutput(buildBlocker);
      case 'clock_uncertain':
        return stored;
    }
  };

  const workspaceOf = (context: unknown, operation: string): string => {
    const principal = VerifiedPrincipalContextSchema.safeParse(context);
    if (!principal.success) {
      throw new TypeError(`${operation} requires a verified principal`);
    }
    return principal.data.workspaceId;
  };

  const readQuote = async (
    input: z.infer<typeof exchangeQuoteReadInputSchema>,
    workspaceId: string,
  ): Promise<ExchangeQuoteReadOutput> => {
    const accountIdBlocker = secretShapedAccountIdBlocker(input);
    if (accountIdBlocker !== null) return { kind: 'blocked', blocker: accountIdBlocker };
    const binding = await Effect.runPromise(
      dependencies.resolveBinding({ bindingId: input.bindingId, workspaceId }),
    );
    if (binding === null) {
      return { kind: 'blocked', blocker: BINDING_UNKNOWN[dependencies.bindingSource] };
    }
    const instrumentId = exchangeInstrumentId(input);
    const read = await Effect.runPromise(
      readInstrumentQuote(binding, dependencies.readOnlyAccess(binding.bindingId), {
        accountId: input.accountId,
        instrumentId,
      }),
    );
    if (read.kind !== 'quote') return { kind: 'blocked', blocker: QUOTE_UNAVAILABLE };
    const { bid, ask, observedAt } = read.quote;
    return { kind: 'quote', instrumentId, bid, ask, observedAt };
  };

  return [
    defineOperation({
      contract: exchangeQuoteReadContract,
      handler: (input, context): Promise<ExchangeQuoteReadOutput> =>
        readQuote(input, workspaceOf(context, 'exchange quote reads')),
    }),
    defineOperation({
      contract: exchangePlanContract,
      handler: async (input, context): Promise<ExchangePlanOutput> => {
        const workspaceId = workspaceOf(context, 'exchange planning');
        if (input.orderType === 'limit' && input.executionPosture === 'live_rail') {
          return { kind: 'blocked', blocker: LIMIT_ORDERS_PAUSED };
        }
        const accountIdBlocker = secretShapedAccountIdBlocker(input);
        if (accountIdBlocker !== null) return { kind: 'blocked', blocker: accountIdBlocker };
        const binding = await Effect.runPromise(
          dependencies.resolveBinding({ bindingId: input.bindingId, workspaceId }),
        );
        if (binding === null) {
          return { kind: 'blocked', blocker: BINDING_UNKNOWN[dependencies.bindingSource] };
        }
        return storePlanned(input, context, workspaceId, binding);
      },
    }),
  ];
};
