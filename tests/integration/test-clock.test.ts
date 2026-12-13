import { spawnSync } from 'node:child_process';
import { Clock, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { buildComposedDaemonChildEnv } from '../../interfaces/cli/src/integration/child-env.ts';
import {
  anchorTestClock,
  systemNow,
  testClockAnchor,
  testClockOffset,
  testClockOffsetVariable,
  testClockOption,
} from '../test-clock.ts';

const dayMilliseconds = 86_400_000;

const anchoredYear = new Date(testClockAnchor).getUTCFullYear();

const grandchildYear = [
  "const { spawnSync } = require('node:child_process');",
  "const grandchild = spawnSync(process.execPath, ['-e', 'console.log(new Date().getUTCFullYear())'], { env: {}, encoding: 'utf8' });",
  'console.log(`${String(new Date().getUTCFullYear())} ${grandchild.stdout.trim()}`);',
].join('\n');

describe('the test clock every test process runs on', () => {
  it('moves Date.now, new Date() and the Effect clock to the anchor while keeping real elapsed time', () => {
    const offset = testClockOffset();
    expect(offset).toBeTypeOf('number');
    const before = systemNow();
    const shifted = [
      Date.now(),
      Date.parse(new Date().toISOString()),
      Effect.runSync(Clock.currentTimeMillis),
    ];
    const after = systemNow();
    for (const reading of shifted) {
      expect(reading).toBeGreaterThanOrEqual(before + (offset ?? 0));
      expect(reading).toBeLessThanOrEqual(after + (offset ?? 0));
      expect(reading).toBeGreaterThanOrEqual(testClockAnchor);
    }
  });

  it('leaves dates built from explicit values exactly as the system builds them', () => {
    expect(new Date(0).toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(new Date('2027-01-01T00:00:00.000Z').getTime()).toBe(Date.UTC(2027, 0, 1));
    expect(Date.parse('2030-05-06T07:08:09.000Z')).toBe(Date.UTC(2030, 4, 6, 7, 8, 9));
    expect(new Date(2031, 1, 2)).toBeInstanceOf(Date);
  });

  it('lets a test that replaces Date.now control what Date.now returns', () => {
    vi.spyOn(Date, 'now').mockReturnValue(5);
    expect(Date.now()).toBe(5);
  });

  it('makes every calendar date before the anchor, January 1 2027 included, already past for code under test', () => {
    expect(Date.parse('2027-01-01T00:00:00.000Z')).toBeLessThan(Date.now());
    expect(new Date(systemNow() + 365 * dayMilliseconds).getTime()).toBeLessThan(Date.now());
    expect(new Date(Date.now() + dayMilliseconds).getTime()).toBeGreaterThan(Date.now());
  });

  it('reaches a child started with the daemon environment the CLI builds and its own child started with an empty environment', () => {
    const run = spawnSync(process.execPath, ['-e', grandchildYear], {
      env: buildComposedDaemonChildEnv(process.env),
      encoding: 'utf8',
    });
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe(`${String(anchoredYear)} ${String(anchoredYear)}`);
  });

  it('anchors a nested run to the same offset with a single clock option, whatever the parent run already set', () => {
    const env: NodeJS.ProcessEnv = {
      NODE_OPTIONS: `--max-old-space-size=4096 ${testClockOption}`,
      [testClockOffsetVariable]: '1',
    };
    const restore = anchorTestClock(env);
    expect(env.NODE_OPTIONS).toBe(`--max-old-space-size=4096 ${testClockOption}`);
    expect(env[testClockOffsetVariable]).toBe(String(testClockOffset()));
    restore();
    expect(env).toEqual({
      NODE_OPTIONS: `--max-old-space-size=4096 ${testClockOption}`,
      [testClockOffsetVariable]: '1',
    });
  });

  it('hides its own settings from the environment of every process it runs in', () => {
    expect(process.env.NODE_OPTIONS ?? '').not.toContain(testClockOption);
    expect(process.env[testClockOffsetVariable]).toBeUndefined();
  });
});
