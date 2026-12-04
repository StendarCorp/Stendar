import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EXECUTION_POSTURES, type EffectFacts } from '@stendar/control/contracts';
import {
  evaluatePolicy,
  type PolicyBudgetTotals,
  type PolicyDecision,
  type PolicyEvaluation,
} from '@stendar/control/authority/policy';
import {
  isSufficient,
  matchStandingAuthorization,
  type StandingAuthorizationDocument,
  type StandingAuthorizationMatchField,
  type StandingAuthorizationSubject,
} from '@stendar/control/authority/standing-authorizations';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const EFFECT_TYPES = ['exchange', 'spend', 'transfer'] as const;
const ACCOUNTS = ['acc_1', 'acc_2', 'acc_3'] as const;
const INSTRUMENTS = ['inst_a', 'inst_b', 'inst_c', 'inst_d'] as const;
const SIDES = ['buy', 'sell'] as const;
const POSTURES = EXECUTION_POSTURES;
const BINDINGS = ['binding_1', 'binding_2'] as const;
const RULE_NAMES = ['cap', 'daily', 'deny-live', 'hourly', 'spend_ok', 'velocity', 'x'] as const;
const WORKSPACES = ['ws_1', 'ws_2'] as const;
const PRINCIPALS = ['agent_1', 'agent_2'] as const;
const NOW = Date.parse('2026-10-08T12:00:00.000Z');
const UNITS_PER_WHOLE = 10n ** 18n;
const decisionRank: Readonly<Record<PolicyDecision, number>> = {
  deny: 0,
  approval_required: 1,
  allow: 2,
};

const ANY_MATCH: JsonObject = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const exactUnits = (text: string): bigint => {
  const [whole = '', fraction = ''] = text.split('.');
  return BigInt(whole) * UNITS_PER_WHOLE + BigInt(fraction.padEnd(18, '0') || '0');
};

const canonicalFraction = fc.constantFrom('', '.01', '.25', '.5', '.000000000000000001', '.99');
const amountText = fc.oneof(
  {
    arbitrary: fc.tuple(fc.nat({ max: 20 }), canonicalFraction).map(([w, f]) => `${w}${f}`),
    weight: 9,
  },
  {
    arbitrary: fc.constantFrom(
      '0',
      '0.000000000000000001',
      '999999999999999999.999999999999999999',
    ),
    weight: 1,
  },
);
const windowCount = fc.oneof(fc.nat({ max: 12 }), fc.constant(Number.MAX_SAFE_INTEGER));
const maximumCount = fc.oneof(
  fc.integer({ min: 1, max: 12 }),
  fc.constant(Number.MAX_SAFE_INTEGER),
);

const sortedSubset = <T extends string>(pool: readonly T[]) =>
  fc.subarray([...pool], { minLength: 1 }).map((values) => [...values].sort());

const filter = (pool: readonly string[]) =>
  fc.oneof(
    fc.constant<JsonObject>({ kind: 'any' }),
    sortedSubset(pool).map((values): JsonObject => ({ kind: 'list', values })),
  );

const matchArbitrary = fc.record({
  effectTypes: filter(EFFECT_TYPES),
  accounts: filter(ACCOUNTS),
  instruments: filter(INSTRUMENTS),
  sides: filter(SIDES),
  executionPostures: filter(POSTURES),
});

const policyDecision = fc.constantFrom<PolicyDecision>('allow', 'approval_required', 'deny');
const limitDecision = fc.constantFrom<PolicyDecision>('approval_required', 'deny');
const windowMilliseconds = fc.oneof(
  fc.constantFrom(60_000, 2_592_000_000),
  fc.integer({ min: 60_000, max: 2_592_000_000 }),
);

const effectRule = fc.record(
  {
    kind: fc.constant('effect_rule'),
    match: matchArbitrary,
    result: policyDecision,
    perActionLimit: fc.record({
      maximumWorstCaseNotional: amountText,
      onExceed: limitDecision,
    }),
  },
  { requiredKeys: ['kind', 'match', 'result'] },
);
const rollingBudget = fc.record({
  kind: fc.constant('rolling_budget'),
  match: matchArbitrary,
  windowMilliseconds,
  maximumNotional: amountText,
  onExceed: limitDecision,
});
const velocity = fc.record({
  kind: fc.constant('velocity'),
  match: matchArbitrary,
  windowMilliseconds,
  maximumCount,
  onExceed: limitDecision,
});

type Constraint = Readonly<{
  kind: 'rolling_budget' | 'velocity' | 'per_action_limit' | 'deny_rule';
  rule: JsonObject;
  target: number;
}>;

const constraint = (onExceed: typeof limitDecision) =>
  fc.oneof(
    fc
      .record({
        kind: fc.constant('rolling_budget'),
        match: matchArbitrary,
        windowMilliseconds,
        maximumNotional: amountText,
        onExceed,
      })
      .map((rule): Constraint => ({ kind: 'rolling_budget', rule, target: 0 })),
    fc
      .record({
        kind: fc.constant('velocity'),
        match: matchArbitrary,
        windowMilliseconds,
        maximumCount,
        onExceed,
      })
      .map((rule): Constraint => ({ kind: 'velocity', rule, target: 0 })),
    fc.tuple(fc.record({ maximumWorstCaseNotional: amountText, onExceed }), fc.nat()).map(
      ([rule, target]): Constraint => ({
        kind: 'per_action_limit',
        rule,
        target,
      }),
    ),
    fc
      .record({
        kind: fc.constant('effect_rule'),
        match: matchArbitrary,
        result: fc.constant('deny'),
      })
      .map((rule): Constraint => ({ kind: 'deny_rule', rule, target: 0 })),
  );

