import { assert, describe, expect, it } from 'vitest';
import { EffectFactsSchema, parseDecimal, type EffectFacts } from '@stendar/control/contracts';
import {
  BUILT_IN_POLICY_REVISION,
  PolicyRevisionDocumentSchema,
  PolicyRevisionDocumentWireSchema,
  evaluatePolicy,
  type PolicyBudgetTotals,
  type PolicyEvaluation,
  type PolicyMatch,
} from '@stendar/control/authority/policy';

const capabilityDigest = 'a'.repeat(64);

const anyFilter = { kind: 'any' as const };

const match = (overrides: Partial<PolicyMatch> = {}): PolicyMatch => ({
  effectTypes: anyFilter,
  accounts: anyFilter,
  instruments: anyFilter,
  sides: anyFilter,
  executionPostures: anyFilter,
  ...overrides,
});

const exchangeFacts = (
  overrides: Partial<{
    effectType: string;
    accountId: string;
    instrumentIds: string[];
    side: 'buy' | 'sell';
    executionPosture: 'live_rail' | 'paper_mode' | 'local_simulation' | 'verification_fixture';
    worstCaseNotional: string;
    count: number;
  }> = {},
): EffectFacts =>
  EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'ws_1',
    accountId: 'acc_1',
    instrumentIds: ['inst_a'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'binding_1',
    bindingRevision: 1,
    capabilityDigest,
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '5',
    count: 1,
    ...overrides,
  });

const accountsRule = (values: readonly string[]) => ({
  defaultDecision: 'allow',
  rules: [
    {
      kind: 'effect_rule',
      name: 'accounts',
      match: match({ accounts: { kind: 'list', values: [...values] } }),
      result: 'allow',
    },
  ],
});

const budgetTotals = (
  entries: Readonly<Record<string, { readonly notional: string; readonly count: number }>>,
): PolicyBudgetTotals =>
  Object.fromEntries(
    Object.entries(entries).map(([name, value]) => [
      name,
      { notional: parseDecimal(value.notional), count: value.count },
    ]),
  );

const evaluate = (
  document: Parameters<typeof evaluatePolicy>[0]['document'],
  options: {
    readonly revision?: number;
    readonly facts?: EffectFacts;
    readonly budgets?: PolicyBudgetTotals;
  } = {},
): PolicyEvaluation =>
  evaluatePolicy({
    revision: options.revision ?? 4,
    document,
    facts: options.facts ?? exchangeFacts(),
    budgets: options.budgets ?? {},
  });

