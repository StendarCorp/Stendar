import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  askConsent,
  askProtectedLine,
  consentOutcomeOf,
  oneScreen,
  phraseStep,
} from '../src/integration/consent-prompt.js';
import {
  readProtectedLine,
  readRawTerminalLine,
  refusalAfterProtectedRead,
} from '../src/integration/secret-input.js';
import { literal } from '../src/integration/terminal-terms.js';
import {
  cancelledAnswerText,
  cancelledSecretText,
  isAnswerEcho,
  stillArrivingText,
  TypedTerminal,
} from './passphrase-terminal-harness.js';
import { standard, TerminalOutput, windowSignal } from './resizable-terminal.js';
import { drainLimitMilliseconds, fakeStreamingTimers } from './streaming-terminal.js';

const stepMilliseconds = 10;
const holdMilliseconds = 20;
const quietMilliseconds = 50;
const typingPauseAfterTheLimit = 1000;
const accepted = 'accepted';
const phrase = 'yes';
const prompt = 'Type yes: ';
const byteLimit = 65;
const timeLimit = 705;

const refusedText = 'refused';
const timedOut = 'timed out';
const stillArriving = ['input-still-arriving', stillArrivingText, 'still-arriving'];
const refusals = {
  unavailable: 'unavailable',
  unreadable: 'unreadable',
  outputNotTerminal: 'not a terminal',
  tooSmall: 'too small',
};

type Ask = (stdin: TypedTerminal, output: TerminalOutput) => Promise<string>;

const refusedInASecondStep = async (
  stdin: TypedTerminal,
  refused: string = refusedText,
): Promise<string> => {
  const refusal = await Effect.runPromise(
    refusalAfterProtectedRead({
      stream: stdin,
      text: { refused, cancelled: cancelledAnswerText },
    }),
  );
  return refusal.message;
};

const choice =
  (wait: number | undefined): Ask =>
  async (stdin, output) => {
    const typed = await Effect.runPromise(
      askProtectedLine({
        stream: stdin,
        output,
        prompt,
        echo: phrase,
        limit: byteLimit,
        wait: wait === undefined ? undefined : { milliseconds: wait, message: timedOut },
        refusals,
      }),
    );
    if (!Buffer.isBuffer(typed)) return typed.message;
    return typed.toString('utf8') === phrase ? accepted : refusedInASecondStep(stdin);
  };

const eitherCancel = /[\u0003\u0004]/u;

const readers = {
  terms: {
    watched: true,
    cancels: eitherCancel,
    cancelled: ['declined'],
    timeLimit: undefined,
    ask: async (stdin, output) => {
      const answer = await Effect.runPromise(
        askConsent({ stderr: output, input: { stdin, stdinIsTTY: true } }, () =>
          oneScreen([phraseStep({ shown: literal(prompt), phrase })]),
        ),
      );
      return answer === 'confirmed' ? accepted : consentOutcomeOf(answer);
    },
  },
  choice: {
    watched: true,
    cancels: eitherCancel,
    cancelled: [cancelledAnswerText],
    timeLimit: undefined,
    ask: choice(undefined),
  },
  'choice with a time limit': {
    watched: true,
    cancels: eitherCancel,
    cancelled: [cancelledAnswerText],
    timeLimit,
    ask: choice(timeLimit),
  },
  'hidden answer': {
    watched: false,
    cancels: /\u0003/u,
    cancelled: [cancelledAnswerText, stillArrivingText],
    timeLimit: undefined,
    ask: async (stdin, output) => {
      output.write(prompt);
      stdin.setRawMode(true);
      const read = await readProtectedLine(stdin, byteLimit, new AbortController().signal);
      stdin.setRawMode(false);
      if ('nothingUnread' in read) return read.kind;
      return refusedInASecondStep(
        stdin,
        read.kind === 'cancelled' ? cancelledAnswerText : refusedText,
      );
    },
  },
  'hidden answer with a time limit': {
    watched: false,
    cancels: /\u0003/u,
    cancelled: [cancelledSecretText],
    timeLimit,
    ask: async (stdin, output) => {
      const read = await Effect.runPromise(
        readRawTerminalLine({
          stream: stdin,
          output,
          prompt,
          shownAs: { kind: 'hidden' },
          limit: byteLimit,
          wait: { milliseconds: timeLimit, message: timedOut },
          refusals,
        }),
      );
      if (read.kind === 'rejected') return read.message;
      return read.kind === 'line' ? refusedInASecondStep(stdin) : read.kind;
    },
  },
} as const satisfies Record<
  string,
  {
    readonly watched: boolean;
    readonly cancels: RegExp;
    readonly cancelled: readonly string[];
    readonly timeLimit: number | undefined;
    readonly ask: Ask;
  }
>;

type Reader = keyof typeof readers;

const typings = {
  'the answer': `${phrase}\r`,
  'a wrong answer': 'no\r',
  'part of an answer': 'y',
  Enter: '\r',
  'too much': 'x'.repeat(byteLimit + 5),
  'Ctrl-C': '\u0003',
  'Ctrl-D': '\u0004',
  'Enter and Ctrl-C at once': '\r\u0003',
} as const;

