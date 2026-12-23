import { expect, it } from 'vitest';
import {
  newStopNeededText,
  REUSED_STOP_KEY_TEXT,
  stoppedText,
} from '@stendar/control/contracts/emergency-answers';

const stop = { scopeKey: 'global', recordedAt: '2026-12-22T19:00:00.000Z', replayed: false };

it('claims only what was true when the answer was made', () => {
  const inForce =
    'Stendar recorded the stop of everything at 2026-12-22T19:00:00.000Z. Nothing it covers can start until someone lifts it, and an action accepted before it never starts, even after that.';
  expect({
    many: stoppedText({ ...stop, cancelledActionCount: 3 }),
    one: stoppedText({ ...stop, cancelledActionCount: 1 }),
    none: stoppedText({ ...stop, cancelledActionCount: 0 }),
    unsure: stoppedText({ ...stop, cancelledActionCount: null }),
    repeated: stoppedText({ ...stop, cancelledActionCount: null, replayed: true }),
    untimed: stoppedText({
      scopeKey: 'connector:venue-a',
      cancelledActionCount: 0,
      replayed: false,
    }),
    lifted: newStopNeededText({ scopeKey: 'global', reason: 'lifted' }),
    unreadable: newStopNeededText({ scopeKey: 'connector:venue-a', reason: 'unreadable' }),
    unconfirmed: newStopNeededText({ scopeKey: 'global', reason: 'unconfirmed' }),
    reused: REUSED_STOP_KEY_TEXT,
  }).toStrictEqual({
    many: `${inForce} This request cancelled 3 waiting actions.`,
    one: `${inForce} This request cancelled 1 waiting action.`,
    none: `${inForce} This request cancelled no waiting action.`,
    unsure: `${inForce} Some of those actions may still be listed as waiting.`,
    repeated: `${inForce} Sending the same request again changed nothing.`,
    untimed:
      'Stendar recorded the stop of scope connector:venue-a. Nothing it covers can start until someone lifts it, and an action accepted before it never starts, even after that. This request cancelled no waiting action.',
    lifted:
      'Someone lifted the stop of everything that this request recorded, so new actions can start there. An action accepted before that stop never starts.',
    unreadable:
      'Stendar cannot read whether scope connector:venue-a is stopped, so nothing starts there. This request recorded no new stop.',
    unconfirmed:
      'Stendar recorded the stop of everything, but cannot confirm that it is still in force.',
    reused:
      'The key of this request already belongs to a stop of another scope. Nothing new was stopped.',
  });
});
