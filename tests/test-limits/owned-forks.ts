import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { TestUserConfig } from 'vitest/config';
import {
  ForksPoolWorker,
  type PoolOptions,
  type TestProject,
  type WorkerRequest,
} from 'vitest/node';
import { testProcessVariable } from '../test-clock-option.ts';
import {
  endLeftovers,
  linuxProcesses,
  programsWithoutMarker,
  stillRunning,
  type Program,
} from './leftovers.ts';
import {
  monotonicMilliseconds,
  newProgressFile,
  readProgress,
  removeProgress,
  type TestProgress,
} from './progress.ts';

export interface OwnedForksTiming {
  readonly quietMilliseconds: number;
  readonly marginMilliseconds: number;
  readonly cleanupMilliseconds: number;
}

type PoolRunnerInitializer = Exclude<NonNullable<TestUserConfig['pool']>, string>;

export const ownedForksName = 'stendar-owned-forks';

const defaultTiming: OwnedForksTiming = {
  quietMilliseconds: 300_000,
  marginMilliseconds: 10_000,
  cleanupMilliseconds: 5_000,
};

const checkMilliseconds = 500;
const cleanupPauseMilliseconds = 50;
const runner = fileURLToPath(new URL('runner.ts', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

const annotated = (text: string): string =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

const names = (programs: readonly Program[]): string =>
  programs.map(({ name, pid }) => `${name} (${String(pid)})`).join(', ');

class OwnedFork extends ForksPoolWorker {
  override readonly name = ownedForksName;
  readonly #project: PoolOptions['project'];
  readonly #timing: OwnedForksTiming;
  readonly #marker: string;
  #files: readonly string[] = [];
  #progress: TestProgress | undefined;
  #watchedSince = 0;
  #checkedAt = 0;
  #watch: NodeJS.Timeout | undefined;
  #fail: ((error: Error) => void) | undefined;
  #withoutMarker: readonly Program[] | undefined;

  constructor(options: PoolOptions, timing: OwnedForksTiming) {
    const marker = newProgressFile();
    super({ ...options, env: { ...options.env, [testProcessVariable]: marker } });
    this.#project = options.project;
    this.#timing = timing;
    this.#marker = marker;
  }

  override on(event: string, callback: (argument: unknown) => void): void {
    if (event === 'error') this.#fail = callback;
    super.on(event, callback);
  }

  override send(message: WorkerRequest): void {
    if (message.type === 'run' || message.type === 'collect') {
      this.#files = message.context.files.map(({ filepath }) =>
        path.relative(repositoryRoot, filepath),
      );
    }
    super.send(message);
  }

  override async start(): Promise<void> {
    await super.start();
    this.#watchedSince = monotonicMilliseconds();
    this.#checkedAt = this.#watchedSince;
    this.#watch = setInterval(() => {
      this.#check();
    }, checkMilliseconds).unref();
  }

  override async stop(): Promise<void> {
    clearInterval(this.#watch);
    try {
      const stopped = super.stop();
      if (this.#withoutMarker === undefined) await stopped;
      else {
        await Promise.race([
          stopped,
          pause(this.#timing.cleanupMilliseconds, undefined, { ref: false }),
        ]);
        await this.#reportLeftovers(this.#withoutMarker);
      }
    } finally {
      removeProgress(this.#marker);
    }
  }

  get #file(): string {
    return this.#files.length === 0 ? 'a file that Vitest did not name' : this.#files.join(', ');
  }

  #check(): void {
    const { quietMilliseconds, marginMilliseconds } = this.#timing;
    const now = monotonicMilliseconds();
    if (now - this.#checkedAt > marginMilliseconds) this.#watchedSince = now;
    this.#checkedAt = now;
    this.#progress = readProgress(this.#marker) ?? this.#progress;
    const progress = this.#progress;
    if (progress?.debugged === true) return;
    const quietEnd = Math.max(this.#watchedSince, progress?.at ?? 0) + quietMilliseconds;
    const limitsEnd = progress?.limitsEnd ?? 0;
    if (now <= Math.max(quietEnd, limitsEnd) + marginMilliseconds) return;
    clearInterval(this.#watch);
    const table = linuxProcesses();
    this.#withoutMarker =
      table === undefined ? [] : programsWithoutMarker(table, this.#marker, process.pid);
    const tests = (progress?.tests ?? []).map((name) => JSON.stringify(name)).join(' or ');
    const doing = tests === '' ? 'loading the file, or work outside its tests,' : tests;
    const past = [
      ...(tests !== '' && limitsEnd > 0 ? ['went on past its own time limit'] : []),
      ...(limitsEnd > quietEnd
        ? []
        : [`made no progress for ${String(quietMilliseconds / 1_000)} s`]),
    ].join(' and ');
    this.#stopWith(
      `${this.#file}: ${doing} ${past}, so its process was stopped from outside. The rest of the file did not run.`,
    );
  }

  #stopWith(message: string): void {
    if (process.env.GITHUB_ACTIONS === 'true') {
      this.#log(
        `::error file=${this.#files[0] ?? ''},title=Test stopped from outside::${annotated(message)}`,
      );
    }
    const error = new Error(message);
    error.stack = `Error: ${message}`;
    if (this.#fail === undefined) throw error;
    process.nextTick(this.#fail, error);
  }

  async #reportLeftovers(withoutMarker: readonly Program[]): Promise<void> {
    const table = linuxProcesses();
    if (table === undefined) {
      this.#log(
        `${this.#file}: programs it had started may still run. This system has no /proc to find them in.`,
      );
      return;
    }
    const { ended, remaining } = await endLeftovers(table, this.#marker, {
      cleanupMilliseconds: this.#timing.cleanupMilliseconds,
      now: monotonicMilliseconds,
      pause: () => pause(cleanupPauseMilliseconds),
    });
    const untouched = stillRunning(table, withoutMarker);
    this.#log(
      [
        `${this.#file}: programs it had started that are gone now: ${ended.length === 0 ? 'none' : names(ended)}.`,
        ...(remaining.length === 0 ? [] : [`Still running: ${names(remaining)}.`]),
        ...(untouched.length === 0
          ? []
          : [
              `Not confirmed as its own, so left alone: ${names(untouched)}. They started with a cleaned environment.`,
            ]),
      ].join(' '),
    );
  }

  #log(message: string): void {
    this.#project.vitest.logger.log(`\n${message}`);
  }
}

