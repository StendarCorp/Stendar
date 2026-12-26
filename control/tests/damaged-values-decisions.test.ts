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
  'the user': ['stendar_identity_humans'],
  'the passphrase of the user': ['stendar_identity_passphrase_authenticators'],
  'the credential of the agent that proposed': ['stendar_identity_credentials'],
  'the stops': ['stendar_authority_emergency_standings'],
  'the policy': ['stendar_authority_active_policy', 'stendar_authority_policy_revisions'],
  'the amounts held and used under one limit': [
    'stendar_authority_reservations',
    'stendar_authority_usage',
  ],
  'how long an approval lasts': ['stendar_authority_approval_settings'],
  'the chat or phone': ['stendar_authority_messaging_channels'],
  'the place in the chat': ['stendar_authority_messaging_poll_positions'],
  'the relay': ['stendar_authority_relay_settings'],
} as const;

type Needed = keyof typeof EVERY_ITEM_NEEDS;

const toDecide: readonly Needed[] = [
  'the clock',
  'the user',
  'the credential of the agent that proposed',
];
const toApprove: readonly Needed[] = [
  ...toDecide,
  'the stops',
  'the policy',
  'the amounts held and used under one limit',
  'how long an approval lasts',
];
const telegram: readonly Needed[] = ['the chat or phone', 'the place in the chat'];

const STEPS: readonly {
  readonly step: StepName;
  readonly undamaged: string;
  readonly needs: readonly Needed[];
}[] = [
  {
    step: 'approve two in Telegram',
    undamaged: 'decided; scheduled null',
    needs: [...toApprove, ...telegram],
  },
  {
    step: 'approve one and reject the other in Telegram',
    undamaged: 'decided; denied rejected',
    needs: [...toDecide, ...telegram],
  },
  {
    step: 'approve at the terminal',
    undamaged: 'decided; scheduled null',
    needs: [...toApprove, 'the passphrase of the user'],
  },
  {
    step: 'reject at the terminal',
    undamaged: 'decided; denied rejected',
    needs: [...toDecide, 'the passphrase of the user'],
  },
  {
    step: 'list on the phone',
    undamaged: 'Buy 10 VTK-USD',
    needs: ['the chat or phone', 'the relay'],
  },
  {
    step: 'list at the terminal',
    undamaged: '"approval":"offered"',
    needs: ['the stops'],
  },
  {
    step: 'deliver to Telegram',
    undamaged: 'approve_and_reject button sent',
    needs: ['the clock', 'the stops', ...telegram],
  },
  {
    step: 'lower the Telegram limit',
    undamaged: 'changed',
    needs: ['the clock', 'the user', 'the passphrase of the user', 'the chat or phone'],
  },
];

afterEach(() => {
  removeFinancialDatabases();
});

describe('a damaged stored value stops no other item and leaves nothing half done', () => {
  it.each(STEPS)(
    '$step, except with damage in $needs',
    async ({ step, undamaged, needs }) => {
      const trials = await tryEveryDamage(step);

      expect(trials.undamaged.items['healthy.waiting']).toContain(undamaged);
      expect(trials.damaged.length).toBeGreaterThan(100);
      expect(halfDone(trials)).toEqual([]);
      expect(reachesOtherItems(trials)).toEqual({
        fromSharedRecords: needs.flatMap((need) => EVERY_ITEM_NEEDS[need]).toSorted(),
        fromAnotherItem: [],
      });
    },
    120_000,
  );
});
