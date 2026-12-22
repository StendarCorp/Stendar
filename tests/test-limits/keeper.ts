import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import {
  endNewestChild,
  endWithEverythingItStarted,
  isChildOfThisProcess,
  isWaiting,
} from './process-tree.ts';
import { monotonicMilliseconds, parseTestLimitRecord, type TestLimitRecord } from './record.ts';

export interface TestLimitTiming {
  readonly graceMilliseconds: number;
  readonly unlimitedWorkMilliseconds: number;
}

interface Overrun {
  readonly change: number;
  readonly since: number;
  readonly endedProgram?: string;
}

const defaultTiming: TestLimitTiming = {
  graceMilliseconds: 10_000,
  unlimitedWorkMilliseconds: 300_000,
};

const checkMilliseconds = 250;
const runner = fileURLToPath(new URL('runner.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

export const testLimitProjectProblem = (
  config: { readonly runner?: string | undefined },
  run: {
    readonly dangerouslyIgnoreUnhandledErrors?: boolean;
    readonly onUnhandledError?: unknown;
  },
): string | undefined => {
  if (config.runner !== undefined && config.runner !== runner) {
    return 'This Vitest project sets test.runner, which replaces the runner that tells the main process about each time limit, so a test that blocks its process would run until the job is cancelled. Remove test.runner.';
  }
  if (run.dangerouslyIgnoreUnhandledErrors === true || run.onUnhandledError !== undefined) {
    return 'This Vitest run can ignore unhandled errors, which is how a test file that was ended from outside fails the run. Remove dangerouslyIgnoreUnhandledErrors and onUnhandledError.';
  }
  return undefined;
};

const seconds = (milliseconds: number): string => `${String(milliseconds / 1_000)} s`;

const annotated = (text: string): string =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

const describeWork = ({ tests, limitMilliseconds }: TestLimitRecord): string => {
  const names = tests.map((name) => JSON.stringify(name)).join(' or ');
  if (limitMilliseconds === undefined) {
    return `${names === '' ? 'loading or finishing the file' : `work around ${names}`} went on past the limit for work that has none of its own, `;
  }
  return `${names === '' ? 'a hook outside its tests' : names} went on past its own limit of `;
};

export const keepTestLimits = (
  project: Pick<TestProject, 'config' | 'provide' | 'vitest'>,
  { graceMilliseconds, unlimitedWorkMilliseconds }: TestLimitTiming = defaultTiming,
): (() => void) => {
  const problem = testLimitProjectProblem(project.config, project.vitest.config);
  if (problem !== undefined) throw new Error(problem);
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-test-limits-')));
  const overruns = new Map<string, Overrun>();
  project.provide('testLimits', { directory, unlimitedWorkMilliseconds });
  project.config.runner = runner;

  const fail = (record: TestLimitRecord, outcome: string): void => {
    const file = path.relative(repositoryRoot, record.file);
    const limit = seconds(record.limitMilliseconds ?? unlimitedWorkMilliseconds);
    const message = `${file}: ${describeWork(record)}${limit}, so it was stopped from outside. ${outcome}`;
    const error = new Error(message);
    error.stack = `Error: ${message}`;
    project.vitest.state.catchError(error, 'Test Stopped From Outside');
    if (process.env.GITHUB_ACTIONS === 'true') {
      project.vitest.logger.log(
        `\n::error file=${file},title=Test stopped from outside::${annotated(message)}`,
      );
    }
  };

  const check = (entry: string): void => {
    const file = path.join(directory, entry);
    const record = parseTestLimitRecord(readFileSync(file, 'utf8'));
    if (!isChildOfThisProcess(record)) {
      overruns.delete(entry);
      rmSync(file, { force: true });
      return;
    }
    const now = monotonicMilliseconds();
    if (now <= record.deadline) {
      overruns.delete(entry);
      return;
    }
    const overrun = overruns.get(entry);
    if (overrun?.change !== record.change) {
      overruns.set(entry, { change: record.change, since: now });
      return;
    }
    if (now - overrun.since < graceMilliseconds) return;
    if (overrun.endedProgram === undefined && isWaiting(record)) {
      const endedProgram = endNewestChild(record);
      if (endedProgram !== undefined) {
        fail(
          record,
          `It was waiting, and the last program it had started, ${endedProgram}, was ended so that it could go on.`,
        );
        overruns.set(entry, { change: record.change, since: now, endedProgram });
        return;
      }
    }
    const others = endWithEverythingItStarted(record);
    fail(
      record,
      `${overrun.endedProgram === undefined ? 'It was not waiting for a program' : `It stayed blocked after ${overrun.endedProgram} was ended`}, so its process was ended${others === 0 ? '' : ` with the ${String(others)} other processes it had started`}. The rest of the file did not run.`,
    );
  };

  const timer = setInterval(() => {
    for (const entry of readdirSync(directory)) {
      if (!entry.endsWith('.next')) check(entry);
    }
  }, checkMilliseconds).unref();

  return () => {
    clearInterval(timer);
    rmSync(directory, { recursive: true, force: true });
  };
};
