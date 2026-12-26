import { z } from 'zod';
import {
  DecimalSchema,
  EffectFactsSchema,
  ExecutionPostureSchema,
  decimalToScaled,
  type Decimal,
  type EffectFacts,
} from '../../contracts/index.js';

const policyDecisions = ['allow', 'approval_required', 'deny'] as const;
const limitDecisions = ['approval_required', 'deny'] as const;
const policyRuleName = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
const minimumWindowMilliseconds = 60_000;
const maximumWindowMilliseconds = 2_592_000_000;
const maximumPolicyRules = 64;
const policyDecisionSchema = z.enum(policyDecisions);
const limitDecisionSchema = z.enum(limitDecisions);
const windowMillisecondsSchema = z
  .number()
  .int()
  .min(minimumWindowMilliseconds)
  .max(maximumWindowMilliseconds);
const maximumCountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const strictlyIncreasingCodeUnits = (values: readonly string[]): boolean =>
  values.every((value, index) => index === 0 || values[index - 1]! < value);

type ListOrder = 'canonical' | 'wire';

const matchFilter = <T extends string>(item: z.ZodType<T>, order: ListOrder) =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('any') }).strict(),
    z
      .object({
        kind: z.literal('list'),
        values:
          order === 'canonical'
            ? z.array(item).min(1).refine(strictlyIncreasingCodeUnits)
            : z.array(item).min(1),
      })
      .strict(),
  ]);

const matchSchema = (order: ListOrder) =>
  z
    .object({
      effectTypes: matchFilter(EffectFactsSchema.shape.effectType, order),
      accounts: matchFilter(EffectFactsSchema.shape.accountId, order),
      instruments: matchFilter(EffectFactsSchema.shape.instrumentIds.element, order),
      sides: matchFilter(EffectFactsSchema.shape.side, order),
      executionPostures: matchFilter(ExecutionPostureSchema, order),
    })
    .strict();

export const PolicyMatchSchema = matchSchema('canonical');

const perActionLimitSchema = z
  .object({
    maximumWorstCaseNotional: DecimalSchema,
    onExceed: limitDecisionSchema,
  })
  .strict();

const ruleSchema = (match: typeof PolicyMatchSchema) =>
  z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('effect_rule'),
        name: policyRuleName,
        match,
        result: policyDecisionSchema,
        perActionLimit: perActionLimitSchema.optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('rolling_budget'),
        name: policyRuleName,
        match,
        windowMilliseconds: windowMillisecondsSchema,
        maximumNotional: DecimalSchema,
        onExceed: limitDecisionSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal('velocity'),
        name: policyRuleName,
        match,
        windowMilliseconds: windowMillisecondsSchema,
        maximumCount: maximumCountSchema,
        onExceed: limitDecisionSchema,
      })
      .strict(),
  ]);

export const PolicyRuleSchema = ruleSchema(PolicyMatchSchema);

const documentSchema = (rule: typeof PolicyRuleSchema) =>
  z
    .object({
      defaultDecision: policyDecisionSchema,
      rules: z.array(rule).max(maximumPolicyRules),
    })
    .strict();

export const PolicyRevisionDocumentWireSchema = documentSchema(ruleSchema(matchSchema('wire')));

export const PolicyRevisionDocumentSchema = documentSchema(PolicyRuleSchema).superRefine(
  (document, context) => {
    const seen = new Set<string>();
    for (const [index, rule] of document.rules.entries()) {
      if (seen.has(rule.name)) {
        context.addIssue({
          code: 'custom',
          path: ['rules', index, 'name'],
          message: 'duplicate policy rule name',
        });
        continue;
      }
      seen.add(rule.name);
    }
  },
);

export type PolicyMatch = z.infer<typeof PolicyMatchSchema>;
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;
export type PolicyRevisionDocument = z.infer<typeof PolicyRevisionDocumentSchema>;
export type PolicyDecision = PolicyRevisionDocument['defaultDecision'];

