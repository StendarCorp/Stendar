import { addAbortListener } from 'node:events';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

type TerminationModule = typeof import('../src/resources/termination.js');

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
let before: Map<
  (typeof signals)[number],
  ReturnType<typeof process.listeners<(typeof signals)[number]>>
>;
let exits: (number | undefined)[];
let exited: Promise<number | undefined>;

const freshModule = async (): Promise<TerminationModule> => {
  vi.resetModules();
  return import('../src/resources/termination.js');
};

const installedCount = (signal: (typeof signals)[number]): number =>
  process.listenerCount(signal) - (before.get(signal)?.length ?? 0);

const waitTurns = 5;

const turns = async (): Promise<void> => {
  for (let turn = 0; turn < waitTurns; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

const drains = [{ kind: 'at once' }, { kind: 'slowly' }] as const;

const slowDrainTurns = 2 * waitTurns;

const drainOutput = ({ kind }: (typeof drains)[number]): void => {
  vi.spyOn(process.stderr, 'writableLength', 'get').mockReturnValue(0);
  switch (kind) {
    case 'at once':
      vi.spyOn(process.stdout, 'writableLength', 'get').mockReturnValue(0);
      return;
    case 'slowly':
      drainSlowly(process.stdout);
      return;
    default: {
      const unexpected: never = kind;
      throw new Error(`unknown drain ${String(unexpected)}`);
    }
  }
};

const drainSlowly = (stream: NodeJS.WriteStream): void => {
  const write = stream.write.bind(stream);
  vi.spyOn(stream, 'writableLength', 'get').mockReturnValue(1);
  vi.spyOn(stream, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    const done = rest.find((value) => typeof value === 'function');
    if (chunk !== '' || done === undefined) {
      const written: unknown = Reflect.apply(write, stream, [chunk, ...rest]);
      return written === true;
    }
    void (async () => {
      for (let turn = 0; turn < slowDrainTurns; turn += 1) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      Reflect.apply(done, undefined, []);
    })();
    return true;
  });
};

const gate = (): { readonly open: () => void; readonly wait: Effect.Effect<void> } => {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait: Effect.promise(() => opened) };
};