const budgetTotal = fc.record({ notional: amountText, count: windowCount });

const policyArbitrary = fc
  .tuple(
    policyDecision,
    fc.uniqueArray(fc.constantFrom(...RULE_NAMES), { maxLength: 5 }),
    fc.array(fc.oneof(effectRule, rollingBudget, velocity), {
      minLength: 5,
      maxLength: 5,
    }),
    fc.array(budgetTotal, { minLength: 5, maxLength: 5 }),
  )
  .map(([defaultDecision, names, rules, totals]) => {
    const named = names.map((name, index): JsonObject => ({ ...rules[index]!, name }));
    const budgets: Record<string, JsonObject> = {};
    named.forEach((rule, index) => {
      if (rule['kind'] !== 'effect_rule') budgets[rule['name'] as string] = totals[index]!;
    });
    return {
      document: { defaultDecision, rules: named } as JsonObject,
      budgets,
    };
  });

const factsArbitrary = fc.record({
  effectType: fc.oneof(
    { arbitrary: fc.constantFrom(...EFFECT_TYPES), weight: 9 },
    { arbitrary: fc.constant('withdraw'), weight: 1 },
  ),
  workspaceId: fc.constantFrom(...WORKSPACES),
  accountId: fc.constantFrom(...ACCOUNTS),
  instrumentIds: sortedSubset(INSTRUMENTS),
  side: fc.constantFrom(...SIDES),
  executionPosture: fc.constantFrom(...POSTURES),
  bindingId: fc.constantFrom(...BINDINGS),
  bindingRevision: fc.integer({ min: 1, max: 3 }),
  capabilityDigest: fc.constant('a'.repeat(64)),
  recoveryStrength: fc.constantFrom('conclusive_lookup', 'none'),
  worstCaseNotional: amountText,
  count: fc.oneof(fc.integer({ min: 1, max: 4 }), fc.constant(Number.MAX_SAFE_INTEGER)),
});

const evaluate = (input: {
  readonly document: JsonObject;
  readonly facts: JsonObject;
  readonly budgets: Readonly<Record<string, JsonObject>>;
  readonly revision?: number;
}): PolicyEvaluation =>
  evaluatePolicy({
    revision: input.revision ?? 3,
    document: input.document as unknown as Parameters<typeof evaluatePolicy>[0]['document'],
    facts: input.facts as unknown as EffectFacts,
    budgets: input.budgets as unknown as PolicyBudgetTotals,
  });

type Evaluated = { readonly decision: PolicyDecision } | { readonly rejected: string };

const outcome = (run: () => PolicyEvaluation): Evaluated => {
  try {
    return { decision: run().decision };
  } catch (error) {
    return {
      rejected: error instanceof TypeError ? 'TypeError' : String(error),
    };
  }
};

const withConstraint = (
  policy: {
    readonly document: JsonObject;
    readonly budgets: Readonly<Record<string, JsonObject>>;
  },
  added: Constraint,
  budget: JsonObject,
): {
  readonly document: JsonObject;
  readonly budgets: Readonly<Record<string, JsonObject>>;
} => {
  const rules = [...(policy.document['rules'] as JsonObject[])];
  const unlimited = rules
    .map((rule, index) => ({ rule, index }))
    .filter(({ rule }) => rule['kind'] === 'effect_rule' && rule['perActionLimit'] === undefined);
  if (added.kind === 'per_action_limit' && unlimited.length > 0) {
    const { rule, index } = unlimited[added.target % unlimited.length]!;
    rules[index] = { ...rule, perActionLimit: added.rule };
    return { document: { ...policy.document, rules }, budgets: policy.budgets };
  }
  const rule =
    added.kind === 'per_action_limit'
      ? {
          kind: 'effect_rule',
          match: ANY_MATCH,
          result: 'deny',
          perActionLimit: added.rule,
        }
      : added.rule;
  const budgets =
    rule['kind'] === 'effect_rule' ? policy.budgets : { ...policy.budgets, added: budget };
  return {
    document: {
      ...policy.document,
      rules: [...rules, { ...rule, name: 'added' }],
    },
    budgets,
  };
};

const nextRandom = (state: { value: number }): number => {
  state.value = (state.value + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state.value ^ (state.value >>> 15), state.value | 1);
  mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
  return (mixed ^ (mixed >>> 14)) >>> 0;
};

const shuffled = <T>(items: readonly T[], state: { value: number }): T[] => {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = nextRandom(state) % (index + 1);
    [result[index], result[swap]] = [result[swap]!, result[index]!];
  }
  return result;
};

const shuffleKeys = (value: Json, state: { value: number }): Json => {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, state));
  if (value === null || typeof value !== 'object') return value;
  const entries = shuffled(Object.entries(value), state);
  return Object.fromEntries(entries.map(([key, item]) => [key, shuffleKeys(item, state)]));
};

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
};

