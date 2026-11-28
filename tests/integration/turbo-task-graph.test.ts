import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(process.cwd());
const MISSING_SCRIPT = '<NONEXISTENT>';
const WORKSPACE_BUILD_INVOCATION = /\b(?:pnpm|turbo)\b[^&|;]*\bbuild\b(?![:\w-])/;

const TEST_TASKS: readonly string[] = ['test', 'test:integration'];
const DAY_MS = 24 * 60 * 60 * 1000;

type PlannedTask = {
  readonly taskId: string;
  readonly task: string;
  readonly package: string;
  readonly command: string;
  readonly dependencies: readonly string[];
  readonly forwardedVariables: readonly string[];
  readonly cacheable: boolean;
};

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? Object.entries(value).find(([name]) => name === key)?.[1]
    : undefined;
}

function at(value: unknown, path: readonly string[]): unknown {
  return path.reduce<unknown>((current, key) => member(current, key), value);
}

function requiredString(value: unknown, source: string): string {
  if (typeof value !== 'string') throw new Error(`${source} must be a string`);
  return value;
}

function stringList(value: unknown, source: string): readonly string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === 'string')
  ) {
    throw new Error(`${source} must be a list of strings`);
  }
  return value;
}

function forwardedVariables(task: unknown, taskId: string): readonly string[] {
  return ['configured', 'inferred', 'passthrough'].flatMap((list) => {
    const entries = at(task, ['environmentVariables', list]);
    return entries === null
      ? []
      : stringList(entries, `${taskId} environmentVariables.${list}`).map((entry) =>
          entry.replace(/=.*$/s, ''),
        );
  });
}

