import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AgentCardApprovalsSchema,
  agentCardApprovalsOrder,
  CardApprovalCapSettingSchema,
  type CardApprovalCapSetting,
  type EffectiveAgentCardApprovals,
} from '@stendar/control/authority/approval-settings';
import {
  approvalValidityOrder,
  cardApprovalCapOrder,
} from '@stendar/control/authority/approval-settings/assembly';
import { selfStopOrder } from '@stendar/control/authority/emergency/assembly';

type Reference = 'narrows' | 'unchanged' | 'widens' | 'unknown';

const byNumbers = (before: readonly number[], after: readonly number[]): Reference => {
  if (after.some((value, index) => value > (before[index] ?? Number.NaN))) return 'widens';
  if (after.some((value, index) => value < (before[index] ?? Number.NaN))) return 'narrows';
  return 'unchanged';
};

const amount = fc.integer({ min: 1, max: 5000 }).map((cents) => (cents / 100).toString());

const capSetting: fc.Arbitrary<CardApprovalCapSetting> = fc
  .oneof(
    fc.constant({ kind: 'unset' as const, version: 0 as const }),
    fc.constant({ kind: 'set' as const, cap: { kind: 'unbounded' as const }, version: 1 }),
    amount.map((value) => ({
      kind: 'set' as const,
      cap: { kind: 'bounded' as const, amount: value },
      version: 1,
    })),
  )
  .map((setting) => CardApprovalCapSettingSchema.parse(setting));
const capReach = (setting: CardApprovalCapSetting) =>
  setting.kind === 'set' && setting.cap.kind === 'bounded'
    ? Number(setting.cap.amount)
    : Number.POSITIVE_INFINITY;

const duration = fc.oneof(
  fc.constant({ kind: 'no_expiry' as const }),
  fc.integer({ min: 1, max: 86_400_000 }).map((milliseconds) => ({
    kind: 'milliseconds' as const,
    milliseconds,
  })),
);

const validity = fc.oneof(
  fc.constant({ kind: 'invalid-key' as const }),
  fc.record({
    kind: fc.constant('governed' as const),
    follows: fc.constantFrom('own-setting' as const, 'installation-wide' as const),
    validity: duration,
  }),
);

const endsAt = fc.oneof(
  fc.constant(null),
  fc
    .integer({ min: 1_800_000_000_000, max: 1_900_000_000_000 })
    .map((milliseconds) => new Date(milliseconds).toISOString()),
);
const cardApprovals: fc.Arbitrary<EffectiveAgentCardApprovals> = fc.oneof(
  fc.constant({ kind: 'unknown' as const }),
  fc
    .oneof(
      fc.constant({ kind: 'off' as const }),
      fc.record({
        kind: fc.constant('on' as const),
        cap: fc.oneof(
          fc.constant({ kind: 'none' as const }),
          amount.map((value) => ({ kind: 'bounded' as const, amount: value })),
        ),
        endsAt,
      }),
    )
    .map((approvals) => AgentCardApprovalsSchema.parse(approvals)),
);
const cardReach = (approvals: EffectiveAgentCardApprovals & { readonly kind: 'on' }) => [
  approvals.cap.kind === 'none' ? Number.POSITIVE_INFINITY : Number(approvals.cap.amount),
  approvals.endsAt === null ? Number.POSITIVE_INFINITY : Date.parse(approvals.endsAt),
];

describe('the order of each fact an owner decision writes', () => {
  it('judges the installation card approval cap by how much a card approval may reach, an unset cap reaching everything', () => {
    fc.assert(
      fc.property(capSetting, capSetting, (before, after) => {
        expect(cardApprovalCapOrder(before, after)).toBe(
          byNumbers([capReach(before)], [capReach(after)]),
        );
      }),
    );
  });

  it('judges an approval validity by how long an approval lasts, calls a move between its own setting and an inherited one unknown, and calls one it cannot read unknown', () => {
    fc.assert(
      fc.property(validity, validity, (before, after) => {
        const reach = (value: typeof before) =>
          value.kind === 'invalid-key'
            ? null
            : value.validity.kind === 'no_expiry'
              ? Number.POSITIVE_INFINITY
              : value.validity.milliseconds;
        const earlier = reach(before);
        const later = reach(after);
        const moved =
          before.kind === 'governed' &&
          after.kind === 'governed' &&
          before.follows !== after.follows;
        expect(approvalValidityOrder(before, after)).toBe(
          earlier === null || later === null || moved ? 'unknown' : byNumbers([earlier], [later]),
        );
      }),
    );
  });

  it('judges card approvals by their cap and their end together, so raising either one widens even when the other falls', () => {
    fc.assert(
      fc.property(cardApprovals, cardApprovals, (before, after) => {
        const expected: Reference =
          before.kind === 'unknown' || after.kind === 'unknown'
            ? 'unknown'
            : after.kind === 'off'
              ? before.kind === 'off'
                ? 'unchanged'
                : 'narrows'
              : before.kind === 'off'
                ? 'widens'
                : byNumbers(cardReach(before), cardReach(after));
        expect(agentCardApprovalsOrder(before, after)).toBe(expected);
      }),
    );
  });

  it('judges turning self-stop on as widening and turning it off as narrowing', () => {
    expect(selfStopOrder(false, true)).toBe('widens');
    expect(selfStopOrder(true, false)).toBe('narrows');
    expect(selfStopOrder(true, true)).toBe('unchanged');
    expect(selfStopOrder(false, false)).toBe('unchanged');
  });
});