type Corruption = readonly [string, (document: JsonObject, at: number) => Json];

const ruleAt = (document: JsonObject, at: number): { rules: JsonObject[]; index: number } => {
  const rules = (document['rules'] as JsonObject[]).map((rule) => ({
    ...rule,
  }));
  return { rules, index: at % Math.max(rules.length, 1) };
};

const replaceRule = (
  document: JsonObject,
  at: number,
  change: (rule: JsonObject) => JsonObject,
  fallback: JsonObject = {
    kind: 'velocity',
    name: 'fallback',
    match: ANY_MATCH,
    windowMilliseconds: 60_000,
    maximumCount: 1,
    onExceed: 'deny',
  },
): JsonObject => {
  const { rules, index } = ruleAt(document, at);
  if (rules.length === 0) return { ...document, rules: [change(fallback)] };
  rules[index] = change(rules[index]!);
  return { ...document, rules };
};

const changeMatch = (rule: JsonObject, field: string, value: Json): JsonObject => ({
  ...rule,
  match: { ...(rule['match'] as JsonObject), [field]: value },
});

const asKind =
  (kind: 'effect_rule' | 'rolling_budget' | 'velocity', fields: JsonObject) =>
  (rule: JsonObject): JsonObject => {
    const base: Readonly<Record<string, JsonObject>> = {
      effect_rule: { result: 'allow' },
      rolling_budget: {
        windowMilliseconds: 60_000,
        maximumNotional: '10',
        onExceed: 'deny',
      },
      velocity: {
        windowMilliseconds: 60_000,
        maximumCount: 1,
        onExceed: 'deny',
      },
    };
    return {
      kind,
      name: rule['name']!,
      match: rule['match']!,
      ...base[kind],
      ...fields,
    };
  };

const corruptions: readonly Corruption[] = [
  ['unknown default decision', (document) => ({ ...document, defaultDecision: 'allow_all' })],
  ['missing default decision', ({ defaultDecision: _omitted, ...rest }) => rest],
  ['missing rules', ({ rules: _omitted, ...rest }) => rest],
  ['unknown document key', (document) => ({ ...document, override: 'allow' })],
  ['rules not a list', (document) => ({ ...document, rules: { kind: 'effect_rule' } })],
  [
    'deferred or unknown rule kind',
    (document, at) =>
      replaceRule(document, at, (rule) => ({
        ...rule,
        kind: ['time_window', 'cooldown', 'exposure', 'allow_rule'][at % 4]!,
      })),
  ],
  [
    'unknown rule key',
    (document, at) => replaceRule(document, at, (rule) => ({ ...rule, bypass: true })),
  ],
  [
    'missing match',
    (document, at) => replaceRule(document, at, ({ match: _omitted, ...rule }) => rule),
  ],
  [
    'missing match field',
    (document, at) =>
      replaceRule(document, at, (rule) => {
        const { sides: _omitted, ...match } = rule['match'] as JsonObject;
        return { ...rule, match };
      }),
  ],
  [
    'unknown match field',
    (document, at) =>
      replaceRule(document, at, (rule) => changeMatch(rule, 'workspaces', { kind: 'any' })),
  ],
  [
    'any filter with values',
    (document, at) =>
      replaceRule(document, at, (rule) =>
        changeMatch(rule, 'accounts', { kind: 'any', values: ['acc_1'] }),
      ),
  ],
  [
    'unknown filter kind',
    (document, at) =>
      replaceRule(document, at, (rule) => changeMatch(rule, 'effectTypes', { kind: 'all' })),
  ],
  [
    'empty match list',
    (document, at) =>
      replaceRule(document, at, (rule) =>
        changeMatch(rule, 'instruments', { kind: 'list', values: [] }),
      ),
  ],
  [
    'unsorted match list',
    (document, at) =>
      replaceRule(document, at, (rule) =>
        changeMatch(rule, 'accounts', {
          kind: 'list',
          values: ['acc_2', 'acc_1'],
        }),
      ),
  ],
  [
    'duplicate match list value',
    (document, at) =>
      replaceRule(document, at, (rule) =>
        changeMatch(rule, 'sides', { kind: 'list', values: ['buy', 'buy'] }),
      ),
  ],
  [
    'unknown execution posture',
    (document, at) =>
      replaceRule(document, at, (rule) =>
        changeMatch(rule, 'executionPostures', {
          kind: 'list',
          values: ['dry_run'],
        }),
      ),
  ],
  [
    'unknown effect rule result',
    (document, at) => replaceRule(document, at, asKind('effect_rule', { result: 'permit' })),
  ],
  [
    'limit that allows on exceed',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind(at % 2 === 0 ? 'rolling_budget' : 'velocity', {
          onExceed: 'allow',
        }),
      ),
  ],
  [
    'per-action limit that allows on exceed',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind('effect_rule', {
          result: 'deny',
          perActionLimit: { maximumWorstCaseNotional: '1', onExceed: 'allow' },
        }),
      ),
  ],
  [
    'per-action limit without a maximum',
    (document, at) =>
      replaceRule(document, at, asKind('effect_rule', { perActionLimit: { onExceed: 'deny' } })),
  ],
  [
    'per-action limit with an unknown key',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind('effect_rule', {
          perActionLimit: {
            maximumWorstCaseNotional: '1',
            onExceed: 'deny',
            currency: 'EUR',
          },
        }),
      ),
  ],
  [
    'noncanonical amount',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind('rolling_budget', {
          maximumNotional: ['1.50', '-1', '1e3', ' 1', '01', ''][at % 6]!,
        }),
      ),
  ],
  [
    'amount that is a number',
    (document, at) => replaceRule(document, at, asKind('rolling_budget', { maximumNotional: 10 })),
  ],
  [
    'window outside its bounds',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind(at % 2 === 0 ? 'rolling_budget' : 'velocity', {
          windowMilliseconds: [59_999, 2_592_000_001, 0, -60_000, 60_000.5][at % 5]!,
        }),
      ),
  ],
  [
    'velocity count that is not a positive integer',
    (document, at) =>
      replaceRule(
        document,
        at,
        asKind('velocity', {
          maximumCount: [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1][at % 4]!,
        }),
      ),
  ],
  [
    'rule name outside the grammar',
    (document, at) =>
      replaceRule(document, at, (rule) => ({
        ...rule,
        name: ['', 'Cap', '1cap', 'cap rule', 'x'.repeat(65)][at % 5]!,
      })),
  ],
  [
    'duplicate rule name',
    (document, at) => {
      const withRule = replaceRule(document, at, (rule) => rule);
      const { rules, index } = ruleAt(withRule, at);
      return { ...withRule, rules: [...rules, { ...rules[index]! }] };
    },
  ],
  [
    'more than 64 rules',
    (document) => ({
      ...document,
      rules: Array.from({ length: 65 }, (_, index) => ({
        kind: 'effect_rule',
        name: `rule-${index}`,
        match: ANY_MATCH,
        result: 'allow',
      })),
    }),
  ],
  ['document is not an object', (_document, at) => [null, 'allow', 1, [], true][at % 5]!],
];