const started = (): { readonly running: Promise<void>; readonly start: Effect.Effect<void> } => {
  let resolve: () => void = () => undefined;
  const running = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { running, start: Effect.sync(() => resolve()) };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  before = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
  exits = [];
  let settle: (code: number | undefined) => void = () => undefined;
  exited = new Promise((resolve) => {
    settle = resolve;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    exits.push(typeof code === 'number' ? code : undefined);
    settle(typeof code === 'number' ? code : undefined);
    return undefined as never;
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await turns();
  vi.restoreAllMocks();
  for (const signal of signals) {
    const kept = before.get(signal) ?? [];
    for (const listener of process.listeners(signal)) {
      if (!kept.includes(listener)) process.off(signal, listener);
    }
  }
});

describe.each(drains)('when stdout drains $kind', (drain) => {
  beforeEach(() => {
    drainOutput(drain);
  });

  describe('holdTermination', () => {
    it('stops the newest hold first', async () => {
      const { holdTermination } = await freshModule();
      const stopped: string[] = [];
      holdTermination(() => {
        stopped.push('outer');
      });
      holdTermination(() => {
        stopped.push('inner');
      });

      process.emit('SIGHUP', 'SIGHUP');

      expect(stopped).toEqual(['inner', 'outer']);
    });

    it('ignores a repeated signal and keeps its handlers installed until cleanup finishes', async () => {
      const { holdTermination } = await freshModule();
      const stopped: string[] = [];
      const hold = holdTermination((signal) => {
        stopped.push(signal);
      });

      process.emit('SIGHUP', 'SIGHUP');
      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGHUP', 'SIGHUP');

      expect({ stopped, installed: signals.map(installedCount), exits }).toEqual({
        stopped: ['SIGHUP'],
        installed: [1, 1, 1],
        exits: [],
      });
      hold.release();
      await exited;
    });

    it('exits with 128 plus the signal number only once the last hold is released', async () => {
      const { holdTermination } = await freshModule();
      const outer = holdTermination(() => undefined);
      const inner = holdTermination(() => undefined);
      process.emit('SIGHUP', 'SIGHUP');

      inner.release();
      await turns();
      const exitsAfterInner = [...exits];
      outer.release();
      await exited;

      expect({ exitsAfterInner, exits }).toEqual({ exitsAfterInner: [], exits: [129] });
    });

    it('exits with the code the last release gives', async () => {
      const { holdTermination } = await freshModule();
      const hold = holdTermination(() => undefined);

      process.emit('SIGTERM', 'SIGTERM');
      hold.release(0);
      await exited;

      expect(exits).toEqual([0]);
    });

    it('removes its handlers when the last hold is released before any signal', async () => {
      const { holdTermination } = await freshModule();
      const first = holdTermination(() => undefined);
      const second = holdTermination(() => undefined);
      const whileHeld = signals.map(installedCount);

      first.release();
      second.release();
      second.release();

      expect({ whileHeld, after: signals.map(installedCount), exits }).toEqual({
        whileHeld: [1, 1, 1],
        after: [0, 0, 0],
        exits: [],
      });
    });

    it('waits for a hold taken during cleanup, without stopping it', async () => {
      const { holdTermination } = await freshModule();
      const first = holdTermination(() => undefined);
      process.emit('SIGTERM', 'SIGTERM');
      const stopped: string[] = [];

      const cleanup = holdTermination((signal) => {
        stopped.push(signal);
      });
      first.release();
      await turns();
      const exitsWhileCleaning = [...exits];
      cleanup.release();
      await exited;

      expect({ stopped, exitsWhileCleaning, exits }).toEqual({
        stopped: [],
        exitsWhileCleaning: [],
        exits: [143],
      });
    });
  });

  describe('receivedSignal', () => {
    it('names no signal before one arrives, then the first signal, so a caller can refuse to start work after it', async () => {
      const { holdTermination, receivedSignal } = await freshModule();
      const hold = holdTermination(() => undefined);
      const before = receivedSignal();

      process.emit('SIGTERM', 'SIGTERM');
      process.emit('SIGINT', 'SIGINT');
      const after = receivedSignal();
      hold.release();
      await exited;

      expect({ before, after }).toEqual({ before: undefined, after: 'SIGTERM' });
    });
  });

  describe('exitingOnTermination', () => {
    it('returns the value and removes its handlers when the effect settles first', async () => {
      const { exitingOnTermination } = await freshModule();

      const value = await Effect.runPromise(exitingOnTermination(Effect.succeed('done')));

      expect({ value, installed: signals.map(installedCount), exits }).toEqual({
        value: 'done',
        installed: [0, 0, 0],
        exits: [],
      });
    });

    it('passes a failure through and removes its handlers', async () => {
      const { exitingOnTermination } = await freshModule();

      const exit = await Effect.runPromise(
        Effect.exit(exitingOnTermination(Effect.fail('refused'))),
      );

      expect({ exit, installed: signals.map(installedCount), exits }).toEqual({
        exit: Exit.fail('refused'),
        installed: [0, 0, 0],
        exits: [],
      });
    });

    it('interrupts the effect, finishes its cleanup, then exits with the signal status', async () => {
      const { exitingOnTermination } = await freshModule();
      const events: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.acquireUseRelease(
            start,
            () => Effect.never,
            () =>
              Effect.sync(() => {
                events.push(`released before exit: ${String(exits.length === 0)}`);
              }),
          ),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ events, code, exits }).toEqual({
        events: ['released before exit: true'],
        code: 130,
        exits: [130],
      });
    });

    it('runs an effect started during cleanup to completion before it exits', async () => {
      const { exitingOnTermination, holdTermination } = await freshModule();
      const first = holdTermination(() => undefined);
      process.emit('SIGTERM', 'SIGTERM');

      const value = await Effect.runPromise(
        exitingOnTermination(
          Effect.andThen(
            Effect.sync(() => {
              first.release();
            }),
            Effect.andThen(
              Effect.yieldNow,
              Effect.sync(() => `completed before exit: ${String(exits.length === 0)}`),
            ),
          ),
        ),
      );

      await exited;

      expect({ value, exits }).toEqual({ value: 'completed before exit: true', exits: [143] });
    });

    it('exits once, after the enclosing cleanup, when scopes are nested', async () => {
      const { exitingOnTermination } = await freshModule();
      const events: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.ensuring(
            exitingOnTermination(Effect.andThen(start, Effect.never)),
            Effect.sync(() => {
              events.push(`outer cleanup before exit: ${String(exits.length === 0)}`);
            }),
          ),
        ),
      );
      await running;

      process.emit('SIGHUP', 'SIGHUP');
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ events, code, exits }).toEqual({
        events: ['outer cleanup before exit: true'],
        code: 129,
        exits: [129],
      });
    });
  });

  describe('a command that began a state change', () => {
    it('finishes and returns its result before it exits with the signal status', async () => {
      const { beginStateChange, exitingOnTermination, waitingText } = await freshModule();
      const written: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
        written.push(String(text));
        return true;
      });
      const reply = gate();
      const abandoned: string[] = [];
      const { running, start } = started();
      const result = Effect.runPromise(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({
              abandoned: () => {
                abandoned.push('create');
              },
            });
            yield* start;
            yield* reply.wait;
            return `printed before exit: ${String(exits.length === 0)}`;
          }),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      await turns();
      const exitsWhileSent = [...exits];
      reply.open();
      const value = await result;
      const code = await exited;

      expect({ exitsWhileSent, value, code, abandoned, written }).toEqual({
        exitsWhileSent: [],
        value: 'printed before exit: true',
        code: 130,
        abandoned: [],
        written: [`${waitingText('SIGINT')}\n`],
      });
    });

    it('ends a prompt it opens after the signal with TerminationReceived', async () => {
      const { TerminationReceived, beginStateChange, exitingOnTermination } = await freshModule();
      const { running, start } = started();
      const prompted = Effect.runPromise(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({ abandoned: () => undefined });
            return yield* Effect.exit(exitingOnTermination(Effect.andThen(start, Effect.never)));
          }),
        ),
      );
      await running;

      process.emit('SIGTERM', 'SIGTERM');
      const prompt = await prompted;
      const code = await exited;
      const stop = Exit.isFailure(prompt) ? Cause.squash(prompt.cause) : undefined;

      expect({
        stopped: stop instanceof TerminationReceived ? [stop.signal, stop.exitCode] : stop,
        code,
      }).toEqual({ stopped: ['SIGTERM', 143], code: 143 });
    });

    it('ends at once a prompt opened after the signal while a change is pending', async () => {
      const { TerminationReceived, beginStateChange, exitingOnTermination } = await freshModule();
      const reply = gate();
      const { running, start } = started();
      const prompted = Effect.runPromise(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({ abandoned: () => undefined });
            yield* start;
            yield* reply.wait;
            return yield* Effect.exit(exitingOnTermination(Effect.never));
          }),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      reply.open();
      const prompt = await prompted;
      const code = await exited;
      const stop = Exit.isFailure(prompt) ? Cause.squash(prompt.cause) : undefined;

      expect({ stopped: stop instanceof TerminationReceived ? stop.signal : stop, code }).toEqual({
        stopped: 'SIGINT',
        code: 130,
      });
    });

    it('refuses to send another change after the signal', async () => {
      const { TerminationReceived, beginStateChange, holdTermination } = await freshModule();
      const hold = holdTermination(() => undefined);
      process.emit('SIGHUP', 'SIGHUP');

      let refusal: unknown = 'allowed';
      try {
        beginStateChange({ abandoned: () => undefined });
      } catch (cause) {
        refusal = cause instanceof TerminationReceived ? cause.signal : cause;
      }
      hold.release();
      await exited;

      expect(refusal).toBe('SIGHUP');
    });

    it('reports the change as abandoned and exits once the cleanup limit passes', async () => {
      const { beginStateChange, cleanupLimitMilliseconds, exitingOnTermination } =
        await freshModule();
      const abandoned: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({
              abandoned: () => {
                abandoned.push(`before exit: ${String(exits.length === 0)}`);
              },
            });
            yield* start;
            return yield* Effect.never;
          }),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      vi.advanceTimersByTime(cleanupLimitMilliseconds - 1);
      await turns();
      const abandonedBeforeLimit = [...abandoned];
      vi.advanceTimersByTime(1);
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ abandonedBeforeLimit, abandoned, code }).toEqual({
        abandonedBeforeLimit: [],
        abandoned: ['before exit: true'],
        code: 130,
      });
    });

    it('reports the change as abandoned and exits at once on a second signal', async () => {
      const { beginStateChange, exitingOnTermination } = await freshModule();
      const abandoned: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({
              abandoned: () => {
                abandoned.push('accept');
              },
            });
            yield* start;
            return yield* Effect.never;
          }),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGTERM', 'SIGTERM');
      process.emit('SIGINT', 'SIGINT');
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ abandoned, code, exits }).toEqual({
        abandoned: ['accept'],
        code: 130,
        exits: [130],
      });
    });

    it('reports a change once when nested scopes all hold it', async () => {
      const { beginStateChange, exitingOnTermination } = await freshModule();
      const abandoned: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          exitingOnTermination(
            Effect.gen(function* () {
              beginStateChange({
                abandoned: () => {
                  abandoned.push('decide');
                },
              });
              yield* start;
              return yield* Effect.never;
            }),
          ),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGINT', 'SIGINT');
      await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect(abandoned).toEqual(['decide']);
    });

    it('ignores a second signal once every change is answered, and reports the answered change as cut off at the limit', async () => {
      const { beginStateChange, cleanupLimitMilliseconds, exitingOnTermination } =
        await freshModule();
      const abandoned: string[] = [];
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.gen(function* () {
            const sent = beginStateChange({
              abandoned: (state) => {
                abandoned.push(state);
              },
            });
            sent.answered();
            yield* start;
            return yield* Effect.never;
          }),
        ),
      );
      await running;

      process.emit('SIGTERM', 'SIGTERM');
      process.emit('SIGTERM', 'SIGTERM');
      await turns();
      const exitsAfterSecond = [...exits];
      vi.advanceTimersByTime(cleanupLimitMilliseconds);
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ exitsAfterSecond, code, abandoned }).toEqual({
        exitsAfterSecond: [],
        code: 143,
        abandoned: ['answered'],
      });
    });

    it('runs the cut-off reports still registered before it reports the changes and exits', async () => {
      const { beginStateChange, exitingOnTermination, reportOnCutOff } = await freshModule();
      const reports: string[] = [];
      reportOnCutOff(() => {
        reports.push('withdrawn');
      })();
      reportOnCutOff(() => {
        reports.push('earlier results');
      });
      const { running, start } = started();
      const fiber = Effect.runFork(
        exitingOnTermination(
          Effect.gen(function* () {
            beginStateChange({
              abandoned: (state) => {
                reports.push(`change ${state}`);
              },
            });
            yield* start;
            return yield* Effect.never;
          }),
        ),
      );
      await running;

      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGHUP', 'SIGHUP');
      const code = await exited;
      await Effect.runPromise(Fiber.interrupt(fiber));

      expect({ reports, code }).toEqual({
        reports: ['earlier results', 'change unanswered'],
        code: 130,
      });
    });

    it('refuses a state change that no command scope holds', async () => {
      const { UnscopedStateChange, beginStateChange } = await freshModule();

      expect(() => beginStateChange({ abandoned: () => undefined })).toThrow(UnscopedStateChange);
    });
  });

  describe('cleanup after a signal', () => {
    it('exits with the signal status once the cleanup limit passes, even while a hold stays taken', async () => {
      const { cleanupLimitMilliseconds, holdTermination } = await freshModule();
      holdTermination(() => undefined);

      process.emit('SIGTERM', 'SIGTERM');
      vi.advanceTimersByTime(cleanupLimitMilliseconds - 1);
      await turns();
      const exitsBeforeLimit = [...exits];
      vi.advanceTimersByTime(1);
      const code = await exited;

      expect({ exitsBeforeLimit, code }).toEqual({ exitsBeforeLimit: [], code: 143 });
    });

    it('runs a process entry to its own exit status when no signal arrives', async () => {
      const { runUntilTermination } = await freshModule();

      void runUntilTermination(async () => 3);
      const code = await exited;

      expect({ code, exits }).toEqual({ code: 3, exits: [3] });
    });

    it('aborts a process entry on a signal and exits with the status its run returns', async () => {
      const { runUntilTermination } = await freshModule();
      const aborted: boolean[] = [];

      void runUntilTermination(
        (signal) =>
          new Promise<number>((resolve) => {
            addAbortListener(signal, () => {
              aborted.push(signal.aborted);
              resolve(0);
            });
            process.emit('SIGTERM', 'SIGTERM');
          }),
      );
      const code = await exited;

      expect({ aborted, code, exits }).toEqual({ aborted: [true], code: 0, exits: [0] });
    });

    it('waits for the longest cleanup limit a taken hold asks for before it exits', async () => {
      const { cleanupLimitMilliseconds, holdTermination } = await freshModule();
      const longer = 3 * cleanupLimitMilliseconds;
      holdTermination(() => undefined);
      holdTermination(() => undefined, { longerCleanupMilliseconds: longer });

      process.emit('SIGINT', 'SIGINT');
      vi.advanceTimersByTime(longer - 1);
      await turns();
      const exitsBeforeLimit = [...exits];
      vi.advanceTimersByTime(1);
      const code = await exited;

      expect({ exitsBeforeLimit, code }).toEqual({ exitsBeforeLimit: [], code: 130 });
    });
  });
});

