import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Clock, Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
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