const listAccepts = (filterValue: Json, accept: (value: Json) => boolean): boolean => {
  const object = filterValue as JsonObject;
  return object['kind'] === 'any' || (object['values'] as Json[]).some(accept);
};

const filterAccepts = (filterValue: Json, value: Json): boolean =>
  listAccepts(filterValue, (candidate) => candidate === value);

const expectedContribution = (
  rule: JsonObject,
  facts: { readonly [key: string]: Json },
  budgets: Readonly<Record<string, JsonObject>>,
): PolicyDecision | null => {
  const match = rule['match'] as JsonObject;
  const applies =
    filterAccepts(match['effectTypes']!, facts['effectType']!) &&
    filterAccepts(match['accounts']!, facts['accountId']!) &&
    (facts['instrumentIds'] as string[]).every((instrument) =>
      filterAccepts(match['instruments']!, instrument),
    ) &&
    filterAccepts(match['sides']!, facts['side']!) &&
    filterAccepts(match['executionPostures']!, facts['executionPosture']!);
  if (!applies) return null;
  const worstCase = exactUnits(facts['worstCaseNotional'] as string);
  const totals = budgets[rule['name'] as string];
  if (rule['kind'] === 'effect_rule') {
    const limit = rule['perActionLimit'] as JsonObject | undefined;
    return limit !== undefined &&
      worstCase > exactUnits(limit['maximumWorstCaseNotional'] as string)
      ? (limit['onExceed'] as PolicyDecision)
      : (rule['result'] as PolicyDecision);
  }
  const exceeded =
    rule['kind'] === 'rolling_budget'
      ? exactUnits(totals!['notional'] as string) + worstCase >
        exactUnits(rule['maximumNotional'] as string)
      : BigInt(totals!['count'] as number) + BigInt(facts['count'] as number) >
        BigInt(rule['maximumCount'] as number);
  return exceeded ? (rule['onExceed'] as PolicyDecision) : null;
};