const builtInDocument = PolicyRevisionDocumentSchema.parse({
  defaultDecision: 'approval_required',
  rules: [],
});

export const BUILT_IN_POLICY_REVISION = Object.freeze({
  revision: 1 as const,
  document: Object.freeze({
    defaultDecision: builtInDocument.defaultDecision,
    rules: Object.freeze([...builtInDocument.rules]),
  }),
});

const policyBudgetWindowSchema = z
  .object({
    notional: DecimalSchema,
    count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export type PolicyBudgetWindow = z.infer<typeof policyBudgetWindowSchema>;
export type PolicyBudgetTotals = Readonly<Record<string, PolicyBudgetWindow>>;

export const UNREADABLE_BUDGETS = 'unreadable';

export interface PolicyControlReference {
  readonly kind: 'policy_rule' | 'default_decision' | 'raise_limit' | 'standing_authorization';
}

export interface PolicyContribution {
  readonly ruleName: string;
  readonly decision: PolicyDecision;
  readonly control: PolicyControlReference;
}

export interface PolicyDeterminingReason {
  readonly ruleName: string | null;
  readonly control: PolicyControlReference;
}

export interface PolicyEvaluation {
  readonly revision: number;
  readonly decision: PolicyDecision;
  readonly determiningReason: PolicyDeterminingReason;
  readonly contributions: readonly PolicyContribution[];
  readonly alternativeControls: readonly PolicyControlReference[];
}

const parseDocument = (value: unknown): PolicyRevisionDocument => {
  const parsed = PolicyRevisionDocumentSchema.safeParse(value);
  if (!parsed.success) throw new TypeError('policy revision document is invalid');
  return parsed.data;
};

const parseFacts = (value: unknown): EffectFacts => {
  const parsed = EffectFactsSchema.safeParse(value);
  if (!parsed.success) throw new TypeError('policy effect facts are invalid');
  return parsed.data;
};

const readBudget = (
  budgets: PolicyBudgetTotals | typeof UNREADABLE_BUDGETS,
  ruleName: string,
): PolicyBudgetWindow | null => {
  if (budgets === UNREADABLE_BUDGETS) return null;
  if (budgets === null || typeof budgets !== 'object') {
    throw new TypeError('policy budget totals must be an object');
  }
  const entry = Object.hasOwn(budgets, ruleName) ? budgets[ruleName] : undefined;
  const parsed = policyBudgetWindowSchema.safeParse(entry);
  if (!parsed.success) {
    throw new TypeError(
      `policy budget totals for ${ruleName} must include a canonical notional and a non-negative count`,
    );
  }
  return parsed.data;
};

const valueMatches = (
  filter: { readonly kind: 'any' } | { readonly kind: 'list'; readonly values: readonly string[] },
  value: string,
): boolean => filter.kind === 'any' || filter.values.includes(value);

const instrumentsMatch = (
  filter: PolicyMatch['instruments'],
  instrumentIds: readonly string[],
): boolean => {
  if (filter.kind === 'any') return true;
  const values = filter.values;
  return instrumentIds.every((instrumentId) => values.includes(instrumentId));
};

export const policyRuleMatches = (
  rule: { readonly match: PolicyMatch },
  facts: EffectFacts,
): boolean =>
  valueMatches(rule.match.effectTypes, facts.effectType) &&
  valueMatches(rule.match.accounts, facts.accountId) &&
  instrumentsMatch(rule.match.instruments, facts.instrumentIds) &&
  valueMatches(rule.match.sides, facts.side) &&
  valueMatches(rule.match.executionPostures, facts.executionPosture);

const notionalAbove = (left: Decimal, right: Decimal): boolean =>
  decimalToScaled(left) > decimalToScaled(right);

const summedNotionalAbove = (
  windowNotional: Decimal,
  actionNotional: Decimal,
  maximum: Decimal,
): boolean =>
  decimalToScaled(windowNotional) + decimalToScaled(actionNotional) > decimalToScaled(maximum);

const summedCountAbove = (windowCount: number, actionCount: number, maximum: number): boolean =>
  windowCount > maximum - actionCount;

const contributionForRule = (
  rule: PolicyRule,
  facts: EffectFacts,
  budgets: PolicyBudgetTotals | typeof UNREADABLE_BUDGETS,
): PolicyContribution | null => {
  if (!policyRuleMatches(rule, facts)) return null;
  switch (rule.kind) {
    case 'effect_rule':
      if (
        rule.perActionLimit !== undefined &&
        notionalAbove(facts.worstCaseNotional, rule.perActionLimit.maximumWorstCaseNotional)
      ) {
        return {
          ruleName: rule.name,
          decision: rule.perActionLimit.onExceed,
          control: { kind: 'raise_limit' },
        };
      }
      return {
        ruleName: rule.name,
        decision: rule.result,
        control: { kind: 'policy_rule' },
      };
    case 'rolling_budget': {
      const budget = readBudget(budgets, rule.name);
      if (
        budget === null ||
        !summedNotionalAbove(budget.notional, facts.worstCaseNotional, rule.maximumNotional)
      ) {
        return null;
      }
      return {
        ruleName: rule.name,
        decision: rule.onExceed,
        control: { kind: 'raise_limit' },
      };
    }
    case 'velocity': {
      const budget = readBudget(budgets, rule.name);
      if (budget === null || !summedCountAbove(budget.count, facts.count, rule.maximumCount)) {
        return null;
      }
      return {
        ruleName: rule.name,
        decision: rule.onExceed,
        control: { kind: 'raise_limit' },
      };
    }
    default: {
      const unexpected: never = rule;
      throw new TypeError(`unsupported policy rule kind ${String(unexpected)}`);
    }
  }
};

const decisionRank = (decision: PolicyDecision): number => {
  switch (decision) {
    case 'deny':
      return 0;
    case 'approval_required':
      return 1;
    case 'allow':
      return 2;
    default: {
      const unexpected: never = decision;
      throw new TypeError(`unsupported policy decision ${String(unexpected)}`);
    }
  }
};

const winningDecision = (
  contributions: readonly PolicyContribution[],
  defaultDecision: PolicyDecision,
): PolicyDecision => {
  if (contributions.length === 0) return defaultDecision;
  return contributions.reduce(
    (current, contribution) =>
      decisionRank(contribution.decision) < decisionRank(current) ? contribution.decision : current,
    contributions[0]!.decision,
  );
};

const determiningReason = (
  contributions: readonly PolicyContribution[],
  decision: PolicyDecision,
): PolicyDeterminingReason => {
  if (contributions.length === 0) {
    return { ruleName: null, control: { kind: 'default_decision' } };
  }
  for (const contribution of contributions) {
    if (contribution.decision === decision) {
      return { ruleName: contribution.ruleName, control: contribution.control };
    }
  }
  throw new TypeError('policy evaluation lost its determining contribution');
};

const alternativeControls = (decision: PolicyDecision): readonly PolicyControlReference[] =>
  decision === 'approval_required' ? [{ kind: 'standing_authorization' }] : [];

export const evaluatePolicy = (input: {
  readonly revision: number;
  readonly document: {
    readonly defaultDecision: PolicyDecision;
    readonly rules: readonly PolicyRule[];
  };
  readonly facts: EffectFacts;
  readonly budgets: PolicyBudgetTotals | typeof UNREADABLE_BUDGETS;
}): PolicyEvaluation => {
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new TypeError('policy revision must be a positive integer');
  }
  const document = parseDocument(input.document);
  const facts = parseFacts(input.facts);
  const contributions: PolicyContribution[] = [];
  for (const rule of document.rules) {
    const contribution = contributionForRule(rule, facts, input.budgets);
    if (contribution !== null) contributions.push(contribution);
  }
  const decision = winningDecision(contributions, document.defaultDecision);
  return {
    revision: input.revision,
    decision,
    determiningReason: determiningReason(contributions, decision),
    contributions,
    alternativeControls: alternativeControls(decision),
  };
};