const terminationSource = pathToFileURL(
  resolve(import.meta.dirname, '../src/resources/termination.ts'),
).href;

const childLimitMilliseconds = 30_000;

const runInItsOwnProcess = (script: readonly string[]) => {
  const { error, signal, status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script.join('\n')],
    {
      cwd: resolve(import.meta.dirname, '..'),
      env: { ...isolatedChildEnvironment(), PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: childLimitMilliseconds,
      killSignal: 'SIGKILL',
    },
  );
  const failure = error && 'code' in error ? error.code : error?.message;
  return { ended: { failure, signal, status }, stdout, stderr };
};

const endedWith = (status: number) => ({ failure: undefined, signal: null, status });

const drainingInAProcess = {
  'at once': [],
  slowly: [
    'const { stdout } = process;',
    "Object.defineProperty(stdout, 'writableLength', { get: () => 1 });",
    'const write = stdout.write.bind(stdout);',
    "stdout.write = (chunk, done) => (chunk === '' ? setTimeout(done, 50) !== undefined : write(chunk, done));",
  ],
} as const satisfies Record<(typeof drains)[number]['kind'], readonly string[]>;

describe.each(drains)('a process whose stdout drains $kind', ({ kind }) => {
  it('stops every other hold and lets them finish before a failed stop ends it with the error', () => {
    const { ended, stdout } = runInItsOwnProcess([
      "import { writeSync } from 'node:fs';",
      `import { holdTermination } from ${JSON.stringify(terminationSource)};`,
      'const reach = (step) => writeSync(1, `${JSON.stringify(step)}\\n`);',
      'const described = ({ name, message, errors }) => ({ name, message, errors: errors?.map(described) });',
      "process.on('uncaughtExceptionMonitor', (error) => reach({ uncaught: described(error) }));",
      ...drainingInAProcess[kind],
      'const cleaning = holdTermination((signal) => {',
      '  reach(`stopped on ${signal}`);',
      '  setTimeout(() => {',
      "    reach('finished cleaning');",
      '    cleaning.release();',
      '  }, 50);',
      '});',
      'const failing = holdTermination(() => {',
      '  setImmediate(() => failing.release());',
      "  throw new Error('stop failed');",
      '});',
      'setTimeout(() => undefined, 1_000);',
      "process.kill(process.pid, 'SIGINT');",
    ]);

    expect({ ended, reached: stdout.trim().split('\n') }).toEqual({
      ended: endedWith(1),
      reached: [
        'stopped on SIGINT',
        'finished cleaning',
        {
          uncaught: {
            name: 'AggregateError',
            message: 'stopping on SIGINT failed',
            errors: [{ name: 'Error', message: 'stop failed' }],
          },
        },
      ].map((step) => JSON.stringify(step)),
    });
  }, 40_000);
});

describe('a process entry whose run never settles', () => {
  it('exits 13 with one line on stderr once the event loop empties, so a supervisor restarts it instead of reading a clean stop', () => {
    const { ended, stderr } = runInItsOwnProcess([
      `import { runUntilTermination } from ${JSON.stringify(terminationSource)};`,
      'void runUntilTermination(() => new Promise(() => undefined));',
    ]);

    expect({ ended, stderr: stderr.split('\n') }).toEqual({
      ended: endedWith(13),
      stderr: [matching.stringContaining('never settled'), ''],
    });
  }, 40_000);
});