describe('policy evaluator properties', () => {
  it('rejects every malformed or unknown constraint instead of returning a decision', () => {
    assertProperty(
      fc.property(
        policyArbitrary,
        factsArbitrary,
        fc.constantFrom(...corruptions),
        fc.nat(),
        (policy, facts, [corruption, corrupt], at) => {
          const document = corrupt(policy.document, at) as JsonObject;
          expect(
            outcome(() => evaluate({ document, facts, budgets: policy.budgets })),
            corruption,
          ).toEqual({ rejected: 'TypeError' });
        },
      ),
    );
  });

  it('rejects malformed action facts instead of returning a decision', () => {
    const factCorruptions: readonly (readonly [string, (facts: JsonObject) => Json])[] = [
      ['missing worst case', ({ worstCaseNotional: _omitted, ...rest }) => rest],
      ['noncanonical worst case', (facts) => ({ ...facts, worstCaseNotional: '5.0' })],
      ['negative worst case', (facts) => ({ ...facts, worstCaseNotional: '-5' })],
      ['zero count', (facts) => ({ ...facts, count: 0 })],
      ['fractional count', (facts) => ({ ...facts, count: 1.5 })],
      ['unsorted instruments', (facts) => ({ ...facts, instrumentIds: ['inst_b', 'inst_a'] })],
      ['no instruments', (facts) => ({ ...facts, instrumentIds: [] })],
      ['unknown side', (facts) => ({ ...facts, side: 'short' })],
      ['unknown posture', (facts) => ({ ...facts, executionPosture: 'dry_run' })],
      ['uppercase effect type', (facts) => ({ ...facts, effectType: 'Transfer' })],
      ['unknown key', (facts) => ({ ...facts, approved: true })],
      ['empty account', (facts) => ({ ...facts, accountId: '' })],
    ];
    assertProperty(
      fc.property(
        policyArbitrary,
        factsArbitrary,
        fc.constantFrom(...factCorruptions),
        (policy, facts, [corruption, corrupt]) => {
          expect(
            outcome(() =>
              evaluate({
                document: policy.document,
                facts: corrupt(facts) as JsonObject,
                budgets: policy.budgets,
              }),
            ),
            corruption,
          ).toEqual({ rejected: 'TypeError' });
        },
      ),
    );
  });

  it('rejects a matched limit whose window totals are missing or malformed', () => {
    const totalCorruptions: readonly (Json | undefined)[] = [
      undefined,
      null,
      { notional: '1' },
      { count: 0 },
      { notional: '1.0', count: 0 },
      { notional: '1', count: -1 },
      { notional: '1', count: 0.5 },
      { notional: '1', count: 0, extra: true },
    ];
    assertProperty(
      fc.property(
        policyArbitrary,
        factsArbitrary,
        fc.constantFrom(...totalCorruptions),
        (policy, facts, corrupted) => {
          const rules = [
            ...(policy.document['rules'] as JsonObject[]),
            {
              kind: 'rolling_budget',
              name: 'every-action',
              match: ANY_MATCH,
              windowMilliseconds: 60_000,
              maximumNotional: '999999999999999999.999999999999999999',
              onExceed: 'deny',
            },
          ];
          const budgets: Record<string, JsonObject> = { ...policy.budgets };
          if (corrupted !== undefined) budgets['every-action'] = corrupted as JsonObject;
          expect(
            outcome(() =>
              evaluate({
                document: { ...policy.document, rules },
                facts,
                budgets,
              }),
            ),
            JSON.stringify(corrupted),
          ).toEqual({ rejected: 'TypeError' });
        },
      ),
    );
  });

  it('never turns a deny or an approval into an allow when a constraint is added', () => {
    assertProperty(
      fc.property(
        policyArbitrary,
        factsArbitrary,
        constraint(limitDecision),
        budgetTotal,
        (policy, facts, added, budget) => {
          const before = evaluate({ ...policy, facts }).decision;
          fc.pre(before !== 'allow');
          const after = evaluate({
            ...withConstraint(policy, added, budget),
            facts,
          }).decision;
          expect(after).not.toBe('allow');
        },
      ),
    );
  });

  it('never loosens the decision when a constraint that denies is added', () => {
    assertProperty(
      fc.property(
        policyArbitrary,
        factsArbitrary,
        constraint(fc.constant<PolicyDecision>('deny')),
        budgetTotal,
        (policy, facts, added, budget) => {
          const before = evaluate({ ...policy, facts }).decision;
          const after = evaluate({
            ...withConstraint(policy, added, budget),
            facts,
          }).decision;
          expect(decisionRank[after]).toBeLessThanOrEqual(decisionRank[before]);
        },
      ),
    );
  });

  it('decides the strictest result of the rules the action falls under, or the default', () => {
    assertProperty(
      fc.property(policyArbitrary, factsArbitrary, (policy, facts) => {
        const expected = (policy.document['rules'] as JsonObject[]).flatMap((rule) => {
          const decision = expectedContribution(rule, facts, policy.budgets);
          return decision === null ? [] : [{ ruleName: rule['name'], decision }];
        });
        const strictest = expected.reduce<PolicyDecision>(
          (current, { decision }) =>
            decisionRank[decision] < decisionRank[current] ? decision : current,
          expected.length === 0 ? (policy.document['defaultDecision'] as PolicyDecision) : 'allow',
        );
        const evaluation = evaluate({ ...policy, facts });
        expect(
          evaluation.contributions.map(({ ruleName, decision }) => ({ ruleName, decision })),
        ).toEqual(expected);
        expect(evaluation.decision).toBe(strictest);
        expect(evaluation.determiningReason.ruleName).toBe(
          expected.find(({ decision }) => decision === strictest)?.ruleName ?? null,
        );
      }),
    );
  });

  it('returns the same evaluation every time for the same inputs, without changing them', () => {
    assertProperty(
      fc.property(policyArbitrary, factsArbitrary, (policy, facts) => {
        const first = outcome(() => evaluate({ ...policy, facts }));
        const frozen = deepFreeze(structuredClone({ ...policy, facts }));
        const snapshot = structuredClone(frozen);
        const full = evaluate(frozen);
        expect(frozen).toEqual(snapshot);
        expect(evaluate(frozen)).toEqual(full);
        expect(outcome(() => evaluate(frozen))).toEqual(first);
      }),
    );
  });

  it('decides the same whatever order the keys of the policy, facts, and totals are in', () => {
    assertProperty(
      fc.property(policyArbitrary, factsArbitrary, fc.integer(), (policy, facts, seed) => {
        const state = { value: seed };
        const reordered = {
          document: shuffleKeys(policy.document, state) as JsonObject,
          budgets: shuffleKeys(policy.budgets, state) as Record<string, JsonObject>,
          facts: shuffleKeys(facts, state) as JsonObject,
        };
        expect(evaluate(reordered)).toEqual(evaluate({ ...policy, facts }));
      }),
    );
  });

  it('decides the same whatever order the rules are in', () => {
    assertProperty(
      fc.property(policyArbitrary, factsArbitrary, fc.integer(), (policy, facts, seed) => {
        const rules = shuffled(policy.document['rules'] as JsonObject[], { value: seed });
        const reordered = evaluate({
          ...policy,
          document: { ...policy.document, rules },
          facts,
        });
        const original = evaluate({ ...policy, facts });
        expect(reordered.decision).toBe(original.decision);
        expect([...reordered.contributions].sort(byRuleName)).toEqual(
          [...original.contributions].sort(byRuleName),
        );
      }),
    );
  });
});