const windowChanges = {
  'a resize that fits': (output: TerminalOutput) => output.resize({ rows: 30, columns: 100 }),
  'a signal alone': () => windowSignal(),
  'a resize that is too small': (output: TerminalOutput) => output.resize({ rows: 1, columns: 8 }),
  'a resize that sends no signal': (output: TerminalOutput) => {
    output.resizeSilently({ rows: 30, columns: output.getWindowSize()[0] + 1 });
  },
  'a resize back': (output: TerminalOutput) => output.resize(standard),
} as const;

const seenAs = {
  'a resize that fits': 'fits',
  'a signal alone': 'fits',
  'a resize that is too small': 'too small',
  'a resize that sends no signal': 'silently',
  'a resize back': 'fits',
} as const satisfies Record<keyof typeof windowChanges, 'fits' | 'too small' | 'silently'>;

const holds = { 'holding a key': 'y', 'holding Enter': '\r', 'letting go': undefined } as const;

const settledTurns = async (): Promise<void> => {
  for (let turn = 0; turn < 4; turn += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

const isIn = <T extends object>(names: T, name: PropertyKey): name is keyof T =>
  Object.hasOwn(names, name);

const eventNames = [
  ...Object.keys(typings),
  ...Object.keys(windowChanges),
  ...Object.keys(holds),
] as (keyof typeof typings | keyof typeof windowChanges | keyof typeof holds)[];

interface Event {
  readonly after: number;
  readonly does: (typeof eventNames)[number];
}

interface QuestionAsked {
  readonly watched: boolean;
  readonly cancels: RegExp;
  readonly timeLimit: number | undefined;
}

class ExpectedEnding {
  readonly #asked: QuestionAsked;
  #changed = false;
  #changedSilently = false;
  #unreadable = false;
  #enterDropped = false;
  #typed = 0;
  #lastKeyAt: number | undefined;
  #busySince = 0;
  #busyUntil = 0;
  at: number | undefined;
  by: 'a cancel' | 'the time limit' | 'an answer' | undefined;
  accepted = false;

  constructor(asked: QuestionAsked) {
    this.#asked = asked;
  }

  #ends(now: number, by: NonNullable<ExpectedEnding['by']>): void {
    if (this.accepted) return;
    this.at ??= now;
    this.by ??= by;
  }

  #busy(now: number): void {
    if (now - this.#busyUntil > quietMilliseconds) this.#busySince = now;
    this.#busyUntil = now;
  }

  timePasses(now: number): void {
    const { timeLimit: limit } = this.#asked;
    if (limit === undefined || now <= limit) return;
    if (this.#lastKeyAt === undefined) this.#ends(limit, 'the time limit');
    else if (this.#changed) {
      const quietAt = this.#busyUntil + quietMilliseconds;
      if (now > quietAt) this.#ends(Math.max(limit, quietAt), 'the time limit');
    } else {
      const pausedAt = Math.max(limit, this.#lastKeyAt) + typingPauseAfterTheLimit;
      if (now > pausedAt) this.#ends(pausedAt, 'the time limit');
    }
  }

  givesUpOnTyping(now: number): boolean {
    return this.#changed && now - this.#busySince >= drainLimitMilliseconds;
  }

  shownAgain(): void {
    this.#changed = false;
    this.#changedSilently = false;
    this.#enterDropped = false;
    this.#typed = 0;
    this.#lastKeyAt = undefined;
  }

  windowChanges(now: number, change: 'fits' | 'too small' | 'silently'): void {
    if (!this.#asked.watched || this.#typed >= byteLimit) return;
    if (change === 'silently') {
      this.#changedSilently ||= !this.#changed && !this.#unreadable;
      return;
    }
    if (this.#unreadable) return;
    if (change === 'too small') {
      this.#unreadable = true;
      if (this.#enterDropped) this.#ends(now, 'an answer');
      return;
    }
    if (!this.#changed) this.#busySince = now;
    this.#changed = true;
    this.#busy(now);
  }

  keys(now: number, keys: string): void {
    const answered = keys.startsWith('\r') || (keys.endsWith('\r') && keys.length > 1);
    const readsTheAnswer = !this.#changed || this.#unreadable;
    if (answered && this.#changedSilently && this.#typed < byteLimit) {
      this.#changedSilently = false;
      if (!this.#unreadable) this.windowChanges(now, 'fits');
    }
    this.#lastKeyAt = now;
    this.#busy(now);
    if (this.#asked.cancels.test(keys)) {
      this.#ends(now, answered && readsTheAnswer ? 'an answer' : 'a cancel');
    } else if (!answered) {
      if (!this.#changed) this.#typed += keys.length;
    } else if (this.#changed && !this.#unreadable) {
      this.#enterDropped = true;
    } else if (
      this.#asked.watched &&
      !this.#unreadable &&
      this.#typed === 0 &&
      keys === typings['the answer'] &&
      this.at === undefined
    ) {
      this.accepted = true;
    } else {
      this.#ends(now, 'an answer');
    }
  }
}

const asked = async (reader: Reader, events: readonly Event[]) => {
  fakeStreamingTimers();
  const { ask } = readers[reader];
  const stdin = new TypedTerminal([]);
  const expected = new ExpectedEnding(readers[reader]);
  const seen: { showings: number; said?: string } = { showings: 0 };
  const output = new TerminalOutput(standard, (_output, chunk) => {
    if (isAnswerEcho(chunk) || !chunk.endsWith(prompt)) return;
    seen.showings += 1;
    if (seen.showings > 1) expected.shownAgain();
  });
  const pending = ask(stdin, output).then((answer) => {
    seen.said = answer;
  });
  while (seen.showings === 0) await vi.advanceTimersByTimeAsync(stepMilliseconds);
  await settledTurns();

  const due: { readonly at: number; readonly does: Event['does'] }[] = [];
  for (const { after, does } of events) due.push({ at: (due.at(-1)?.at ?? 0) + after, does });
  const lastAt = (due.at(-1)?.at ?? 0) + 200;
  let held: string | undefined;
  let now = 0;
  let shownAtTheEnd: number | undefined;
  const type = (keys: string): void => {
    expected.keys(now, keys);
    stdin.push(Buffer.from(keys));
  };
  while (seen.said === undefined && now < lastAt + drainLimitMilliseconds * 5) {
    now += stepMilliseconds;
    expected.timePasses(now);
    for (const { does } of due.filter(({ at }) => at === now)) {
      if (isIn(windowChanges, does)) {
        expected.windowChanges(now, seenAs[does]);
        windowChanges[does](output);
      } else if (isIn(holds, does)) {
        held = holds[does];
      } else {
        type(typings[does]);
      }
    }
    if (now === lastAt) type(typings['Ctrl-C']);
    else if (held !== undefined && now % holdMilliseconds === 0) type(held);
    if (expected.at !== undefined) shownAtTheEnd ??= seen.showings;
    await settledTurns();
    await vi.advanceTimersByTimeAsync(stepMilliseconds);
    await settledTurns();
  }
  const { said } = seen;
  const releasedAt = said === undefined ? Number.POSITIVE_INFINITY : now;
  const outcome = {
    accepted: said === accepted,
    endedOnItsOwn:
      expected.at === undefined &&
      said !== accepted &&
      !(stillArriving.includes(said ?? '') && expected.givesUpOnTyping(now + stepMilliseconds)),
    late:
      expected.at !== undefined &&
      releasedAt > expected.at + drainLimitMilliseconds + stepMilliseconds,
    cancelled:
      expected.by !== 'a cancel' || readers[reader].cancelled.some((text) => text === said),
    shownAfterTheEnd: seen.showings - (shownAtTheEnd ?? seen.showings),
    raw: stdin.isRaw,
    leftForTheShell: stdin.readableLength,
    timers: vi.getTimerCount(),
  };
  if (said === undefined) {
    stdin.push(null);
    await vi.advanceTimersByTimeAsync(drainLimitMilliseconds * 3);
  }
  await pending;
  return { outcome, expected };
};

const givenBack = {
  endedOnItsOwn: false,
  late: false,
  cancelled: true,
  shownAfterTheEnd: 0,
  raw: false,
  leftForTheShell: 0,
  timers: 0,
};

const otherThanHolds = eventNames.filter((name) => !isIn(holds, name));

const orders = fc
  .record({
    before: fc.constantFrom<readonly Event[]>([], [{ after: 10, does: 'a signal alone' }]),
    held: fc.constantFrom<readonly Event[]>(
      [{ after: 10, does: 'holding a key' }],
      [{ after: 10, does: 'holding Enter' }],
      [],
    ),
    rest: fc.array(
      fc.record({
        after: fc.constantFrom(10, 40, 50, 60, 200, 400, 700),
        does: fc.oneof(
          { weight: 9, arbitrary: fc.constantFrom(...otherThanHolds) },
          { weight: 1, arbitrary: fc.constantFrom(...eventNames) },
        ),
      }),
      { minLength: 1, maxLength: 6 },
    ),
  })
  .map(({ before, held, rest }) => [...before, ...held, ...rest]);

const cancelledAfterTheRefusal = (
  first: Event['does'],
  second: Event['does'],
): readonly [readonly Event[]] => [
  (['holding a key', 'a signal alone', first, second, 'Ctrl-C'] as const).map((does) => ({
    after: does === 'Ctrl-C' ? 700 : 10,
    does,
  })),
];

describe('a question gives the terminal back within one second of whatever ends it first', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(Object.keys(readers) as Reader[])(
    'when asking for %s, in every order of typing, resizes, cancels and held keys',
    async (reader) => {
      await fc.assert(
        fc.asyncProperty(orders, async (order) => {
          const { outcome, expected } = await asked(reader, order);

          expect(outcome).toEqual({ ...givenBack, accepted: expected.accepted });
        }),
        {
          seed: 357,
          numRuns: 500,
          examples: [
            [...cancelledAfterTheRefusal('Enter', 'a resize that is too small')],
            [...cancelledAfterTheRefusal('a resize that is too small', 'Enter')],
          ],
        },
      );
    },
  );
});
