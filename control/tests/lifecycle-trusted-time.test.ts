import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cause, Effect, Exit } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  isObservedTrustedClockCheckpoint,
  observeTrustedTime,
  readTrustedTime,
  recordedInstant,
  trustedWallClockMilliseconds,
} from '../src/lifecycle/index.js';
import { readTrustedTimeOnContext } from '../src/lifecycle/assembly.js';
import {
  ResourceUnavailable,
  monotonicEpoch,
  type TransactionContext,
  type TrustedClockResource,
} from '../src/resources/index.js';

const sourceFiles = (root: string): string[] => {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      const candidate = path.join(directory, entry);
      if (statSync(candidate).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        visit(candidate);
        continue;
      }
      if (candidate.endsWith('.ts')) found.push(candidate);
    }
  };
  visit(root);
  return found;
};

describe('lifecycle trusted time', () => {
  it('enters clock uncertainty on a one-hour wall-clock rollback and records the uncertain checkpoint', () => {
    const previous = {
      wallClockMilliseconds: 10_000_000,
      monotonicMilliseconds: 5_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
      status: 'trusted' as const,
      lastTrustedWallClockMilliseconds: 10_000_000,
    };

    expect(
      observeTrustedTime({
        previous,
        wallClockMilliseconds: previous.wallClockMilliseconds - 3_600_000,
        monotonicMilliseconds: previous.monotonicMilliseconds + 1_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }),
    ).toEqual({
      wallClockMilliseconds: 6_400_000,
      status: 'clock_uncertain',
      checkpoint: {
        wallClockMilliseconds: previous.wallClockMilliseconds - 3_600_000,
        monotonicMilliseconds: previous.monotonicMilliseconds + 1_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: 10_000_000,
      },
      hostResumed: false,
      timeDrivenAuthorityTransitionsAllowed: false,
      sessionsAndChallengesValid: false,
      uncertainty: 'behind-last-trusted',
      retryAfterMilliseconds: 3_600_000,
    });
  });

  it('accepts a forward wall-clock jump fully accounted for by monotonic progress', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 2_000,
          monotonicEpoch: monotonicEpoch('epoch-one'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 71_000,
        monotonicMilliseconds: 63_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }),
    ).toEqual({
      wallClockMilliseconds: 71_000,
      status: 'trusted',
      checkpoint: {
        wallClockMilliseconds: 71_000,
        monotonicMilliseconds: 63_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 71_000,
      },
      hostResumed: true,
      timeDrivenAuthorityTransitionsAllowed: true,
      sessionsAndChallengesValid: false,
      uncertainty: null,
      retryAfterMilliseconds: 0,
    });
  });

  it('enters clock uncertainty when wall-clock progress exceeds monotonic progress', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 2_000,
          monotonicEpoch: monotonicEpoch('epoch-one'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 21_001,
        monotonicMilliseconds: 12_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }).status,
    ).toBe('clock_uncertain');
  });

  it('enters clock uncertainty when wall time steps back five seconds inside a thirty-second monotonic interval', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 2_000,
          monotonicEpoch: monotonicEpoch('epoch-one'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 35_000,
        monotonicMilliseconds: 32_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }),
    ).toMatchObject({
      status: 'clock_uncertain',
      hostResumed: false,
      sessionsAndChallengesValid: false,
      timeDrivenAuthorityTransitionsAllowed: false,
      checkpoint: { lastTrustedWallClockMilliseconds: 10_000 },
    });
  });

  it('accepts bounded forward clock skew without entering uncertainty', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 2_000,
          monotonicEpoch: monotonicEpoch('epoch-one'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 20_500,
        monotonicMilliseconds: 12_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }).status,
    ).toBe('trusted');
  });

  it('does not report host resume at exactly the sixty-second monotonic boundary', () => {
    const previous = {
      wallClockMilliseconds: 10_000,
      monotonicMilliseconds: 2_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
      status: 'trusted' as const,
      lastTrustedWallClockMilliseconds: 10_000,
    };

    expect(
      observeTrustedTime({
        previous,
        wallClockMilliseconds: 70_000,
        monotonicMilliseconds: 62_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      }).hostResumed,
    ).toBe(false);
  });

  it('keeps sessions valid after matching progress of exactly sixty seconds and ends them one millisecond later', () => {
    const previous = {
      wallClockMilliseconds: 10_000,
      monotonicMilliseconds: 2_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
      status: 'trusted' as const,
      lastTrustedWallClockMilliseconds: 10_000,
    };
    const after = (progress: number) =>
      observeTrustedTime({
        previous,
        wallClockMilliseconds: previous.wallClockMilliseconds + progress,
        monotonicMilliseconds: previous.monotonicMilliseconds + progress,
        monotonicEpoch: monotonicEpoch('epoch-one'),
      });

    expect(after(60_000)).toEqual({
      wallClockMilliseconds: 70_000,
      status: 'trusted',
      checkpoint: {
        wallClockMilliseconds: 70_000,
        monotonicMilliseconds: 62_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 70_000,
      },
      hostResumed: false,
      timeDrivenAuthorityTransitionsAllowed: true,
      sessionsAndChallengesValid: true,
      uncertainty: null,
      retryAfterMilliseconds: 0,
    });
    expect(after(60_001)).toEqual({
      wallClockMilliseconds: 70_001,
      status: 'trusted',
      checkpoint: {
        wallClockMilliseconds: 70_001,
        monotonicMilliseconds: 62_001,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 70_001,
      },
      hostResumed: true,
      timeDrivenAuthorityTransitionsAllowed: true,
      sessionsAndChallengesValid: false,
      uncertainty: null,
      retryAfterMilliseconds: 0,
    });
    expect(trustedWallClockMilliseconds(after(60_001))).toBe(70_001);
  });

  it('starts a new monotonic epoch after restart in clock uncertainty', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 7_200_000,
          monotonicEpoch: monotonicEpoch('old-process'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 11_000,
        monotonicMilliseconds: 100,
        monotonicEpoch: monotonicEpoch('new-process'),
      }),
    ).toEqual({
      wallClockMilliseconds: 11_000,
      status: 'clock_uncertain',
      checkpoint: {
        wallClockMilliseconds: 11_000,
        monotonicMilliseconds: 100,
        monotonicEpoch: monotonicEpoch('new-process'),
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: 10_000,
      },
      hostResumed: false,
      timeDrivenAuthorityTransitionsAllowed: false,
      sessionsAndChallengesValid: false,
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
    });
  });

  it('returns to trusted at the sixty second stability window and not one millisecond earlier', () => {
    const previous = {
      wallClockMilliseconds: 11_000,
      monotonicMilliseconds: 100,
      monotonicEpoch: monotonicEpoch('new-process'),
      status: 'clock_uncertain' as const,
      lastTrustedWallClockMilliseconds: 11_000,
    };
    const beforeWindow = observeTrustedTime({
      previous,
      wallClockMilliseconds: 11_000 + 59_999,
      monotonicMilliseconds: 100 + 59_999,
      monotonicEpoch: monotonicEpoch('new-process'),
    });
    const atWindow = observeTrustedTime({
      previous,
      wallClockMilliseconds: 11_000 + 60_000,
      monotonicMilliseconds: 100 + 60_000,
      monotonicEpoch: monotonicEpoch('new-process'),
    });

    expect(beforeWindow.status).toBe('clock_uncertain');
    expect(beforeWindow.uncertainty).toBe('stabilizing');
    expect(beforeWindow.retryAfterMilliseconds).toBe(1);
    expect(beforeWindow.checkpoint).toMatchObject({
      wallClockMilliseconds: previous.wallClockMilliseconds,
      monotonicMilliseconds: previous.monotonicMilliseconds,
      lastTrustedWallClockMilliseconds: previous.lastTrustedWallClockMilliseconds,
    });
    expect(atWindow).toMatchObject({
      status: 'trusted',
      uncertainty: null,
      hostResumed: false,
      checkpoint: {
        wallClockMilliseconds: 71_000,
        monotonicMilliseconds: 60_100,
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 71_000,
      },
    });
  });

  it('accepts one second of skew at the stability window and re-anchors when skew exceeds that', () => {
    const previous = {
      wallClockMilliseconds: 11_000,
      monotonicMilliseconds: 100,
      monotonicEpoch: monotonicEpoch('new-process'),
      status: 'clock_uncertain' as const,
      lastTrustedWallClockMilliseconds: 11_000,
    };
    const withinTolerance = observeTrustedTime({
      previous,
      wallClockMilliseconds: 11_000 + 61_000,
      monotonicMilliseconds: 100 + 60_000,
      monotonicEpoch: monotonicEpoch('new-process'),
    });
    const beyondTolerance = observeTrustedTime({
      previous,
      wallClockMilliseconds: 11_000 + 61_001,
      monotonicMilliseconds: 100 + 60_000,
      monotonicEpoch: monotonicEpoch('new-process'),
    });

    expect(withinTolerance.status).toBe('trusted');
    expect(withinTolerance.checkpoint.lastTrustedWallClockMilliseconds).toBe(72_000);
    expect(beyondTolerance).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
      checkpoint: {
        wallClockMilliseconds: 72_001,
        monotonicMilliseconds: 60_100,
        lastTrustedWallClockMilliseconds: 11_000,
      },
    });
  });

  it('records the current clock reading for the whole time the clock stays uncertain', () => {
    const rolledBack = observeTrustedTime({
      previous: {
        wallClockMilliseconds: 10_000_000,
        monotonicMilliseconds: 5_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 10_000_000,
      },
      wallClockMilliseconds: 6_400_000,
      monotonicMilliseconds: 6_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });
    const twentyMinutesLater = observeTrustedTime({
      previous: rolledBack.checkpoint,
      wallClockMilliseconds: 7_600_000,
      monotonicMilliseconds: 1_206_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });

    expect(twentyMinutesLater.status).toBe('clock_uncertain');
    expect(recordedInstant(rolledBack)).toBe('1970-01-01T01:46:40.000Z');
    expect(recordedInstant(twentyMinutesLater)).toBe('1970-01-01T02:06:40.000Z');
  });

  it('stays behind the high-water mark after the stability window until wall time catches up', () => {
    const rolledBack = observeTrustedTime({
      previous: {
        wallClockMilliseconds: 10_000_000,
        monotonicMilliseconds: 5_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 10_000_000,
      },
      wallClockMilliseconds: 6_400_000,
      monotonicMilliseconds: 6_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });
    const stillBehind = observeTrustedTime({
      previous: rolledBack.checkpoint,
      wallClockMilliseconds: 6_460_000,
      monotonicMilliseconds: 66_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });
    const corrected = observeTrustedTime({
      previous: rolledBack.checkpoint,
      wallClockMilliseconds: 10_000_000,
      monotonicMilliseconds: 7_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });
    const trustedAgain = observeTrustedTime({
      previous: corrected.checkpoint,
      wallClockMilliseconds: 10_060_000,
      monotonicMilliseconds: 67_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });

    expect(stillBehind).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'behind-last-trusted',
      retryAfterMilliseconds: 3_540_000,
      checkpoint: {
        wallClockMilliseconds: 6_400_000,
        monotonicMilliseconds: 6_000,
        lastTrustedWallClockMilliseconds: 10_000_000,
      },
    });
    expect(corrected).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
      checkpoint: {
        wallClockMilliseconds: 10_000_000,
        monotonicMilliseconds: 7_000,
        lastTrustedWallClockMilliseconds: 10_000_000,
      },
    });
    expect(trustedAgain).toMatchObject({
      status: 'trusted',
      uncertainty: null,
      checkpoint: {
        wallClockMilliseconds: 10_060_000,
        lastTrustedWallClockMilliseconds: 10_060_000,
      },
    });
  });

  it('keeps the previous high-water mark when a forward jump is not matched by monotonic progress', () => {
    const jumped = observeTrustedTime({
      previous: {
        wallClockMilliseconds: 10_000,
        monotonicMilliseconds: 2_000,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 10_000,
      },
      wallClockMilliseconds: 71_000,
      monotonicMilliseconds: 3_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });
    const trusted = observeTrustedTime({
      previous: jumped.checkpoint,
      wallClockMilliseconds: 131_000,
      monotonicMilliseconds: 63_000,
      monotonicEpoch: monotonicEpoch('epoch-one'),
    });

    expect(jumped).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
      checkpoint: {
        wallClockMilliseconds: 71_000,
        monotonicMilliseconds: 3_000,
        lastTrustedWallClockMilliseconds: 10_000,
      },
    });
    expect(trusted).toMatchObject({
      status: 'trusted',
      checkpoint: { lastTrustedWallClockMilliseconds: 131_000 },
    });
  });

  it('reports a restarted clock behind the high-water mark without treating monotonic progress as stability', () => {
    expect(
      observeTrustedTime({
        previous: {
          wallClockMilliseconds: 10_000,
          monotonicMilliseconds: 7_200_000,
          monotonicEpoch: monotonicEpoch('old-process'),
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 10_000,
        },
        wallClockMilliseconds: 9_000,
        monotonicMilliseconds: 100,
        monotonicEpoch: monotonicEpoch('new-process'),
      }),
    ).toMatchObject({
      status: 'clock_uncertain',
      uncertainty: 'behind-last-trusted',
      retryAfterMilliseconds: 60_000,
      hostResumed: false,
      checkpoint: {
        wallClockMilliseconds: 9_000,
        monotonicMilliseconds: 100,
        monotonicEpoch: monotonicEpoch('new-process'),
        lastTrustedWallClockMilliseconds: 10_000,
      },
    });
  });

  const clockReading = (
    readCheckpoint: TrustedClockResource['readCheckpoint'],
  ): TrustedClockResource => ({
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('epoch-one')),
    monotonicNow: () => Effect.succeed(5_000),
    wallClockNow: () => Effect.succeed(10_000_000),
    readCheckpoint,
    withCheckpoint: (observe) => observe(readCheckpoint),
  });

  it('reads clock uncertainty when the checkpoint cannot be read, and lets a defect in the read propagate', async () => {
    const unreadable = await Effect.runPromise(
      readTrustedTime(
        clockReading(() =>
          Effect.fail(
            new ResourceUnavailable({ resource: 'trusted-clock-checkpoint', cause: 'injected' }),
          ),
        ),
      ),
    );
    expect(unreadable).toEqual({
      wallClockMilliseconds: 10_000_000,
      status: 'clock_uncertain',
      checkpoint: {
        wallClockMilliseconds: 0,
        monotonicMilliseconds: 0,
        monotonicEpoch: monotonicEpoch('epoch-one'),
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: 0,
      },
      hostResumed: false,
      timeDrivenAuthorityTransitionsAllowed: false,
      sessionsAndChallengesValid: false,
      uncertainty: 'stabilizing',
      retryAfterMilliseconds: 60_000,
    });
    expect(isObservedTrustedClockCheckpoint(unreadable.checkpoint)).toBe(false);
    expect(trustedWallClockMilliseconds(unreadable)).toBeNull();

    const defect = new Error('defect while reading the checkpoint');
    const exit = await Effect.runPromiseExit(
      readTrustedTime(clockReading(() => Effect.die(defect))),
    );
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
  });

  it('observes the clock once for each transaction, however often the transaction reads it', async () => {
    let wallClockMilliseconds = 1_000;
    const clock = {
      monotonicEpoch: () => Effect.succeed(monotonicEpoch('one-reading')),
      monotonicNow: () => Effect.sync(() => wallClockMilliseconds),
      wallClockNow: () => Effect.sync(() => (wallClockMilliseconds += 1)),
    };
    const read = async (context: TransactionContext) =>
      recordedInstant(
        await Effect.runPromise(
          readTrustedTimeOnContext(context, { clock, access: { queryRows: () => [] } }),
        ),
      );
    const first = {} as TransactionContext;
    const second = {} as TransactionContext;

    expect(await read(first)).toBe('1970-01-01T00:00:01.001Z');
    expect(await read(first)).toBe('1970-01-01T00:00:01.001Z');
    expect(await read(second)).toBe('1970-01-01T00:00:01.002Z');
  });

  it('asserts or guards an observed checkpoint only inside the lifecycle owner', () => {
    const assertion = ['as', 'ObservedTrustedClockCheckpoint'].join(' ');
    const guard = ['is', 'ObservedTrustedClockCheckpoint'].join(' ');
    const roots = [
      path.resolve('src'),
      path.resolve('tests'),
      path.resolve('../apps/local-runtime/src'),
      path.resolve('../apps/local-runtime/tests'),
    ];
    const matches = roots.flatMap((root) =>
      sourceFiles(root).flatMap((file) => {
        const source = readFileSync(file, 'utf8');
        return [
          ...(source.includes(assertion) ? [[file, assertion] as const] : []),
          ...(source.includes(guard) ? [[file, guard] as const] : []),
        ];
      }),
    );
    expect(matches.filter(([, needle]) => needle === assertion).map(([file]) => file)).toEqual([]);
    expect(matches.filter(([, needle]) => needle === guard).map(([file]) => file)).toEqual([
      path.resolve('src/lifecycle/index.ts'),
    ]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'refuses malformed current clock readings: %s',
    (value) => {
      expect(() =>
        observeTrustedTime({
          previous: null,
          wallClockMilliseconds: value,
          monotonicMilliseconds: 0,
          monotonicEpoch: monotonicEpoch('epoch-one'),
        }),
      ).toThrow(TypeError);
    },
  );
});

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compileFailDirectory = 'tests/fixtures/trusted-time-compile-fail';

