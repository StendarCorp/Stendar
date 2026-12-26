import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { diagnosticQueue } from '../src/logger-node.js';
import { assertProperty } from './support/property-runs.js';

const MOST_HELD = 1024 * 1024;
const MOST_WRITTEN = 4096;
const LONGEST_EXIT = 1000;

type Step =
  | { readonly kind: 'log' | 'room'; readonly bytes: number }
  | { readonly kind: 'turn' | 'retry' | 'failure' };

const bytes = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 12, max: 400_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: MOST_HELD - 20, max: MOST_HELD + 20 }) },
  { weight: 1, arbitrary: fc.integer({ min: 12, max: 40 }) },
);

const steps = fc.array(
  fc.oneof(
    { weight: 6, arbitrary: fc.record({ kind: fc.constant('log' as const), bytes }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant('room' as const), bytes }) },
    {
      weight: 6,
      arbitrary: fc.record({ kind: fc.constantFrom('turn' as const, 'retry' as const) }),
    },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant('failure' as const) }) },
  ),
  { maxLength: 40 },
);

const errorWithCode = (code: string) => Object.assign(new Error(code), { code });

type Timed = 'write' | 'wait' | 'clock' | 'notice';

interface Pace {
  readonly mostPerWrite: number;
  readonly milliseconds: Readonly<Record<Timed, number>>;
}

const mostPerWrite = fc.integer({ min: 512, max: 8192 });

const instant: fc.Arbitrary<Pace> = fc.record({
  mostPerWrite,
  milliseconds: fc.constant({ write: 0, wait: 1, clock: 0, notice: 0 }),
});

const slow: fc.Arbitrary<Pace> = fc.record({
  mostPerWrite,
  milliseconds: fc.record({
    write: fc.integer({ min: 0, max: 300 }),
    wait: fc.integer({ min: 1, max: 300 }),
    clock: fc.integer({ min: 0, max: 30 }),
    notice: fc.integer({ min: 0, max: 300 }),
  }),
});

const run = ({ mostPerWrite: mostTaken, milliseconds }: Pace) => {
  const sink = { room: 0, clock: 0, waits: 0, failsNext: false, taken: 0 };
  const chunks: Uint8Array[] = [];
  const writes: { readonly length: number; readonly clockReadJustBefore: number | undefined }[] =
    [];
  const clockReadings: number[] = [];
  let clockReadJustBefore: number | undefined;
  const turns: (() => void)[] = [];
  const retries: (() => void)[] = [];
  const logged: { readonly text: string; readonly reports: number }[] = [];
  const moments: { readonly logged: number; readonly taken: number }[] = [];
  const most = { writesWhileLogging: 0, writesInTurn: 0 };
  let serial = 0;
  const spendOn = (step: Timed) => {
    clockReadJustBefore = step === 'clock' ? sink.clock : undefined;
    sink.clock += milliseconds[step];
  };
  const log = (text: string, reports = 0) => {
    queue.write(text);
    logged.push({ text, reports });
  };
  const nextName = () => {
    serial += 1;
    return `${String(serial)}:`;
  };
  const queue = diagnosticQueue({
    writer: {
      write: (from, offset, length) => {
        writes.push({ length, clockReadJustBefore });
        spendOn('write');
        if (sink.failsNext) {
          sink.failsNext = false;
          throw errorWithCode('EIO');
        }
        const count = Math.min(length, sink.room, mostTaken);
        if (count === 0) throw errorWithCode('EAGAIN');
        chunks.push(from.slice(offset, offset + count));
        sink.room -= count;
        sink.taken += count;
        return count;
      },
      now: () => {
        const reading = sink.clock;
        clockReadings.push(reading);
        spendOn('clock');
        return reading;
      },
      wait: () => {
        sink.waits += 1;
        spendOn('wait');
      },
    },
    reportDropped: (lines) => {
      spendOn('notice');
      log(nextName(), lines);
    },
    schedule: {
      afterThisTurn: (next) => {
        turns.push(next);
      },
      onceThereMayBeRoom: (next) => {
        retries.push(next);
      },
    },
  });
  const actions: Record<Step['kind'], (size: number) => void> = {
    log: (size) => {
      log(nextName().padEnd(size - 1, 'x'));
    },
    room: (size) => {
      sink.room += size;
    },
    turn: () => {
      turns.shift()?.();
    },
    retry: () => {
      retries.shift()?.();
    },
    failure: () => {
      sink.failsNext = true;
    },
  };
  const take = (step: Step) => {
    const before = writes.length;
    actions[step.kind]('bytes' in step ? step.bytes : 0);
    const written = writes.length - before;
    if (step.kind === 'log') most.writesWhileLogging = Math.max(most.writesWhileLogging, written);
    else most.writesInTurn = Math.max(most.writesInTurn, written);
    moments.push({ logged: logged.length, taken: sink.taken });
  };
  const takeAll = () => {
    sink.room = Number.POSITIVE_INFINITY;
    while (turns.length + retries.length > 0) {
      turns.shift()?.();
      retries.shift()?.();
    }
  };
  const output = () => {
    let end = 0;
    return Buffer.concat(chunks)
      .toString()
      .split('\n')
      .slice(0, -1)
      .map((text) => {
        end += text.length + 1;
        return { end, place: logged.findIndex((line) => line.text === text) };
      });
  };
  return { sink, most, writes, clockReadings, logged, moments, queue, take, takeAll, output };
};