export const ownedTestProcessProblem = (
  project: {
    readonly pool: string;
    readonly runner?: string | undefined;
  },
  run: {
    readonly dangerouslyIgnoreUnhandledErrors?: boolean;
    readonly onUnhandledError?: unknown;
  } = {},
): string | undefined => {
  if (project.pool !== ownedForksName) {
    return `This Vitest project runs its tests in the ${project.pool} pool. Set test.pool to ownedForks() from tests/test-limits/owned-forks.ts, which starts a process of its own for each test file, gives it the test clock, and stops it when a test blocks it.`;
  }
  if (project.runner !== undefined && project.runner !== runner) {
    return 'This Vitest project sets test.runner, which replaces the runner that reports the progress of each test file, so a healthy test with a long limit would be stopped early. Remove test.runner.';
  }
  if (run.dangerouslyIgnoreUnhandledErrors === true || run.onUnhandledError !== undefined) {
    return 'This Vitest run can ignore unhandled errors, which is how a test file that was stopped from outside fails the run. Remove dangerouslyIgnoreUnhandledErrors and onUnhandledError.';
  }
  return undefined;
};

export const prepareOwnedForks = (project: Pick<TestProject, 'config' | 'vitest'>): void => {
  const problem = ownedTestProcessProblem(project.config, project.vitest.config);
  if (problem !== undefined) throw new Error(problem);
  project.config.runner = runner;
};

export const ownedForks = (timing: OwnedForksTiming = defaultTiming): PoolRunnerInitializer => ({
  name: ownedForksName,
  createPoolWorker: (options) => new OwnedFork(options, timing),
});