const byRuleName = (left: { ruleName: string }, right: { ruleName: string }): number =>
  left.ruleName < right.ruleName ? -1 : left.ruleName > right.ruleName ? 1 : 0;

const bindingPairs = BINDINGS.flatMap((bindingId) =>
  [1, 2, 3].map((revision) => ({ bindingId, revision })),
);

const bounded = <T extends JsonObject>(value: fc.Arbitrary<T>) =>
  fc.oneof(
    fc.constant<JsonObject>({ kind: 'unbounded' }),
    value.map((v) => ({ kind: 'bounded', ...v })),
  );

const grantArbitrary = fc.record({
  subject: fc.record({
    principalKind: fc.constantFrom('agent', 'automation'),
    principalId: fc.constantFrom(...PRINCIPALS),
  }),
  workspaceId: fc.constantFrom(...WORKSPACES),
  effectType: fc.constantFrom(...EFFECT_TYPES),
  accounts: filter(ACCOUNTS),
  instruments: filter(INSTRUMENTS),
  sides: filter(SIDES),
  executionPostures: filter(POSTURES),
  executionBindings: fc.oneof(
    fc.constant<JsonObject>({ kind: 'any' }),
    fc
      .subarray(bindingPairs, { minLength: 1 })
      .map((values): JsonObject => ({ kind: 'list', values })),
  ),
  perActionNotional: bounded(fc.record({ amount: amountText })),
  rollingNotional: bounded(
    fc.record({
      amount: amountText,
      windowMilliseconds: fc.integer({ min: 1, max: 86_400_000 }),
    }),
  ),
  rollingCount: bounded(
    fc.record({
      count: fc.oneof(fc.integer({ min: 1, max: 12 }), fc.constant(Number.MAX_SAFE_INTEGER)),
      windowMilliseconds: fc.integer({ min: 1, max: 86_400_000 }),
    }),
  ),
  expiry: fc.oneof(
    fc.constant<JsonObject>({ kind: 'no_expiry' }),
    fc.integer({ min: -3_600_000, max: 3_600_000 }).map(
      (offset): JsonObject => ({
        kind: 'at',
        expiresAt: new Date(NOW + offset).toISOString(),
      }),
    ),
    fc.constant<JsonObject>({
      kind: 'at',
      expiresAt: new Date(NOW).toISOString(),
    }),
  ),
  composition: fc.constant({ kind: 'standalone_only' }),
  uncertainty: fc.oneof(
    fc.constant<JsonObject>({ kind: 'none' }),
    fc.constant<JsonObject>({ kind: 'unbounded' }),
    fc
      .record({
        notional: amountText,
        graceMilliseconds: fc.nat({ max: 60_000 }),
      })
      .map((v) => ({ kind: 'bounded', ...v })),
  ),
});

const proposerArbitrary = fc.record({
  principalKind: fc.constantFrom('agent', 'automation'),
  principalId: fc.constantFrom(...PRINCIPALS),
});

const outsideFields = (
  grant: JsonObject,
  facts: JsonObject,
  proposer: JsonObject,
  now: number,
): readonly StandingAuthorizationMatchField[] => {
  const subject = grant['subject'] as JsonObject;
  const perAction = grant['perActionNotional'] as JsonObject;
  const expiry = grant['expiry'] as JsonObject;
  const outside: StandingAuthorizationMatchField[] = [];
  if (
    subject['principalKind'] !== proposer['principalKind'] ||
    subject['principalId'] !== proposer['principalId']
  ) {
    outside.push('subject');
  }
  if (grant['workspaceId'] !== facts['workspaceId']) outside.push('workspaceId');
  if (grant['effectType'] !== facts['effectType']) outside.push('effectType');
  if (!listAccepts(grant['accounts']!, (value) => value === facts['accountId'])) {
    outside.push('accounts');
  }
  if (
    !(facts['instrumentIds'] as string[]).every((instrument) =>
      listAccepts(grant['instruments']!, (value) => value === instrument),
    )
  ) {
    outside.push('instruments');
  }
  if (!listAccepts(grant['sides']!, (value) => value === facts['side'])) outside.push('sides');
  if (!listAccepts(grant['executionPostures']!, (value) => value === facts['executionPosture'])) {
    outside.push('executionPostures');
  }
  if (
    !listAccepts(
      grant['executionBindings']!,
      (value) =>
        (value as JsonObject)['bindingId'] === facts['bindingId'] &&
        (value as JsonObject)['revision'] === facts['bindingRevision'],
    )
  ) {
    outside.push('executionBindings');
  }
  if (
    perAction['kind'] === 'bounded' &&
    exactUnits(facts['worstCaseNotional'] as string) > exactUnits(perAction['amount'] as string)
  ) {
    outside.push('perActionNotional');
  }
  if (expiry['kind'] === 'at' && now >= Date.parse(expiry['expiresAt'] as string)) {
    outside.push('expiry');
  }
  return outside;
};

