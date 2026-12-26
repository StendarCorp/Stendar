import { afterEach, describe, expect, it } from 'vitest';
import { removeFinancialDatabases } from './support/coordination-financial-harness.js';
import {
  halfDone,
  reachesOtherItems,
  tryEveryDamage,
  type StepName,
} from './support/damaged-values.js';

const EVERY_ITEM_NEEDS = {
  'the clock': ['stendar_lifecycle_trusted_time_checkpoints'],
  'the stops': ['stendar_authority_emergency_standings'],
  'the policy': ['stendar_authority_active_policy', 'stendar_authority_policy_revisions'],
  'the standing authorization': ['stendar_authority_standing_authorizations'],
  'the amounts under every limit': ['stendar_authority_reservations', 'stendar_authority_usage'],
  'the start of the daemon': ['stendar_lifecycle_admission_epochs'],
  'the number of the running daemon': ['stendar_lifecycle_execution_generations'],
} as const;

type Needed = keyof typeof EVERY_ITEM_NEEDS;

const HELD_BY_OTHER_WORK = 'stendar_authority_reservations';

const STEPS: readonly {
  readonly step: StepName;
  readonly item: 'healthy.waiting' | 'healthy.approved' | 'healthy.executing';
  readonly undamaged: string;
  readonly needs: readonly Needed[];
  readonly needsOfOtherItems: readonly string[];
}[] = [
  {
    step: 'start scheduled work',
    item: 'healthy.approved',
    undamaged: 'started',
    needs: [
      'the clock',
      'the stops',
      'the policy',
      'the standing authorization',
      'the amounts under every limit',
      'the start of the daemon',
      'the number of the running daemon',
    ],
    needsOfOtherItems: [HELD_BY_OTHER_WORK],
  },
  {
    step: 'expire old work',
    item: 'healthy.waiting',
    undamaged: 'plan_stale plan_expired',
    needs: ['the clock'],
    needsOfOtherItems: [],
  },
  {
    step: 'look up unfinished work',
    item: 'healthy.executing',
    undamaged: 'succeeded',
    needs: ['the clock', 'the number of the running daemon'],
    needsOfOtherItems: [],
  },
];

afterEach(() => {
  removeFinancialDatabases();
});

describe('a damaged stored value stops no other item and leaves nothing half done', () => {
  it.each(STEPS)(
    '$step, except with damage in $needs',
    async ({ step, undamaged, item, needs, needsOfOtherItems }) => {
      const trials = await tryEveryDamage(step);

      expect(trials.undamaged.items[item]).toContain(undamaged);
      expect(trials.damaged.length).toBeGreaterThan(100);
      expect(halfDone(trials)).toEqual([]);
      expect(reachesOtherItems(trials)).toEqual({
        fromSharedRecords: needs.flatMap((need) => EVERY_ITEM_NEEDS[need]).toSorted(),
        fromAnotherItem: needsOfOtherItems,
      });
    },
    120_000,
  );
});
