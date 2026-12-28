import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';

import { load } from 'js-yaml';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createVitest, type TestSpecification } from 'vitest/node';

import { posixWords } from '../../control/src/contracts/shell-words.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { systemNow } from '../test-clock.ts';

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
  readonly directory: string;
  readonly outputs: readonly string[];
  readonly inputs: readonly string[];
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

const turboEnvironment = (): NodeJS.ProcessEnv => ({
  ...isolatedChildEnvironment(),
  PATH: process.env.PATH,
  TURBO_TELEMETRY_DISABLED: '1',
});

function plannedTasks(
  tasks: readonly string[] = ['build', 'typecheck', 'test'],
  environment: NodeJS.ProcessEnv = turboEnvironment(),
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
      const directory = requiredString(at(task, ['directory']), `${taskId} directory`);
      const inputs = at(task, ['inputs']);
      if (typeof inputs !== 'object' || inputs === null) {
        throw new Error(`${taskId} inputs must be a mapping`);
      }
      return {
        taskId,
        task: requiredString(at(task, ['task']), `${taskId} task`),
        package: requiredString(at(task, ['package']), `${taskId} package`),
        command: requiredString(at(task, ['command']), `${taskId} command`),
        directory,
        outputs: stringList(at(task, ['resolvedTaskDefinition', 'outputs']), `${taskId} outputs`),
        inputs: Object.keys(inputs).map((path) =>
          relative(REPO_ROOT, resolve(REPO_ROOT, directory, path)),
        ),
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

const GLOB_CHARACTERS = /[*?[\]{}]/;

function tsconfigPaths(): readonly string[] {
  return execFileSync('git', ['ls-files', '--', '*tsconfig.json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((path) => path !== '');
}

function namedTypeInputs(tsconfig: string): readonly string[] {
  const config: unknown = JSON.parse(readFileSync(resolve(REPO_ROOT, tsconfig), 'utf8'));
  return ['include', 'files']
    .flatMap((list) => {
      const entries = member(config, list);
      return entries === undefined ? [] : stringList(entries, `${tsconfig} ${list}`);
    })
    .filter((entry) => !GLOB_CHARACTERS.test(entry))
    .map((entry) => relative(REPO_ROOT, resolve(REPO_ROOT, dirname(tsconfig), entry)));
}

function gitIgnored(paths: readonly string[]): ReadonlySet<string> {
  const result = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    input: paths.join('\n'),
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git check-ignore failed: ${result.stderr}`);
  }
  return new Set(result.stdout.split('\n').filter((path) => path !== ''));
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_SOURCE = /(?:^|\/)tests?\/|\.test\.[cm]?[jt]sx?$/;
const RESOLUTION_CONFIG = 'tsconfig.json';

function trackedFiles(): readonly string[] {
  return execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((path) => path !== '');
}

function resolutionOptions(): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    resolve(REPO_ROOT, RESOLUTION_CONFIG),
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          `${RESOLUTION_CONFIG}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`,
        );
      },
    },
  );
  if (parsed === undefined) throw new Error(`${RESOLUTION_CONFIG} must parse`);
  return parsed.options;
}

function relativeImports(path: string): readonly string[] {
  return ts
    .preProcessFile(readFileSync(resolve(REPO_ROOT, path), 'utf8'), true, true)
    .importedFiles.map(({ fileName }) => fileName)
    .filter((specifier) => specifier.startsWith('.'));
}

const LEAF_ASSET = /\.(?:avif|gif|ico|jpe?g|json|otf|png|svg|ttf|txt|wasm|webp|woff2?)$/;

function importedFile(importer: string, specifier: string, options: ts.CompilerOptions): string {
  const file = specifier.replace(/\?.*$/s, '');
  const onDisk = resolve(REPO_ROOT, dirname(importer), file);
  if (LEAF_ASSET.test(file) && statSync(onDisk, { throwIfNoEntry: false })?.isFile()) {
    return relative(REPO_ROOT, onDisk);
  }
  const resolved =
    file === specifier
      ? ts.resolveModuleName(file, resolve(REPO_ROOT, importer), options, ts.sys).resolvedModule
      : undefined;
  if (resolved === undefined) {
    throw new Error(
      `${importer} imports ${specifier}, which resolves to no TypeScript module and to no image, font, JSON, text or WebAssembly file; this test cannot follow the imports of any other file type`,
    );
  }
  return relative(REPO_ROOT, resolved.resolvedFileName);
}

function filesOutsidePackage(
  build: PlannedTask,
  tracked: readonly string[],
  options: ts.CompilerOptions,
): readonly string[] {
  const commandFiles = build.command
    .split(/\s*&&\s*/)
    .flatMap((segment) => {
      const split = posixWords(segment);
      if (split.kind === 'unsupported') {
        throw new Error(`${build.taskId} runs "${segment}", which is not one plain command`);
      }
      return split.words;
    })
    .filter((word) => SOURCE_FILE.test(word))
    .map((word) => relative(REPO_ROOT, resolve(REPO_ROOT, build.directory, word)));
  const pending = [
    ...tracked.filter(
      (path) =>
        path.startsWith(`${build.directory}/`) &&
        SOURCE_FILE.test(path) &&
        !TEST_SOURCE.test(relative(build.directory, path)),
    ),
    ...commandFiles,
  ];
  const read = new Set<string>();
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    if (read.has(path)) continue;
    read.add(path);
    if (!SOURCE_FILE.test(path)) continue;
    pending.push(
      ...relativeImports(path).map((specifier) => importedFile(path, specifier, options)),
    );
  }
  return [...read].filter((path) => !path.startsWith(`${build.directory}/`)).toSorted();
}

function turboTaskIds(): ReadonlySet<string> {
  const tasks = at(JSON.parse(readFileSync(resolve(REPO_ROOT, 'turbo.json'), 'utf8')), ['tasks']);
  if (typeof tasks !== 'object' || tasks === null) throw new Error('turbo.json must define tasks');
  return new Set(Object.keys(tasks));
}

function addInputAdvice(taskId: string, path: string, defined: ReadonlySet<string>): string {
  const input = `"$TURBO_ROOT$/${path}"`;
  return defined.has(taskId)
    ? `add ${input} to the inputs of "${taskId}" in turbo.json`
    : `add a "${taskId}" task to turbo.json with the dependsOn of the shared build task, the outputs the package writes, and the inputs "$TURBO_DEFAULT$" and ${input}`;
}

function owningBuild(builds: readonly PlannedTask[], path: string): PlannedTask | undefined {
  return builds
    .filter((build) => path.startsWith(`${build.directory}/`))
    .toSorted((left, right) => right.directory.length - left.directory.length)[0];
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
        const writtenAt = new Date(systemNow() - ageInDays * DAY_MS);
        utimesSync(entry, writtenAt, writtenAt);
        return entry;
      };
      const weekOldEntry = writeEntry('0000000000000008', 8);
      const recentEntry = writeEntry('0000000000000006', 6);

      plannedTasks(['build'], {
        ...turboEnvironment(),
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

  it("selects each package's unit tests in exactly one build-test package group", () => {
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

  it('assigns every package test file to exactly one of two nonempty shards', async () => {
    const tasks = plannedTasks(['test']).filter((task) => task.task === 'test');
    expect(tasks.length).toBeGreaterThan(0);
    const identity = (file: TestSpecification) => [file.project.name, file.moduleId].join(':');
    for (const task of tasks) {
      expect(task.command, task.taskId).toBe('vitest run');
      const runner = await createVitest('test', {
        root: resolve(REPO_ROOT, task.directory),
        watch: false,
      });
      try {
        const files = await runner.globTestSpecifications();
        const assigned: string[] = [];
        for (const index of [1, 2]) {
          runner.config.shard = { index, count: 2 };
          const sequencer = new runner.config.sequence.sequencer(runner);
          const shard = await sequencer.shard([...files]);
          expect(shard.length, `${task.taskId} shard ${index}`).toBeGreaterThan(0);
          assigned.push(...shard.map(identity));
        }
        expect(assigned.toSorted(), task.taskId).toEqual(files.map(identity).sort());
      } finally {
        await runner.close();
      }
    }
  });

  it('reports nightly coverage from the saved maps of every build-test leg by name, so a leg that saved none fails the report', () => {
    const matrix = at(ciWorkflow(), ['jobs', 'build-test', 'strategy', 'matrix']);
    if (typeof matrix !== 'object' || matrix === null) {
      throw new Error('jobs.build-test.strategy.matrix must be a mapping');
    }
    const legCount = Object.entries(matrix).reduce((count, [name, values]) => {
      const source = `jobs.build-test.strategy.matrix.${name}`;
      if (name !== 'shard') return count * stringList(values, source).length;
      const expression = requiredString(values, source);
      const coverage =
        /^\$\{\{ fromJSON\(\(github\.event_name == 'schedule' \|\| inputs\.coverage\) && '([^']+)' \|\| '[^']+'\) \}\}$/u.exec(
          expression,
        )?.[1];
      if (!coverage)
        throw new Error(`${source} must select shards for nightly and manual coverage`);
      const shards: unknown = JSON.parse(coverage);
      if (!Array.isArray(shards)) throw new Error(`${source} must produce a coverage shard list`);
      expect(shards).toEqual([1]);
      return count * shards.length;
    }, 1);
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
        ...turboEnvironment(),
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

  it('restores every ignored file a tsconfig names from the build cache of the package that writes it', () => {
    const builds = plannedTasks(['build']).filter((task) => task.task === 'build');
    const named = tsconfigPaths().flatMap((tsconfig) =>
      namedTypeInputs(tsconfig).map((path) => ({ tsconfig, path })),
    );
    const ignored = gitIgnored(named.map(({ path }) => path));
    const unrestored = named
      .filter(({ path }) => ignored.has(path))
      .filter(({ path }) => {
        const build = owningBuild(builds, path);
        const packagePath = build === undefined ? path : relative(build.directory, path);
        return !build?.outputs.some((output) => matchesGlob(packagePath, output));
      })
      .map(
        ({ tsconfig, path }) =>
          `${tsconfig} names ${path}, which git ignores and no turbo build output restores; add its folder to that package's build outputs in turbo.json`,
      );

    expect(named.length).toBeGreaterThan(0);
    expect(unrestored).toEqual([]);
  });

  it('hashes every file outside the package that a build imports, so a change to it never restores a stale build from the cache', () => {
    const tracked = trackedFiles();
    const options = resolutionOptions();
    const defined = turboTaskIds();
    const builds = plannedTasks(['build']).filter((task) => task.task === 'build');
    const imported = builds.map((build) => ({
      build,
      outside: filesOutsidePackage(build, tracked, options),
    }));
    const unhashed = imported.flatMap(({ build, outside }) =>
      outside
        .filter((path) => !build.inputs.includes(path))
        .map(
          (path) =>
            `${build.taskId} reads ${path}, which its turbo inputs leave out; ${addInputAdvice(build.taskId, path, defined)}`,
        ),
    );

    expect(imported.some(({ outside }) => outside.length > 0)).toBe(true);
    expect(unhashed).toEqual([]);
  });
});
