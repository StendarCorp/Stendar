import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EffectFactsSchema,
  decimalToScaled,
  scaledToDecimal,
  type Decimal,
  type EffectFacts,
} from '@stendar/control/contracts';
import {
  StandingAuthorizationDocumentSchema,
  isSufficient,
  remainingCapacity,
  type StandingAuthorizationDocument,
} from '@stendar/control/authority/standing-authorizations';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';

const day = 86_400_000;

const units = fc.bigInt({ min: 0n, max: 10n ** 21n });
const nearby = (base: bigint) =>
  fc.bigInt({ min: -3n, max: 3n }).map((offset) => (base + offset < 0n ? 0n : base + offset));

const rollingNotional = fc.oneof(
  units.map((bound) => ({ kind: 'bounded' as const, bound })),
  fc.constant({ kind: 'unbounded' as const }),
);
const rollingCount = fc.oneof(
  fc.integer({ min: 1, max: 20 }).map((bound) => ({ kind: 'bounded' as const, bound })),
  fc.constant({ kind: 'unbounded' as const }),
);

const scenario = fc
  .record({ notional: rollingNotional, count: rollingCount })
  .chain(({ notional, count }) => {
    const notionalBase = notional.kind === 'bounded' ? notional.bound : 0n;
    const countBase = count.kind === 'bounded' ? count.bound : 0;
    return fc.record({
      notional: fc.constant(notional),
      count: fc.constant(count),
      totalNotional: fc.oneof(nearby(notionalBase), units),
      totalCount: fc.oneof(
        fc.integer({ min: Math.max(countBase - 3, 0), max: countBase + 3 }),
        fc.integer({ min: 0, max: 40 }),
      ),
      actionNotional: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 3n }), units),
      actionCount: fc.integer({ min: 1, max: 5 }),
    });
  });

const decimal = (value: bigint): Decimal => scaledToDecimal(value);

type Scenario = typeof scenario extends fc.Arbitrary<infer S> ? S : never;

const documentFor = (input: Scenario): StandingAuthorizationDocument =>
  StandingAuthorizationDocumentSchema.parse({
    subject: { principalKind: 'agent', principalId: 'agent_1' },
    workspaceId: 'ws_1',
    effectType: 'exchange',
    accounts: { kind: 'any' },
    instruments: { kind: 'any' },
    sides: { kind: 'any' },
    executionPostures: { kind: 'any' },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'unbounded' },
    rollingNotional:
      input.notional.kind === 'bounded'
        ? {
            kind: 'bounded',
            amount: decimal(input.notional.bound),
            windowMilliseconds: day,
          }
        : { kind: 'unbounded' },
    rollingCount:
      input.count.kind === 'bounded'
        ? { kind: 'bounded', count: input.count.bound, windowMilliseconds: day }
        : { kind: 'unbounded' },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  });

const factsFor = (input: Scenario): EffectFacts =>
  EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'ws_1',
    accountId: 'acc_1',
    instrumentIds: ['inst_a'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'venue',
    bindingRevision: 1,
    capabilityDigest: 'a'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: decimal(input.actionNotional),
    count: input.actionCount,
  });

const evaluate = (input: Scenario) => {
  const document = documentFor(input);
  const totals = {
    notional: decimal(input.totalNotional),
    count: input.totalCount,
  };
  return {
    sufficient: isSufficient({ document, totals, facts: factsFor(input) }),
    remaining: remainingCapacity({ document, totals }),
  };
};

describe('standing authorization capacity properties', () => {
  it('covers an action only when the window total plus the action stays within every bounded rolling limit', () => {
    assertProperty(
      fc.property(scenario, (input) => {
        const notionalFits =
          input.notional.kind === 'unbounded' ||
          input.totalNotional + input.actionNotional <= input.notional.bound;
        const countFits =
          input.count.kind === 'unbounded' ||
          input.totalCount + input.actionCount <= input.count.bound;
        expect(evaluate(input).sufficient).toBe(notionalFits && countFits);
      }),
    );
  });

  it('shows at least the covered action as remaining whenever it covers the action', () => {
    assertProperty(
      fc.property(scenario, (input) => {
        const { sufficient, remaining } = evaluate(input);
        fc.pre(sufficient);
        if (remaining.notional.kind === 'bounded') {
          expect(decimalToScaled(remaining.notional.amount)).toBeGreaterThanOrEqual(
            input.actionNotional,
          );
        }
        if (remaining.count.kind === 'bounded') {
          expect(remaining.count.count).toBeGreaterThanOrEqual(input.actionCount);
        }
      }),
    );
  });
});