const matchGrant = (grant: JsonObject, facts: JsonObject, proposer: JsonObject, now: number) =>
  matchStandingAuthorization({
    document: grant as unknown as StandingAuthorizationDocument,
    facts: facts as unknown as EffectFacts,
    proposer: proposer as unknown as StandingAuthorizationSubject,
    now,
  });

const MATCH_FIELDS: readonly StandingAuthorizationMatchField[] = [
  'subject',
  'workspaceId',
  'effectType',
  'accounts',
  'instruments',
  'sides',
  'executionPostures',
  'executionBindings',
  'perActionNotional',
  'expiry',
];

const listed = (filterValue: Json, pick: number): Json | null => {
  const object = filterValue as JsonObject;
  if (object['kind'] === 'any') return null;
  const values = object['values'] as Json[];
  return values[pick % values.length]!;
};

const anchoredFacts = fc
  .tuple(
    grantArbitrary,
    factsArbitrary,
    proposerArbitrary,
    fc.oneof(
      fc.constant(0),
      fc.constantFrom(-1, 1),
      fc.integer({ min: -3_600_000, max: 3_600_000 }),
    ),
    fc.oneof(
      { arbitrary: fc.constant<StandingAuthorizationMatchField | 'none'>('none'), weight: 2 },
      { arbitrary: fc.constantFrom(...MATCH_FIELDS), weight: 8 },
    ),
    fc.nat(),
  )
  .map(([generated, generatedFacts, generatedProposer, offset, free, pick]) => {
    const grant = generated as JsonObject;
    const facts = { ...generatedFacts } as JsonObject;
    let proposer = generatedProposer as JsonObject;
    let now = NOW + offset;
    const anchor = (field: StandingAuthorizationMatchField, apply: () => void): void => {
      if (field !== free) apply();
    };
    anchor('subject', () => {
      proposer = { ...(grant['subject'] as JsonObject) };
    });
    anchor('workspaceId', () => {
      facts['workspaceId'] = grant['workspaceId']!;
    });
    anchor('effectType', () => {
      facts['effectType'] = grant['effectType']!;
    });
    anchor('accounts', () => {
      facts['accountId'] = listed(grant['accounts']!, pick) ?? facts['accountId']!;
    });
    anchor('instruments', () => {
      const instrument = listed(grant['instruments']!, pick);
      if (instrument !== null) facts['instrumentIds'] = [instrument];
    });
    anchor('sides', () => {
      facts['side'] = listed(grant['sides']!, pick) ?? facts['side']!;
    });
    anchor('executionPostures', () => {
      facts['executionPosture'] =
        listed(grant['executionPostures']!, pick) ?? facts['executionPosture']!;
    });
    anchor('executionBindings', () => {
      const binding = listed(grant['executionBindings']!, pick) as JsonObject | null;
      if (binding !== null) {
        facts['bindingId'] = binding['bindingId']!;
        facts['bindingRevision'] = binding['revision']!;
      }
    });
    anchor('perActionNotional', () => {
      const perAction = grant['perActionNotional'] as JsonObject;
      if (
        perAction['kind'] === 'bounded' &&
        exactUnits(facts['worstCaseNotional'] as string) > exactUnits(perAction['amount'] as string)
      ) {
        facts['worstCaseNotional'] = perAction['amount']!;
      }
    });
    anchor('expiry', () => {
      const expiry = grant['expiry'] as JsonObject;
      if (expiry['kind'] === 'at') {
        now = Math.min(now, Date.parse(expiry['expiresAt'] as string) - 1);
      }
    });
    return { grant, facts, proposer, now };
  });

const capacityFor = (
  grant: JsonObject,
  facts: { readonly worstCaseNotional: string; readonly count: number },
  totals: { readonly notional: string; readonly count: number },
) => {
  const rollingNotional = grant['rollingNotional'] as JsonObject;
  const rollingCount = grant['rollingCount'] as JsonObject;
  const notionalBound =
    rollingNotional['kind'] === 'bounded' ? exactUnits(rollingNotional['amount'] as string) : null;
  return {
    sufficient: isSufficient({
      document: grant as unknown as StandingAuthorizationDocument,
      totals: totals as unknown as Parameters<typeof isSufficient>[0]['totals'],
      facts: facts as unknown as EffectFacts,
    }),
    windowOverNotional: notionalBound !== null && exactUnits(totals.notional) > notionalBound,
    notionalFits:
      notionalBound === null ||
      exactUnits(totals.notional) + exactUnits(facts.worstCaseNotional) <= notionalBound,
    countFits:
      rollingCount['kind'] === 'unbounded' ||
      totals.count + facts.count <= (rollingCount['count'] as number),
  };
};