describe('policy evaluation', () => {
  it('requires approval from the built-in revision with the default decision control for any facts', () => {
    expect(BUILT_IN_POLICY_REVISION).toEqual({
      revision: 1,
      document: { defaultDecision: 'approval_required', rules: [] },
    });
    const expected = {
      revision: 1,
      decision: 'approval_required',
      determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      contributions: [],
      alternativeControls: [{ kind: 'standing_authorization' }],
    };
    expect(
      evaluate(BUILT_IN_POLICY_REVISION.document, {
        revision: BUILT_IN_POLICY_REVISION.revision,
        facts: exchangeFacts(),
      }),
    ).toEqual(expected);
    expect(
      evaluate(BUILT_IN_POLICY_REVISION.document, {
        revision: BUILT_IN_POLICY_REVISION.revision,
        facts: exchangeFacts({
          effectType: 'transfer',
          accountId: 'acc_9',
          instrumentIds: ['inst_a', 'inst_b'],
          side: 'sell',
          executionPosture: 'live_rail',
          worstCaseNotional: '0',
          count: 3,
        }),
      }),
    ).toEqual(expected);
  });

  it('names a matching effect rule when that rule allows account acc_1', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        {
          kind: 'effect_rule',
          name: 'allow_account',
          match: match({ accounts: { kind: 'list', values: ['acc_1'] } }),
          result: 'allow',
        },
      ],
    });
    expect(evaluate(document, { revision: 4 })).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: 'allow_account', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'allow_account', decision: 'allow', control: { kind: 'policy_rule' } },
      ],
      alternativeControls: [],
    });
  });

  it('uses onExceed and raise_limit when worst-case notional is above the per-action maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'effect_rule',
          name: 'capped_allow',
          match: match(),
          result: 'allow',
          perActionLimit: { maximumWorstCaseNotional: '5', onExceed: 'deny' },
        },
      ],
    });
    expect(evaluate(document, { facts: exchangeFacts({ worstCaseNotional: '5.01' }) })).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: 'capped_allow', control: { kind: 'raise_limit' } },
      contributions: [
        { ruleName: 'capped_allow', decision: 'deny', control: { kind: 'raise_limit' } },
      ],
      alternativeControls: [],
    });
  });

  it('keeps the effect rule result when worst-case notional equals the per-action maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        {
          kind: 'effect_rule',
          name: 'capped_allow',
          match: match(),
          result: 'allow',
          perActionLimit: { maximumWorstCaseNotional: '5', onExceed: 'deny' },
        },
      ],
    });
    expect(evaluate(document, { facts: exchangeFacts({ worstCaseNotional: '5' }) })).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: 'capped_allow', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'capped_allow', decision: 'allow', control: { kind: 'policy_rule' } },
      ],
      alternativeControls: [],
    });
  });

  it('contributes onExceed when an effect rule is above its limit even if the rule result is deny', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        {
          kind: 'effect_rule',
          name: 'strict_cap',
          match: match(),
          result: 'deny',
          perActionLimit: { maximumWorstCaseNotional: '5', onExceed: 'approval_required' },
        },
      ],
    });
    expect(evaluate(document, { facts: exchangeFacts({ worstCaseNotional: '5.01' }) })).toEqual({
      revision: 4,
      decision: 'approval_required',
      determiningReason: { ruleName: 'strict_cap', control: { kind: 'raise_limit' } },
      contributions: [
        {
          ruleName: 'strict_cap',
          decision: 'approval_required',
          control: { kind: 'raise_limit' },
        },
      ],
      alternativeControls: [{ kind: 'standing_authorization' }],
    });
  });

  it('contributes a rolling budget onExceed when the window total plus worst case is above the maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'daily_notional',
          match: match(),
          windowMilliseconds: 86_400_000,
          maximumNotional: '10',
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(document, {
        facts: exchangeFacts({ worstCaseNotional: '4.01' }),
        budgets: budgetTotals({ daily_notional: { notional: '6', count: 0 } }),
      }),
    ).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: 'daily_notional', control: { kind: 'raise_limit' } },
      contributions: [
        { ruleName: 'daily_notional', decision: 'deny', control: { kind: 'raise_limit' } },
      ],
      alternativeControls: [],
    });
  });

  it('lets a rolling budget contribute nothing when the window total plus worst case equals the maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'daily_notional',
          match: match(),
          windowMilliseconds: 86_400_000,
          maximumNotional: '10',
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(document, {
        facts: exchangeFacts({ worstCaseNotional: '4' }),
        budgets: budgetTotals({ daily_notional: { notional: '6', count: 0 } }),
      }),
    ).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      contributions: [],
      alternativeControls: [],
    });
  });

  it('compares rolling budget notionals exactly at non-binary fractions and past the canonical range', () => {
    const atFraction = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'fraction',
          match: match(),
          windowMilliseconds: 60_000,
          maximumNotional: '0.3',
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(atFraction, {
        facts: exchangeFacts({ worstCaseNotional: '0.2' }),
        budgets: budgetTotals({ fraction: { notional: '0.1', count: 0 } }),
      }).contributions,
    ).toEqual([]);
    const aboveFraction = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'fraction',
          match: match(),
          windowMilliseconds: 60_000,
          maximumNotional: '0.299999999999999999',
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(aboveFraction, {
        facts: exchangeFacts({ worstCaseNotional: '0.2' }),
        budgets: budgetTotals({ fraction: { notional: '0.1', count: 0 } }),
      }).decision,
    ).toBe('deny');
    const maximum = '999999999999999999.999999999999999999';
    const overflow = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'ceiling',
          match: match(),
          windowMilliseconds: 60_000,
          maximumNotional: maximum,
          onExceed: 'approval_required',
        },
      ],
    });
    expect(
      evaluate(overflow, {
        facts: exchangeFacts({ worstCaseNotional: '0.000000000000000001' }),
        budgets: budgetTotals({ ceiling: { notional: maximum, count: 0 } }),
      }),
    ).toEqual({
      revision: 4,
      decision: 'approval_required',
      determiningReason: { ruleName: 'ceiling', control: { kind: 'raise_limit' } },
      contributions: [
        { ruleName: 'ceiling', decision: 'approval_required', control: { kind: 'raise_limit' } },
      ],
      alternativeControls: [{ kind: 'standing_authorization' }],
    });
  });

  it('lets a velocity rule contribute nothing when the window count plus the action count equals the maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'velocity',
          name: 'burst',
          match: match(),
          windowMilliseconds: 60_000,
          maximumCount: 2,
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(document, {
        facts: exchangeFacts({ count: 1 }),
        budgets: budgetTotals({ burst: { notional: '0', count: 1 } }),
      }),
    ).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      contributions: [],
      alternativeControls: [],
    });
  });

  it('contributes a velocity onExceed when the window count plus the action count is above the maximum', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'velocity',
          name: 'burst',
          match: match(),
          windowMilliseconds: 60_000,
          maximumCount: 2,
          onExceed: 'approval_required',
        },
      ],
    });
    const aboveFromWindow = evaluate(document, {
      facts: exchangeFacts({ count: 1 }),
      budgets: budgetTotals({ burst: { notional: '0', count: 2 } }),
    });
    const aboveFromAction = evaluate(document, {
      facts: exchangeFacts({ count: 2 }),
      budgets: budgetTotals({ burst: { notional: '0', count: 1 } }),
    });
    const expected = {
      revision: 4,
      decision: 'approval_required',
      determiningReason: { ruleName: 'burst', control: { kind: 'raise_limit' } },
      contributions: [
        { ruleName: 'burst', decision: 'approval_required', control: { kind: 'raise_limit' } },
      ],
      alternativeControls: [{ kind: 'standing_authorization' }],
    };
    expect(aboveFromWindow).toEqual(expected);
    expect(aboveFromAction).toEqual(expected);
  });

  it('keeps velocity comparison exact when the window count is the largest safe integer', () => {
    const maximum = Number.MAX_SAFE_INTEGER;
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'velocity',
          name: 'burst',
          match: match(),
          windowMilliseconds: 60_000,
          maximumCount: maximum,
          onExceed: 'deny',
        },
      ],
    });
    expect(
      evaluate(document, {
        facts: exchangeFacts({ count: 1 }),
        budgets: budgetTotals({ burst: { notional: '0', count: maximum - 1 } }),
      }).contributions,
    ).toEqual([]);
    expect(
      evaluate(document, {
        facts: exchangeFacts({ count: 1 }),
        budgets: budgetTotals({ burst: { notional: '0', count: maximum } }),
      }).decision,
    ).toBe('deny');
  });

  it('lets deny outrank allow and names the earliest deny as the determining reason', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'effect_rule',
          name: 'allow_account',
          match: match(),
          result: 'allow',
        },
        {
          kind: 'effect_rule',
          name: 'deny_early',
          match: match(),
          result: 'deny',
        },
        {
          kind: 'effect_rule',
          name: 'deny_late',
          match: match(),
          result: 'deny',
        },
      ],
    });
    expect(evaluate(document)).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: 'deny_early', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'allow_account', decision: 'allow', control: { kind: 'policy_rule' } },
        { ruleName: 'deny_early', decision: 'deny', control: { kind: 'policy_rule' } },
        { ruleName: 'deny_late', decision: 'deny', control: { kind: 'policy_rule' } },
      ],
      alternativeControls: [],
    });
  });

  it('lets approval required outrank allow without treating the default as a contribution', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        { kind: 'effect_rule', name: 'allow_account', match: match(), result: 'allow' },
        {
          kind: 'effect_rule',
          name: 'needs_approval',
          match: match(),
          result: 'approval_required',
        },
      ],
    });
    expect(evaluate(document)).toEqual({
      revision: 4,
      decision: 'approval_required',
      determiningReason: { ruleName: 'needs_approval', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'allow_account', decision: 'allow', control: { kind: 'policy_rule' } },
        {
          ruleName: 'needs_approval',
          decision: 'approval_required',
          control: { kind: 'policy_rule' },
        },
      ],
      alternativeControls: [{ kind: 'standing_authorization' }],
    });
  });

  it('lets deny outrank approval required and offers no standing authorization', () => {
    const effectRule = (name: string, result: 'deny' | 'approval_required') => ({
      kind: 'effect_rule' as const,
      name,
      match: match(),
      result,
    });
    expect(
      evaluate(
        PolicyRevisionDocumentSchema.parse({
          defaultDecision: 'allow',
          rules: [
            effectRule('needs_approval', 'approval_required'),
            effectRule('deny_rule', 'deny'),
          ],
        }),
      ),
    ).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: 'deny_rule', control: { kind: 'policy_rule' } },
      contributions: [
        {
          ruleName: 'needs_approval',
          decision: 'approval_required',
          control: { kind: 'policy_rule' },
        },
        { ruleName: 'deny_rule', decision: 'deny', control: { kind: 'policy_rule' } },
      ],
      alternativeControls: [],
    });
    expect(
      evaluate(
        PolicyRevisionDocumentSchema.parse({
          defaultDecision: 'allow',
          rules: [
            effectRule('deny_rule', 'deny'),
            effectRule('needs_approval', 'approval_required'),
          ],
        }),
      ),
    ).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: 'deny_rule', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'deny_rule', decision: 'deny', control: { kind: 'policy_rule' } },
        {
          ruleName: 'needs_approval',
          decision: 'approval_required',
          control: { kind: 'policy_rule' },
        },
      ],
      alternativeControls: [],
    });
  });

  it('matches a paper posture list to paper mode and not to verification fixture facts', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        {
          kind: 'effect_rule',
          name: 'paper_only',
          match: match({ executionPostures: { kind: 'list', values: ['paper_mode'] } }),
          result: 'allow',
        },
      ],
    });
    expect(
      evaluate(document, { facts: exchangeFacts({ executionPosture: 'verification_fixture' }) }),
    ).toEqual({
      revision: 4,
      decision: 'deny',
      determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      contributions: [],
      alternativeControls: [],
    });
    expect(
      evaluate(document, { facts: exchangeFacts({ executionPosture: 'paper_mode' }) }),
    ).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: 'paper_only', control: { kind: 'policy_rule' } },
      contributions: [
        { ruleName: 'paper_only', decision: 'allow', control: { kind: 'policy_rule' } },
      ],
      alternativeControls: [],
    });
  });

  it('requires every match field to contain the fact before a rule contributes', () => {
    const matching = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'deny',
      rules: [
        {
          kind: 'effect_rule',
          name: 'narrow',
          match: match({
            effectTypes: { kind: 'list', values: ['exchange'] },
            accounts: { kind: 'list', values: ['acc_1'] },
            instruments: { kind: 'list', values: ['inst_a', 'inst_b'] },
            sides: { kind: 'list', values: ['buy'] },
            executionPostures: { kind: 'list', values: ['verification_fixture'] },
          }),
          result: 'allow',
        },
      ],
    });
    expect(evaluate(matching).decision).toBe('allow');
    const misses: readonly Partial<PolicyMatch>[] = [
      { effectTypes: { kind: 'list', values: ['transfer'] } },
      { accounts: { kind: 'list', values: ['acc_2'] } },
      { instruments: { kind: 'list', values: ['inst_z'] } },
      { sides: { kind: 'list', values: ['sell'] } },
      { executionPostures: { kind: 'list', values: ['live_rail'] } },
    ];
    for (const override of misses) {
      const document = PolicyRevisionDocumentSchema.parse({
        defaultDecision: 'deny',
        rules: [
          {
            kind: 'effect_rule',
            name: 'narrow',
            match: match(override),
            result: 'allow',
          },
        ],
      });
      expect(evaluate(document).contributions, JSON.stringify(override)).toEqual([]);
    }
  });

  it('matches an instrument list only when every fact instrument is listed', () => {
    const facts = exchangeFacts({ instrumentIds: ['inst_a', 'inst_b'] });
    const rule = (values: string[]) =>
      PolicyRevisionDocumentSchema.parse({
        defaultDecision: 'deny',
        rules: [
          {
            kind: 'effect_rule',
            name: 'instruments',
            match: match({ instruments: { kind: 'list', values } }),
            result: 'allow',
          },
        ],
      });
    expect(evaluate(rule(['inst_a']), { facts }).contributions).toEqual([]);
    expect(evaluate(rule(['inst_a', 'inst_b']), { facts }).decision).toBe('allow');
    expect(evaluate(rule(['inst_a', 'inst_b', 'inst_c']), { facts }).decision).toBe('allow');
  });

  it('lets an unmatched budget rule contribute nothing without supplied totals', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'effect_rule',
          name: 'other_account',
          match: match({ accounts: { kind: 'list', values: ['acc_2'] } }),
          result: 'deny',
        },
        {
          kind: 'rolling_budget',
          name: 'other_budget',
          match: match({ accounts: { kind: 'list', values: ['acc_2'] } }),
          windowMilliseconds: 60_000,
          maximumNotional: '1',
          onExceed: 'deny',
        },
        {
          kind: 'velocity',
          name: 'other_velocity',
          match: match({ accounts: { kind: 'list', values: ['acc_2'] } }),
          windowMilliseconds: 60_000,
          maximumCount: 1,
          onExceed: 'deny',
        },
      ],
    });
    expect(evaluate(document, { budgets: {} })).toEqual({
      revision: 4,
      decision: 'allow',
      determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      contributions: [],
      alternativeControls: [],
    });
  });

  it('rejects a matched budget rule whose totals are missing, inherited, or not canonical', () => {
    const document = PolicyRevisionDocumentSchema.parse({
      defaultDecision: 'allow',
      rules: [
        {
          kind: 'rolling_budget',
          name: 'daily_notional',
          match: match(),
          windowMilliseconds: 60_000,
          maximumNotional: '10',
          onExceed: 'deny',
        },
      ],
    });
    expect(() => evaluate(document, { budgets: {} })).toThrow(
      'policy budget totals for daily_notional must include a canonical notional and a non-negative count',
    );
    const inherited: PolicyBudgetTotals = {};
    assert(
      Reflect.setPrototypeOf(inherited, {
        daily_notional: { notional: parseDecimal('0'), count: 0 },
      }),
    );
    expect(() => evaluate(document, { budgets: inherited })).toThrow(
      'policy budget totals for daily_notional must include a canonical notional and a non-negative count',
    );
    const uncanonical = { notional: parseDecimal('6'), count: 0 };
    assert(Reflect.set(uncanonical, 'notional', '6.00'));
    expect(() => evaluate(document, { budgets: { daily_notional: uncanonical } })).toThrow(
      'policy budget totals for daily_notional must include a canonical notional and a non-negative count',
    );
    expect(() =>
      evaluate(document, {
        budgets: budgetTotals({ daily_notional: { notional: '6', count: -1 } }),
      }),
    ).toThrow(
      'policy budget totals for daily_notional must include a canonical notional and a non-negative count',
    );
  });

  it('rejects a non-positive policy revision', () => {
    expect(() => evaluate(BUILT_IN_POLICY_REVISION.document, { revision: 0 })).toThrow(
      'policy revision must be a positive integer',
    );
    expect(() => evaluate(BUILT_IN_POLICY_REVISION.document, { revision: 1.5 })).toThrow(
      'policy revision must be a positive integer',
    );
  });

  it('rejects a revision document with duplicate rule names before returning a decision', () => {
    const document = {
      defaultDecision: 'allow' as const,
      rules: [
        { kind: 'effect_rule' as const, name: 'same', match: match(), result: 'allow' as const },
        { kind: 'effect_rule' as const, name: 'same', match: match(), result: 'deny' as const },
      ],
    };
    expect(() => evaluate(document)).toThrow('policy revision document is invalid');
  });

  it('rejects effect facts whose instrument ids are not strictly increasing', () => {
    const facts = exchangeFacts();
    const unsorted = { ...facts, instrumentIds: ['inst_b', 'inst_a'] };
    expect(() => evaluate(BUILT_IN_POLICY_REVISION.document, { facts: unsorted })).toThrow(
      'policy effect facts are invalid',
    );
  });

  it('rejects a policy document that omits a match field or widens any with extra values', () => {
    const base = {
      kind: 'effect_rule' as const,
      name: 'open',
      result: 'allow' as const,
    };
    for (const field of [
      'effectTypes',
      'accounts',
      'instruments',
      'sides',
      'executionPostures',
    ] as const) {
      const parsed = PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'approval_required',
        rules: [{ ...base, match: { ...match(), [field]: undefined } }],
      });
      expect(parsed.success, field).toBe(false);
      if (!parsed.success) {
        expect(
          parsed.error.issues.some((issue) => issue.path.includes(field)),
          field,
        ).toBe(true);
      }
    }
  });

  it('rejects a match filter that is not exactly any or a list', () => {
    const base = {
      kind: 'effect_rule' as const,
      name: 'open',
      result: 'allow' as const,
    };
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [
          {
            ...base,
            match: {
              ...match(),
              accounts: { kind: 'any', values: ['acc_1'] },
            },
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [
          {
            ...base,
            match: {
              ...match(),
              accounts: { kind: 'all' },
            },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('rejects empty, duplicate, and unsorted match lists', () => {
    const rule = (values: string[]) => PolicyRevisionDocumentSchema.safeParse(accountsRule(values));
    expect(rule([]).success).toBe(false);
    expect(rule(['acc_1', 'acc_1']).success).toBe(false);
    expect(rule(['acc_b', 'acc_a']).success).toBe(false);
    expect(rule(['acc_a', 'acc_b']).success).toBe(true);
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [
          {
            kind: 'effect_rule',
            name: 'postures',
            match: match({
              executionPostures: { kind: 'list', values: ['verification_fixture', 'paper_mode'] },
            }),
            result: 'allow',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('the wire schema accepts an account match list with several values in any order', () => {
    expect(
      PolicyRevisionDocumentWireSchema.safeParse(accountsRule(['acc_b', 'acc_a', 'acc_c'])).success,
    ).toBe(true);
  });

  it('the wire schema rejects an empty account match list', () => {
    expect(PolicyRevisionDocumentWireSchema.safeParse(accountsRule([])).success).toBe(false);
  });

  it('rejects duplicate policy rule names', () => {
    const parsed = PolicyRevisionDocumentSchema.safeParse({
      defaultDecision: 'allow',
      rules: [
        { kind: 'effect_rule', name: 'same', match: match(), result: 'allow' },
        {
          kind: 'velocity',
          name: 'same',
          match: match(),
          windowMilliseconds: 60_000,
          maximumCount: 1,
          onExceed: 'deny',
        },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(
        parsed.error.issues.some((issue) => issue.message === 'duplicate policy rule name'),
      ).toBe(true);
    }
  });

  it('rejects the deferred rule kinds time_window, cooldown, and exposure', () => {
    for (const kind of ['time_window', 'cooldown', 'exposure']) {
      expect(
        PolicyRevisionDocumentSchema.safeParse({
          defaultDecision: 'allow',
          rules: [{ kind, name: 'later', match: match(), result: 'deny' }],
        }).success,
        kind,
      ).toBe(false);
    }
  });

  it('rejects a default decision outside allow, approval required, and deny', () => {
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'blocked',
        rules: [],
      }).success,
    ).toBe(false);
  });

  it('rejects an onExceed decision of allow', () => {
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [
          {
            kind: 'velocity',
            name: 'burst',
            match: match(),
            windowMilliseconds: 60_000,
            maximumCount: 1,
            onExceed: 'allow',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('accepts 64 rules and rejects a 65th rule', () => {
    const velocity = (name: string) => ({
      kind: 'velocity' as const,
      name,
      match: match(),
      windowMilliseconds: 60_000,
      maximumCount: 1,
      onExceed: 'deny' as const,
    });
    const rules = (length: number) => Array.from({ length }, (_, index) => velocity(`r${index}`));
    expect(
      PolicyRevisionDocumentSchema.safeParse({ defaultDecision: 'allow', rules: rules(64) })
        .success,
    ).toBe(true);
    expect(
      PolicyRevisionDocumentSchema.safeParse({ defaultDecision: 'allow', rules: rules(65) })
        .success,
    ).toBe(false);
  });

  it('accepts window bounds from 60000 through 2592000000 milliseconds and rejects the neighbors', () => {
    const velocity = (windowMilliseconds: number) => ({
      kind: 'velocity' as const,
      name: 'burst',
      match: match(),
      windowMilliseconds,
      maximumCount: 1,
      onExceed: 'deny' as const,
    });
    for (const windowMilliseconds of [60_000, 2_592_000_000]) {
      expect(
        PolicyRevisionDocumentSchema.safeParse({
          defaultDecision: 'allow',
          rules: [velocity(windowMilliseconds)],
        }).success,
        String(windowMilliseconds),
      ).toBe(true);
    }
    for (const windowMilliseconds of [59_999, 2_592_000_001]) {
      expect(
        PolicyRevisionDocumentSchema.safeParse({
          defaultDecision: 'allow',
          rules: [velocity(windowMilliseconds)],
        }).success,
        String(windowMilliseconds),
      ).toBe(false);
    }
  });

  it('rejects a velocity maximum count that is not a positive integer', () => {
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [
          {
            kind: 'velocity',
            name: 'burst',
            match: match(),
            windowMilliseconds: 60_000,
            maximumCount: 0,
            onExceed: 'deny',
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('accepts a 64-character rule name and rejects names outside the grammar', () => {
    const velocity = (name: string) => ({
      kind: 'velocity' as const,
      name,
      match: match(),
      windowMilliseconds: 60_000,
      maximumCount: 1,
      onExceed: 'deny' as const,
    });
    const longName = `a${'0'.repeat(63)}`;
    expect(longName).toHaveLength(64);
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [velocity(longName)],
      }).success,
    ).toBe(true);
    expect(
      PolicyRevisionDocumentSchema.safeParse({
        defaultDecision: 'allow',
        rules: [velocity(`${longName}0`)],
      }).success,
    ).toBe(false);
    for (const name of ['', 'A', '9rule', '_rule']) {
      expect(
        PolicyRevisionDocumentSchema.safeParse({
          defaultDecision: 'allow',
          rules: [velocity(name)],
        }).success,
        name,
      ).toBe(false);
    }
  });
});
