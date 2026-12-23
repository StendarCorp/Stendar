import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Clock, type Duration, Effect, Exit, Fiber, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireLane } from '../../../../tests/applicability.js';
import { interruptedBefore, type StepSource } from '../../../../tests/between-steps.js';
import { acquireSqliteStateDirectoryOccupancy } from '../../src/adapters/sqlite-state-occupancy.js';

const directories: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true });
});

const steps: readonly StepSource[] = [
  { owner: fs, methods: ['existsSync', 'mkdirSync', 'lstatSync', 'chmodSync', 'statSync'] },
  { owner: Database.prototype, methods: ['pragma', 'exec', 'prepare', 'close'] },
];

const exclusively = (file: string): Database.Database | undefined => {
  const database = new Database(file);
  try {
    database.pragma('busy_timeout = 0');
    database.exec('BEGIN EXCLUSIVE');
    return database;
  } catch {
    database.close();
    return undefined;
  }
};

const isHeld = (file: string): boolean => {
  const taken = exclusively(file);
  taken?.close();
  return taken === undefined;
};

const removed = (file: string): void => {
  fs.rmSync(file, { force: true });
};

const replaced = (file: string): void => {
  if (!fs.existsSync(file)) return;
  fs.writeFileSync(`${file}.new`, '');
  fs.renameSync(`${file}.new`, file);
};

const daemonOn = async () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-occupancy-'));
  directories.push(stateDirectory);
  const clock = Effect.runSync(Effect.scoped(TestClock.make()));
  const scope = Effect.runSync(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return {
    file: path.join(stateDirectory, 'occupancy.sqlite'),
    start: () =>
      Effect.runPromiseExit(
        acquireSqliteStateDirectoryOccupancy({ stateDirectory, busyTimeoutMs: 0 }).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.provideService(Clock.Clock, clock),
        ),
      ),
    oneSecond: () => Effect.runPromise(clock.adjust('1 second')),
    pass: (time: Duration.Input) => Effect.runPromise(clock.adjust(time)),
  };
};

const atEveryStep = async (
  attempt: (step: number) => Promise<{ readonly step: string | undefined; readonly held: boolean }>,
): Promise<readonly string[]> => {
  const lost: string[] = [];
  for (let step = 1; ; step += 1) {
    const found = await attempt(step);
    if (found.step === undefined) {
      expect(step).toBeGreaterThan(10);
      return lost;
    }
    if (!found.held) lost.push(found.step);
  }
};

describe('the daemon lock while its file changes between two steps of the daemon', () => {
  it.each([
    ['removed', removed],
    ['replaced', replaced],
  ])('is held at the path after a start in which the file was %s', async (_label, change) => {
    const lost = await atEveryStep(async (step) => {
      const daemon = await daemonOn();
      const started = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          change(daemon.file);
        },
        work: daemon.start,
      });
      await daemon.oneSecond();
      return {
        step: started.step,
        held: Exit.isFailure(started.outcome) || isHeld(daemon.file),
      };
    });

    expect(lost).toEqual([]);
  });

  it.each([
    ['removed', removed],
    ['replaced', replaced],
  ])(
    'is held at the path again when the file is %s while the daemon takes it back',
    async (_label, change) => {
      const lost = await atEveryStep(async (step) => {
        const daemon = await daemonOn();
        expect(Exit.isSuccess(await daemon.start())).toBe(true);
        removed(daemon.file);
        const relocked = await interruptedBefore({
          step,
          sources: steps,
          interrupt: () => {
            change(daemon.file);
          },
          work: daemon.oneSecond,
        });
        await daemon.oneSecond();
        return { step: relocked.step, held: isHeld(daemon.file) };
      });

      expect(lost).toEqual([]);
    },
  );

  it('is never held by two daemons, whichever step of the first one the second one starts at', async () => {
    const both = await atEveryStep(async (step) => {
      const daemon = await daemonOn();
      let second: Database.Database | undefined;
      const started = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          second = exclusively(daemon.file);
        },
        work: daemon.start,
      });
      const alone = Exit.isFailure(started.outcome) || second === undefined;
      second?.close();
      return { step: started.step, held: alone };
    });

    expect(both).toEqual([]);
  });
});