describe('standing authorization properties', () => {
  it('matches an action exactly when it is inside the subject, scope, per-action limit, and expiry', () => {
    assertProperty(
      fc.property(anchoredFacts, ({ grant, facts, proposer, now }) => {
        const outside = outsideFields(grant, facts, proposer, now);
        const result = matchGrant(grant, facts, proposer, now);
        if (outside.length === 0) {
          expect(result).toEqual({ kind: 'match' });
        } else {
          expect(result.kind).toBe('no_match');
          expect(outside).toContain(result.kind === 'no_match' ? result.field : null);
        }
      }),
    );
  });

  it('finds capacity exactly when the action fits inside a window still within its bounds', () => {
    assertProperty(
      fc.property(grantArbitrary, factsArbitrary, budgetTotal, (grant, facts, totals) => {
        const capacity = capacityFor(grant, facts, totals);
        fc.pre(!capacity.windowOverNotional);
        expect(capacity.sufficient).toBe(capacity.notionalFits && capacity.countFits);
      }),
    );
  });

  it('finds no capacity for any action, even a zero-notional one, in a window already over its bound', () => {
    assertProperty(
      fc.property(grantArbitrary, factsArbitrary, budgetTotal, (grant, facts, totals) => {
        const capacity = capacityFor(grant, facts, totals);
        fc.pre(capacity.windowOverNotional);
        expect(capacity.sufficient).toBe(false);
      }),
    );
  });

  it('rejects every malformed or unknown authorization bound instead of matching', () => {
    const grantCorruptions: readonly (readonly [string, (grant: JsonObject) => Json])[] = [
      ['unknown composition', (grant) => ({ ...grant, composition: { kind: 'stack' } })],
      [
        'unknown per-action kind',
        (grant) => ({
          ...grant,
          perActionNotional: { kind: 'percent', amount: '5' },
        }),
      ],
      [
        'bounded per-action without amount',
        (grant) => ({ ...grant, perActionNotional: { kind: 'bounded' } }),
      ],
      [
        'noncanonical per-action amount',
        (grant) => ({
          ...grant,
          perActionNotional: { kind: 'bounded', amount: '5.0' },
        }),
      ],
      [
        'unbounded per-action with amount',
        (grant) => ({
          ...grant,
          perActionNotional: { kind: 'unbounded', amount: '5' },
        }),
      ],
      ['unknown expiry kind', (grant) => ({ ...grant, expiry: { kind: 'after_use' } })],
      [
        'expiry without offset',
        (grant) => ({
          ...grant,
          expiry: { kind: 'at', expiresAt: '2026-10-08T14:00:00' },
        }),
      ],
      ['unknown uncertainty kind', (grant) => ({ ...grant, uncertainty: { kind: 'ignore' } })],
      ['unknown key', (grant) => ({ ...grant, scope: 'all' })],
      ['missing sides', ({ sides: _omitted, ...grant }) => grant],
      [
        'any filter with values',
        (grant) => ({ ...grant, accounts: { kind: 'any', values: ['acc_1'] } }),
      ],
      [
        'unsorted account list',
        (grant) => ({
          ...grant,
          accounts: { kind: 'list', values: ['acc_2', 'acc_1'] },
        }),
      ],
      [
        'empty instrument list',
        (grant) => ({ ...grant, instruments: { kind: 'list', values: [] } }),
      ],
      [
        'unsorted binding list',
        (grant) => ({
          ...grant,
          executionBindings: {
            kind: 'list',
            values: [
              { bindingId: 'binding_1', revision: 2 },
              { bindingId: 'binding_1', revision: 1 },
            ],
          },
        }),
      ],
      [
        'unknown principal kind',
        (grant) => ({
          ...grant,
          subject: { principalKind: 'human', principalId: 'agent_1' },
        }),
      ],
      [
        'zero rolling count',
        (grant) => ({
          ...grant,
          rollingCount: { kind: 'bounded', count: 0, windowMilliseconds: 1 },
        }),
      ],
    ];
    assertProperty(
      fc.property(
        anchoredFacts,
        fc.constantFrom(...grantCorruptions),
        ({ grant, facts, proposer, now }, [corruption, corrupt]) => {
          let result: string;
          try {
            result = matchGrant(corrupt(grant) as JsonObject, facts, proposer, now).kind;
          } catch (error) {
            result = error instanceof TypeError ? 'TypeError' : String(error);
          }
          expect(result, corruption).toBe('TypeError');
        },
      ),
    );
  });
});

describe('policy evaluator generators', () => {
  it('reach every decision and both a match and a miss for standing authorizations', () => {
    const decisions = new Set<string>();
    const matches = new Set<string>();
    assertProperty(
      fc.property(policyArbitrary, factsArbitrary, anchoredFacts, (policy, facts, anchored) => {
        decisions.add(evaluate({ ...policy, facts }).decision);
        matches.add(
          matchGrant(anchored.grant, anchored.facts, anchored.proposer, anchored.now).kind,
        );
      }),
    );
    expect([...decisions].sort()).toEqual(['allow', 'approval_required', 'deny']);
    expect([...matches].sort()).toEqual(['match', 'no_match']);
  });
});
