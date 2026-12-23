import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  heldWorkText,
  NEW_STOP_REACH_TEXT,
  newStopNeededText,
  REUSED_STOP_KEY_TEXT,
  stoppedText,
} from '@stendar/control/contracts/emergency-answers';

const stop = { scopeKey: 'global', recordedAt: '2026-12-22T19:00:00.000Z', replayed: false };
const nothingHeld = { waitingActionCount: 0, unreadableActionCount: 0, unplacedActionCount: 0 };
const guide = readFileSync(
  new URL('../../docs/src/content/docs/guides/financial-controls.md', import.meta.url),
  'utf8',
);

const answers = {
  counted: stoppedText({ ...stop, cancelledActionCount: 3 }),
  uncounted: stoppedText({ ...stop, cancelledActionCount: null }),
  repeated: stoppedText({ ...stop, cancelledActionCount: null, replayed: true }),
  lifted: newStopNeededText({ ...stop, reason: 'lifted' }),
  unreadable: newStopNeededText({ ...stop, reason: 'unreadable' }),
  reused: REUSED_STOP_KEY_TEXT,
  waiting: heldWorkText({ ...nothingHeld, waitingActionCount: 2 }).join(' '),
  unreadableWork: heldWorkText({ ...nothingHeld, unreadableActionCount: 1 }).join(' '),
  unplacedWork: heldWorkText({ ...nothingHeld, unplacedActionCount: 1 }).join(' '),
  newStop: NEW_STOP_REACH_TEXT,
};

describe('what Stendar says about a stop', () => {
  it('claims only what was true when the answer was made', () => {
    expect(answers).toStrictEqual({
      counted:
        'Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. It cancelled 3 actions.',
      uncounted:
        'Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. The number of actions it cancelled is unknown, and some may still wait.',
      repeated:
        'Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. It holds until someone lifts it, and no waiting action it covers can start while it holds. Sending it again cancelled nothing, and some actions may still wait.',
      lifted:
        'Someone lifted the stop of everything that this request recorded. This request holds nothing now.',
      unreadable:
        'Stendar cannot read the stop of everything that this request recorded, so it cannot tell whether that stop still holds. Nothing new was stopped.',
      reused:
        'The key of this request already belongs to a stop of another scope. Nothing new was stopped.',
      waiting:
        '2 actions still wait and could start after a resume. Each can be cancelled by itself, or by a new stop.',
      unreadableWork:
        '1 action waits with a stored record that Stendar cannot read. No command cancels it until what is stored is repaired.',
      unplacedWork:
        'Stendar cannot tell whether 1 action that waits belongs to this scope. While the record of an action can be read, cancelling it by itself ends it, and so does a stop of everything.',
      newStop: 'A new stop cancels the waiting actions that Stendar can read.',
    });
  });

  it.each(Object.entries(answers))('is in the guide word for word: %s', (_name, answer) => {
    expect(guide).toContain(answer);
  });

  it('names a scope by its key, and says nothing about held work when there is none', () => {
    expect(newStopNeededText({ scopeKey: 'connector:venue-a', reason: 'lifted' })).toContain(
      'the stop of scope connector:venue-a',
    );
    expect(stoppedText({ ...stop, cancelledActionCount: 0 })).toContain(
      'It had nothing to cancel.',
    );
    expect(heldWorkText(nothingHeld)).toStrictEqual([]);
  });
});