type Run = ReturnType<typeof run>;

const mostStillToCome = ({ moments, output }: Run) => {
  const lines = output();
  return Math.max(
    0,
    ...moments.map(({ logged, taken }) => {
      const last = lines.findLast(({ place }) => place >= 0 && place < logged);
      return (last?.end ?? 0) - taken;
    }),
  );
};

const endings: Record<'turns' | 'exit', (queued: Run) => void> = {
  turns: ({ takeAll }) => {
    takeAll();
  },
  exit: ({ sink, queue }) => {
    sink.room = Number.POSITIVE_INFINITY;
    queue.writeRest();
  },
};
const ending = fc.constantFrom('turns' as const, 'exit' as const);

describe('diagnostic lines behind any reader', () => {
  it('never holds more than 1 MiB', () => {
    assertProperty(
      fc.property(steps, instant, ending, (taken, pace, end) => {
        const queued = run(pace);
        for (const step of taken) queued.take(step);
        endings[end](queued);

        expect(mostStillToCome(queued)).toBeLessThanOrEqual(MOST_HELD);
      }),
    );
  });

  it('writes nothing while it takes a line, never waits, and writes 4 KiB at most in a turn', () => {
    assertProperty(
      fc.property(steps, instant, (taken, pace) => {
        const queued = run(pace);
        for (const step of taken) queued.take(step);

        expect(queued.sink.waits).toBe(0);
        expect(queued.most.writesWhileLogging).toBe(0);
        expect(queued.most.writesInTurn).toBeLessThanOrEqual(1);
        expect(Math.max(0, ...queued.writes.map(({ length }) => length))).toBeLessThanOrEqual(
          MOST_WRITTEN,
        );
      }),
    );
  });

  it('writes every line whole and in order, or counts it as dropped, while no write fails', () => {
    assertProperty(
      fc.property(steps, instant, ending, (taken, pace, end) => {
        const queued = run(pace);
        for (const step of taken) if (step.kind !== 'failure') queued.take(step);
        endings[end](queued);

        const places = queued.output().map(({ place }) => place);
        const dropped = places.reduce(
          (sum, place) => sum + (queued.logged[place]?.reports ?? 0),
          0,
        );
        expect(places).toEqual(places.toSorted((one, other) => one - other));
        expect(new Set(places)).not.toContain(-1);
        expect(new Set(places).size + dropped).toBe(queued.logged.length);
      }),
    );
  });

  it('starts a write at exit only when the clock, read just before it, is within one second', () => {
    assertProperty(
      fc.property(steps, slow, bytes, (taken, pace, room) => {
        const queued = run(pace);
        for (const step of taken) queued.take(step);
        const writesBefore = queued.writes.length;
        const readingsBefore = queued.clockReadings.length;
        queued.sink.room += room;

        queued.queue.writeRest();

        const began = queued.clockReadings[readingsBefore] ?? 0;
        const readings = queued.writes
          .slice(writesBefore)
          .map(({ clockReadJustBefore }) => clockReadJustBefore ?? Number.POSITIVE_INFINITY);
        expect(Math.max(began, ...readings) - began).toBeLessThan(LONGEST_EXIT);
      }),
    );
  });
});
