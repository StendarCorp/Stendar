import { Effect, Queue } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { keepRunRecorded } from '../../src/composition/daemon.js';

const daemonOn = (lockFile: string) =>
  Effect.gen(function* () {
    const retakes = yield* Queue.sliding<void>(1);
    let held = lockFile;
    let atPath = lockFile;
    let named: string | undefined;
    yield* keepRunRecorded({
      record: Effect.try({
        try: () => {
          if (held !== atPath) throw new Error('another file is at the path');
          named = held;
        },
        catch: (cause) => cause,
      }),
      retaken: Queue.take(retakes),
    });
    return {
      named: () => named,
      locksAgain: (next: { readonly locked: string; readonly thenAtPath: string }) =>
        Effect.sync(() => {
          held = next.locked;
          atPath = next.thenAtPath;
        }).pipe(
          Effect.andThen(Queue.offer(retakes, undefined)),
          Effect.andThen(TestClock.adjust(0)),
        ),
      freesThePath: Effect.sync(() => {
        atPath = held;
      }),
    };
  });

const onTestClock = <A>(program: Effect.Effect<A>): Promise<A> =>
  Effect.runPromise(Effect.provide(program, TestClock.layer()));

describe('the run record of a daemon whose lock file is replaced', () => {
  it('names the newest file as soon as the daemon has locked it, although the file before it was replaced too soon to be named', () =>
    onTestClock(
      Effect.scoped(
        Effect.gen(function* () {
          const daemon = yield* daemonOn('first');
          expect(daemon.named()).toBe('first');

          yield* daemon.locksAgain({ locked: 'second', thenAtPath: 'third' });
          expect(daemon.named()).toBe('first');

          yield* daemon.locksAgain({ locked: 'third', thenAtPath: 'third' });
          expect(daemon.named()).toBe('third');

          yield* daemon.locksAgain({ locked: 'fourth', thenAtPath: 'fourth' });
          expect(daemon.named()).toBe('fourth');
        }),
      ),
    ));

  it('is tried again after a second when nothing else happens', () =>
    onTestClock(
      Effect.scoped(
        Effect.gen(function* () {
          const daemon = yield* daemonOn('first');
          yield* daemon.locksAgain({ locked: 'second', thenAtPath: 'elsewhere' });
          yield* TestClock.adjust('1 second');
          expect(daemon.named()).toBe('first');

          yield* daemon.freesThePath;
          yield* TestClock.adjust('1 second');
          expect(daemon.named()).toBe('second');
        }),
      ),
    ));
});