describe('a daemon whose lock file changes for good', () => {
  const lockedBySomeoneElse = (file: string): void => {
    replaced(file);
    const other = exclusively(file);
    if (other === undefined) throw new Error('the new file is locked already');
    cleanups.push(() => {
      other.close();
    });
  };

  const changes: readonly (readonly [string, (file: string) => void])[] = [
    ['another process locks the file that replaced it', lockedBySomeoneElse],
    [
      'it becomes a link',
      (file) => {
        fs.renameSync(file, `${file}.moved`);
        fs.symlinkSync(`${file}.moved`, file);
      },
    ],
    [
      'a directory takes its place',
      (file) => {
        fs.rmSync(file);
        fs.mkdirSync(file);
      },
    ],
    [
      'its directory goes away',
      (file) => {
        const directory = path.dirname(file);
        fs.renameSync(directory, `${directory}-moved`);
        directories.push(`${directory}-moved`);
        cleanups.push(() => {
          fs.mkdirSync(directory, { recursive: true });
        });
      },
    ],
    [
      'another directory takes the place of its directory',
      (file) => {
        const directory = path.dirname(file);
        fs.renameSync(directory, `${directory}-moved`);
        directories.push(`${directory}-moved`);
        fs.mkdirSync(directory, { mode: 0o700 });
      },
    ],
  ];

  const running = async () => {
    const daemon = await daemonOn();
    const started = await daemon.start();
    if (!Exit.isSuccess(started)) throw new Error('the daemon did not start');
    const occupancy = started.value;
    await daemon.pass('1 millis');
    let lost: unknown;
    const watching = Effect.runFork(
      occupancy.lost.pipe(
        Effect.catch((cause) =>
          Effect.sync(() => {
            lost = cause;
          }),
        ),
      ),
    );
    cleanups.push(() => Effect.runPromise(Fiber.interrupt(watching)));
    return { ...daemon, occupancy, lost: () => lost };
  };

  it.each(changes)(
    'learns that it lost its lock within a second once %s',
    async (_label, change) => {
      const daemon = await running();
      expect(daemon.occupancy.isHeld()).toBe(true);

      change(daemon.file);
      expect(daemon.occupancy.isHeld()).toBe(false);
      await daemon.oneSecond();

      await expect
        .poll(daemon.lost)
        .toMatchObject({ _tag: 'OccupancyLost', stateDirectory: path.dirname(daemon.file) });
      expect(daemon.occupancy.isHeld()).toBe(false);
    },
  );

  it('never holds a file in a directory that takes the place of its own, whichever step it is at', async () => {
    const missed = await atEveryStep(async (step) => {
      const daemon = await running();
      const directory = path.dirname(daemon.file);
      removed(daemon.file);
      const retaken = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          fs.renameSync(directory, `${directory}-moved`);
          fs.mkdirSync(directory, { mode: 0o700 });
          directories.push(`${directory}-moved`);
        },
        work: daemon.oneSecond,
      });
      await daemon.oneSecond();
      await daemon.oneSecond();
      return {
        step: retaken.step,
        held: daemon.lost() !== undefined && !isHeld(daemon.file),
      };
    });

    expect(missed).toEqual([]);
  });

  it('keeps one handle on its lock after each time its file is replaced', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the open files of a process are listed in /proc',
    });
    const daemon = await running();
    const handles = () =>
      fs.readdirSync('/proc/self/fd').filter((entry) => {
        try {
          return fs.readlinkSync(`/proc/self/fd/${entry}`).startsWith(daemon.file);
        } catch {
          return false;
        }
      }).length;
    const before = handles();

    for (let time = 0; time < 3; time += 1) {
      replaced(daemon.file);
      await daemon.oneSecond();
      expect(daemon.occupancy.isHeld()).toBe(true);
    }

    expect(handles()).toBe(before);
    expect(daemon.lost()).toBeUndefined();
  });

  it('makes no file in a directory that took the place of its own', async () => {
    const daemon = await running();
    const directory = path.dirname(daemon.file);
    fs.renameSync(directory, `${directory}-moved`);
    directories.push(`${directory}-moved`);
    fs.mkdirSync(directory, { mode: 0o700 });

    await daemon.oneSecond();

    await expect.poll(daemon.lost).toMatchObject({ _tag: 'OccupancyLost' });
    expect(fs.readdirSync(directory)).toEqual([]);
  });

  it('keeps its lock while its directory cannot be looked into', async () => {
    const daemon = await running();
    const refused = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation(() => {
      throw refused;
    });
    cleanups.push(() => {
      spy.mockRestore();
    });

    await daemon.oneSecond();
    await daemon.oneSecond();
    spy.mockRestore();

    expect(daemon.lost()).toBeUndefined();
    expect(daemon.occupancy.isHeld()).toBe(true);
    replaced(daemon.file);
    await daemon.oneSecond();
    expect(isHeld(daemon.file)).toBe(true);
  });

  it('keeps its lock when the other process lets the new file go before the last try', async () => {
    const daemon = await running();
    replaced(daemon.file);
    const other = exclusively(daemon.file);
    await daemon.pass('700 millis');
    expect(daemon.occupancy.isHeld()).toBe(false);

    other?.close();
    await daemon.oneSecond();

    expect(daemon.lost()).toBeUndefined();
    expect(daemon.occupancy.isHeld()).toBe(true);
    expect(isHeld(daemon.file)).toBe(true);
  });
});
