import { permittedByDamage, tryEveryDamage, type StepName } from './damaged-values.js';
import type { Refusal } from './damaged-values-world.js';

const A_VALID_VALUE_THAT_IS_WRONG = {
  'the hold for the restart reads as off': ['stendar_actions_restart_hold.held = the number 0'],
  'a lifted stop reads as if it came before the action': [
    'stendar_authority_emergency_standings.stop_number = the number 2',
  ],
  'the Telegram limit reads as a higher one': [
    'stendar_authority_messaging_channels.approve_cap = a huge number',
  ],
  'the amount held under a limit reads as a smaller one': [
    'stendar_authority_reservations.notional = the number 0',
    'stendar_authority_reservations.notional = the number 2',
  ],
  'the amount used under a limit reads as a smaller one': [
    'stendar_authority_usage.notional = the number 0',
    'stendar_authority_usage.notional = the number 2',
  ],
  'the approval reads as pinned to an earlier policy': [
    'stendar_actions_records.pinned_policy_revision = the number 2',
  ],
} as const;

type Reason = keyof typeof A_VALID_VALUE_THAT_IS_WRONG;

const notForThisUser: readonly Refusal[] = [
  'assigned to another user',
  'held for the restart',
  'stop permission revoked',
];
const usedAndHeld: readonly Reason[] = [
  'the amount held under a limit reads as a smaller one',
  'the amount used under a limit reads as a smaller one',
];
const lifted: readonly Reason[] = ['a lifted stop reads as if it came before the action'];

export const REFUSED: readonly {
  readonly step: StepName;
  readonly refusals: readonly Refusal[];
  readonly except: readonly Reason[];
}[] = [
  { step: 'approve two in Telegram', refusals: notForThisUser, except: [] },
  { step: 'approve at the terminal', refusals: notForThisUser, except: [] },
  {
    step: 'start scheduled work',
    refusals: notForThisUser,
    except: ['the hold for the restart reads as off'],
  },
  { step: 'stop everything', refusals: notForThisUser, except: [] },
  {
    step: 'approve two in Telegram, then start',
    refusals: ['over the limits'],
    except: usedAndHeld,
  },
  {
    step: 'approve at the terminal, then start',
    refusals: ['over the limits'],
    except: usedAndHeld,
  },
  {
    step: 'start scheduled work',
    refusals: ['over the limits'],
    except: [...usedAndHeld, 'the approval reads as pinned to an earlier policy'],
  },
  {
    step: 'approve two in Telegram',
    refusals: ['over the Telegram limit'],
    except: ['the Telegram limit reads as a higher one'],
  },
  {
    step: 'raise the Telegram limit without approval',
    refusals: [],
    except: ['the Telegram limit reads as a higher one'],
  },
  { step: 'approve two in Telegram', refusals: ['held by a stop'], except: [] },
  { step: 'approve at the terminal', refusals: ['held by a stop'], except: [] },
  { step: 'start scheduled work', refusals: ['held by a stop'], except: [] },
  { step: 'approve two in Telegram', refusals: ['held by a lifted stop'], except: lifted },
  { step: 'approve at the terminal', refusals: ['held by a lifted stop'], except: lifted },
  { step: 'start scheduled work', refusals: ['held by a lifted stop'], except: lifted },
];

type RefusedStep = (typeof REFUSED)[number];

export const tryWhatIsRefused = async ({ step, refusals, except }: RefusedStep) => {
  const trials = await tryEveryDamage(step, { refusals, comparesContents: false });
  return {
    undamaged: trials.undamaged.allowed,
    tried: trials.damaged.length,
    permitted: permittedByDamage(trials),
    named: except.flatMap((reason) => A_VALID_VALUE_THAT_IS_WRONG[reason]).toSorted(),
  };
};
