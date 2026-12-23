import { expect, it } from 'vitest';
import {
  HELD_ACTION_TEXT,
  newStopNeededText,
  REUSED_STOP_KEY_TEXT,
  stoppedText,
} from '@stendar/control/contracts/emergency-answers';

const stop = { scopeKey: 'global', replayed: false };

it('claims only what was true when the answer was made', () => {
  const inForce =
    'Stendar recorded the stop of everything. Nothing it covers can start until someone lifts it, and what already waited there never starts, even after that.';
  expect({
    many: stoppedText({ ...stop, cancelledActionCount: 3 }),
    one: stoppedText({ ...stop, cancelledActionCount: 1 }),
    none: stoppedText({ ...stop, cancelledActionCount: 0 }),
    unsure: stoppedText({ ...stop, cancelledActionCount: null }),
    repeated: stoppedText({ ...stop, cancelledActionCount: null, replayed: true }),
    connector: stoppedText({
      scopeKey: 'connector:venue-a',
      cancelledActionCount: 0,
      replayed: false,
    }),
    lifted: newStopNeededText({ scopeKey: 'global', reason: 'lifted' }),
    unreadable: newStopNeededText({ scopeKey: 'connector:venue-a', reason: 'unreadable' }),
    unconfirmed: newStopNeededText({ scopeKey: 'global', reason: 'unconfirmed' }),
    reused: REUSED_STOP_KEY_TEXT,
    held: HELD_ACTION_TEXT,
  }).toStrictEqual({
    many: `${inForce} This request cancelled 3 waiting actions.`,
    one: `${inForce} This request cancelled 1 waiting action.`,
    none: `${inForce} This request cancelled no waiting action.`,
    unsure: `${inForce} Some of those actions may still be listed as waiting.`,
    repeated: `${inForce} Sending the same request again changed nothing.`,
    connector:
      'Stendar recorded the stop of scope connector:venue-a. Nothing it covers can start until someone lifts it, and what already waited there never starts, even after that. This request cancelled no waiting action.',
    lifted: 'Someone lifted the stop of everything that this request recorded.',
    unreadable:
      'Stendar cannot read whether scope connector:venue-a is stopped, so nothing starts there. This request recorded no new stop.',
    unconfirmed:
      'Stendar recorded the stop of everything, but cannot confirm that it is still in force.',
    reused:
      'The key of this request already belongs to a stop of another scope. Nothing new was stopped.',
    held: 'An emergency stop holds this action, so it never starts, even after someone lifts the stop. Propose it again after that if you still want it.',
  });
});