describe('trusted time states the compiler refuses', () => {
  let compilerStatus: number | null = null;
  let compilerOutput = '';
  const diagnosticsIn = (fixture: string): string =>
    compilerOutput
      .split(/\n(?=\S)/)
      .filter((diagnostic) => diagnostic.startsWith(`${compileFailDirectory}/${fixture}(`))
      .join('\n');

  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        path.resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        path.resolve(packageRoot, compileFailDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 60_000 },
    );
    if (result.error !== undefined) throw result.error;
    compilerStatus = result.status;
    compilerOutput = result.stdout;
  }, 65_000);

  it.each([
    {
      fixture: 'uncertain-clock-permits-transitions.ts',
      diagnostic: "Types of property 'timeDrivenAuthorityTransitionsAllowed' are incompatible.",
    },
    {
      fixture: 'uncertainty-without-reason.ts',
      diagnostic: "Types of property 'uncertainty' are incompatible.",
    },
    {
      fixture: 'valid-sessions-after-resume.ts',
      diagnostic: "Types of property 'sessionsAndChallengesValid' are incompatible.",
    },
    {
      fixture: 'trusted-time-with-uncertain-checkpoint.ts',
      diagnostic: `Type '"clock_uncertain"' is not assignable to type '"trusted"'.`,
    },
    {
      fixture: 'uncertain-time-with-trusted-checkpoint.ts',
      diagnostic: `Type '"trusted"' is not assignable to type '"clock_uncertain"'.`,
    },
    {
      fixture: 'write-failed-read-fallback.ts',
      diagnostic: "Property '[observedTrustedClockCheckpointBrand]' is missing",
    },
    {
      fixture: 'seal-outside-owner.ts',
      diagnostic: `lifecycle/index.js"' has no exported member named 'observedTrustedClockCheckpoint'.`,
    },
    {
      fixture: 'seal-outside-owner.ts',
      diagnostic: `resources/index.js"' has no exported member named 'observedTrustedClockCheckpoint'.`,
    },
  ])('refuses $fixture', ({ fixture, diagnostic }) => {
    expect(compilerStatus).not.toBe(0);
    expect(diagnosticsIn(fixture)).toContain(diagnostic);
  });

  it('accepts continuous trusted time, a trusted resume, uncertainty with a reason, the failed-read fallback and a write of an observed checkpoint', () => {
    expect(compilerOutput).toContain(compileFailDirectory);
    expect(diagnosticsIn('valid-trusted-time.ts')).toBe('');
  });
});
