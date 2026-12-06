import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { jobTimeVerdict, startVariable } from '../../scripts/ci/job-time-budget.ts';
import { isolatedChildEnvironment } from '../isolated-home.js';

const script = resolve(process.cwd(), 'scripts/ci/job-time-budget.ts');
const startedAtSeconds = 1_700_000_000;

const runBudget = (startedAt: string | undefined, limit: string) =>
  spawnSync(process.execPath, [script, limit], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      ...(startedAt === undefined ? {} : { [startVariable]: startedAt }),
    },
  });

describe('CI job time budget', () => {
  it('passes a job that used exactly 80% of its limit', () => {
    expect(
      jobTimeVerdict({
        startedAtSeconds,
        nowSeconds: startedAtSeconds + 48 * 60,
        limitMinutes: 60,
      }),
    ).toEqual({ withinBudget: true, message: 'This job used 48.0 of its 60-minute limit.' });
  });

  it('fails a job that used more than 80% of its limit, before GitHub cancels it', () => {
    expect(
      jobTimeVerdict({
        startedAtSeconds,
        nowSeconds: startedAtSeconds + 49 * 60,
        limitMinutes: 60,
      }),
    ).toEqual({
      withinBudget: false,
      message:
        '::error::This job used 49.0 of its 60-minute limit, more than 80%. Split or shorten it before GitHub cancels it at the limit.',
    });
  });

  it('exits 1 from the command line when the recorded start is past the budget', () => {
    const run = runBudget(String(Math.floor(Date.now() / 1000) - 25 * 60), '30');

    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/^::error::This job used 25\.\d of its 30-minute limit/u);
  });

  it('exits 0 from the command line for a job that just started', () => {
    expect(
      execFileSync(process.execPath, [script, '30'], {
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          [startVariable]: String(Math.floor(Date.now() / 1000)),
        },
      }),
    ).toMatch(/^This job used 0\.\d of its 30-minute limit\.\n$/u);
  });

  it('refuses to pass a job whose clock was never started', () => {
    const run = runBudget(undefined, '30');

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(`${startVariable} must be a positive whole number`);
  });
});