function plannedTasks(
  tasks: readonly string[] = ['build', 'typecheck', 'test'],
  environment: NodeJS.ProcessEnv = process.env,
): readonly PlannedTask[] {
  const plan: unknown = JSON.parse(
    execFileSync('corepack', ['pnpm', 'exec', 'turbo', 'run', ...tasks, '--dry=json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: environment,
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
  const planned = at(plan, ['tasks']);
  if (!Array.isArray(planned)) throw new Error('turbo --dry=json must report a tasks list');
  return planned
    .map((task: unknown): PlannedTask => {
      const taskId = requiredString(at(task, ['taskId']), 'turbo task id');
      const cacheable = at(task, ['resolvedTaskDefinition', 'cache']);
      if (typeof cacheable !== 'boolean') throw new Error(`${taskId} cache must be a boolean`);
      return {
        taskId,
        task: requiredString(at(task, ['task']), `${taskId} task`),
        package: requiredString(at(task, ['package']), `${taskId} package`),
        command: requiredString(at(task, ['command']), `${taskId} command`),
        dependencies: stringList(at(task, ['dependencies']), `${taskId} dependencies`),
        forwardedVariables: forwardedVariables(task, taskId),
        cacheable,
      };
    })
    .filter((task) => task.command !== MISSING_SCRIPT);
}

function ciWorkflow(): unknown {
  return load(readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8'));
}

const TEST_TASK_OF_JOB: readonly (readonly [string, string])[] = [
  ['pull-request-unit-tests', 'test'],
  ['build-test', 'test'],
  ['integration-test', 'test:integration'],
];

function jobVariables(jobName: string): readonly string[] {
  const environment = at(ciWorkflow(), ['jobs', jobName, 'env']);
  if (typeof environment !== 'object' || environment === null) {
    throw new Error(`.github/workflows/ci.yml must define jobs.${jobName}.env as a mapping`);
  }
  return Object.keys(environment);
}

function buildWorkspaceStepEnvironment(jobName: string): NodeJS.ProcessEnv {
  const steps = at(ciWorkflow(), ['jobs', jobName, 'steps']);
  if (!Array.isArray(steps)) throw new Error(`jobs.${jobName}.steps must be a list`);
  const step: unknown = steps.find((entry) => at(entry, ['name']) === 'Build workspace');
  if (step === undefined) throw new Error(`jobs.${jobName} must define a Build workspace step`);
  const environment = at(step, ['env']) ?? {};
  if (typeof environment !== 'object' || environment === null) {
    throw new Error('the Build workspace step env must be a mapping');
  }
  return Object.fromEntries(
    Object.entries(environment).map(([name, value]) => [name, String(value)]),
  );
}

describe('turbo workspace task graph', () => {
  it('build, typecheck, and test tasks leave every workspace build to turbo build tasks', () => {
    const hiddenBuilds = plannedTasks()
      .filter((task) => WORKSPACE_BUILD_INVOCATION.test(task.command))
      .map((task) => `${task.taskId}: ${task.command}`);

    expect(hiddenBuilds).toEqual([]);
  });

  it("starts each package's tests after that package's own build", () => {
    const tasks = plannedTasks();
    const builtPackages = new Set(
      tasks.filter((task) => task.task === 'build').map((task) => task.package),
    );
    const testsBeforeOwnBuild = tasks
      .filter((task) => task.task === 'test' && builtPackages.has(task.package))
      .filter((task) => !task.dependencies.includes(`${task.package}#build`))
      .map((task) => task.taskId);

    expect(testsBeforeOwnBuild).toEqual([]);
  });

  it('caches only build results, so a restored cache never replays a test or typecheck', () => {
    const cacheableTasks = new Set(
      plannedTasks(['build', 'typecheck', ...TEST_TASKS])
        .filter((task) => task.cacheable)
        .map((task) => task.task),
    );

    expect([...cacheableTasks]).toEqual(['build']);
  });

  it('evicts build cache entries after a week and keeps entries written within it', () => {
    const cacheDirectory = mkdtempSync(join(tmpdir(), 'stendar-turbo-cache-'));
    try {
      const writeEntry = (hash: string, ageInDays: number): string => {
        const entry = join(cacheDirectory, `${hash}.tar.zst`);
        writeFileSync(entry, hash);
        const writtenAt = new Date(Date.now() - ageInDays * DAY_MS);
        utimesSync(entry, writtenAt, writtenAt);
        return entry;
      };
      const weekOldEntry = writeEntry('0000000000000008', 8);
      const recentEntry = writeEntry('0000000000000006', 6);

      plannedTasks(['build'], {
        ...process.env,
        ...buildWorkspaceStepEnvironment('build-test'),
        TURBO_CACHE_DIR: cacheDirectory,
      });

      expect(buildWorkspaceStepEnvironment('integration-test')).toEqual(
        buildWorkspaceStepEnvironment('build-test'),
      );
      expect(
        existsSync(weekOldEntry),
        'set TURBO_CACHE_MAX_AGE on the Build workspace step to at most 7d',
      ).toBe(false);
      expect(
        existsSync(recentEntry),
        'keep TURBO_CACHE_MAX_AGE at 7d or more so a rerun within the week still hits',
      ).toBe(true);
    } finally {
      rmSync(cacheDirectory, { recursive: true, force: true });
    }
  });

  it("runs each package's unit tests in exactly one build-test leg, so splitting the job skips and repeats none", () => {
    const legs = stringList(
      at(ciWorkflow(), ['jobs', 'build-test', 'strategy', 'matrix', 'packages']),
      'jobs.build-test.strategy.matrix.packages',
    );
    const steps = at(ciWorkflow(), ['jobs', 'build-test', 'steps']);
    if (!Array.isArray(steps)) throw new Error('jobs.build-test.steps must be a list');
    const testRuns = steps
      .filter((step: unknown) => String(at(step, ['name'])).startsWith('Run unit tests'))
      .map((step: unknown) => requiredString(at(step, ['run']), 'a build-test unit test step run'));
    const testTaskIds = (filters: readonly string[]): readonly string[] =>
      plannedTasks(['test', ...filters])
        .filter((task) => task.task === 'test')
        .map((task) => task.taskId);

    expect(testRuns).toHaveLength(2);
    for (const run of testRuns) expect(run).toContain('--filter=${{ matrix.packages }}');
    expect(legs.flatMap((filter) => testTaskIds([`--filter=${filter}`])).toSorted()).toEqual(
      testTaskIds([]).toSorted(),
    );
  });

  it('reports nightly coverage from the saved maps of every build-test leg by name, so a leg that saved none fails the report', () => {
    const matrix = at(ciWorkflow(), ['jobs', 'build-test', 'strategy', 'matrix']);
    if (typeof matrix !== 'object' || matrix === null) {
      throw new Error('jobs.build-test.strategy.matrix must be a mapping');
    }
    const legCount = Object.entries(matrix).reduce(
      (count, [name, values]) =>
        count * stringList(values, `jobs.build-test.strategy.matrix.${name}`).length,
      1,
    );
    const artifactNames = (jobName: string, action: string): readonly unknown[] => {
      const steps = at(ciWorkflow(), ['jobs', jobName, 'steps']);
      if (!Array.isArray(steps)) throw new Error(`jobs.${jobName}.steps must be a list`);
      return steps
        .filter((step: unknown) => String(at(step, ['uses'])).startsWith(`actions/${action}@`))
        .map((step: unknown) => at(step, ['with', 'name']));
    };

    expect(artifactNames('build-test', 'upload-artifact')).toContain(
      'coverage-maps-${{ strategy.job-index }}',
    );
    expect(artifactNames('coverage-baseline', 'download-artifact')).toEqual(
      Array.from({ length: legCount }, (_, index) => `coverage-maps-${index}`),
    );
    expect(at(ciWorkflow(), ['jobs', 'coverage-baseline', 'needs'])).toBe('build-test');
  });

  it('forwards every variable a test job sets to the turbo test task that job runs', () => {
    const stripped = TEST_TASK_OF_JOB.flatMap(([jobName, taskName]) => {
      const variables = jobVariables(jobName);
      const environment = {
        ...process.env,
        ...Object.fromEntries(variables.map((name) => [name, 'set'])),
      };
      return plannedTasks([taskName], environment)
        .filter((task) => task.task === taskName)
        .flatMap((task) =>
          variables
            .filter((name) => !task.forwardedVariables.includes(name))
            .map((name) => `${jobName} runs ${task.taskId} without ${name}`),
        );
    });

    expect(stripped).toEqual([]);
  });
});
