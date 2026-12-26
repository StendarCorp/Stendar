import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const setupFile = fileURLToPath(new URL('./child-processes.ts', import.meta.url));
const instrumentation = fileURLToPath(
  new URL('../../../interfaces/cli/tests/child-instrumentation.ts', import.meta.url),
);
const strykerSetup = join(
  dirname(createRequire(import.meta.url).resolve('@stryker-mutator/vitest-runner/package.json')),
  'dist/src/stryker-setup.js',
);
const tsxDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const testNameSeparator = ' ';

const fixturePrelude = `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, it, vi } from 'vitest';
import { childNodeOptions, harnessLoadedChannel } from ${JSON.stringify(instrumentation)};

const child = \`
import { channel } from 'node:diagnostics_channel';
const namespace = (globalThis.__stryker__ ??= {});
channel(\${JSON.stringify(harnessLoadedChannel)}).publish(undefined);
const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
const hits = (coverage.perTest[namespace.currentTestId] ??= {});
hits[process.env.FIXTURE_MUTANT] = 1;
\`;

const startChild = (mutant, loader = []) =>
  spawnSync(process.execPath, [...loader, '--input-type=module', '-e', child], {
    cwd: ${JSON.stringify(tsxDirectory)},
    env: { PATH: process.env.PATH, FIXTURE_MUTANT: mutant, ...childNodeOptions(process.env) },
    encoding: 'utf8',
  });

const writeResult = (path, result) => {
  writeFileSync(
    path,
    JSON.stringify({
      ...result,
      perTest: globalThis.__stryker__?.mutantCoverage?.perTest ?? {},
      preloadLeftSet: process.env.STENDAR_TEST_CHILD_NODE_OPTIONS !== undefined,
    }),
  );
};
`;

const cleanupFailureTests = (resultPath: string): string => `${fixturePrelude}
let laterTestRan = false;

describe('a test whose own cleanup fails', () => {
  afterEach(() => {
    throw new Error('cleanup failed');
  });

  it('starts a child', () => {
    startChild('5');
  });
});

it('runs after it', () => {
  laterTestRan = true;
});

afterAll(() => {
  writeResult(${JSON.stringify(resultPath)}, { laterTestRan });
});
`;

const typeScriptChildTests = (resultPath: string): string => `${fixturePrelude}
let childOutput;

it('starts a child through tsx', () => {
  const { stdout, stderr } = startChild('5', ['--import', 'tsx']);
  childOutput = stdout + stderr;
});

afterAll(() => {
  writeResult(${JSON.stringify(resultPath)}, { childOutput });
});
`;

const raisedConcurrencyTests = (resultPath: string): string => `${fixturePrelude}
vi.setConfig({ maxConcurrency: 3 });

let running = 0;
let mostAtOnce = 0;

describe('tests a file asks to run three at a time', () => {
  for (let index = 0; index < 4; index += 1) {
    it.concurrent(String(index), async () => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running -= 1;
    });
  }
});

afterAll(() => {
  writeResult(${JSON.stringify(resultPath)}, { mostAtOnce });
});
`;

const runFixture = (input: {
  readonly mode: 'dry-run' | 'mutant';
  readonly strykerFirst: boolean;
  readonly tests: (resultPath: string) => string;
}) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-mutation-setup-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const resultPath = join(directory, 'result.json');
  symlinkSync(join(repositoryRoot, 'node_modules'), join(directory, 'node_modules'));
  writeFileSync(join(directory, 'stryker-setup.js'), readFileSync(strykerSetup, 'utf8'));
  writeFileSync(join(directory, 'fixture.test.ts'), input.tests(resultPath));
  const provided = {
    globalNamespace: '__stryker__',
    mode: input.mode,
    testNameSeparator,
    isGreaterThanVitest4Point1: true,
    hitLimit: 0,
    mutantActivation: 'runtime',
    activeMutant: '9',
  };
  const setupFiles = input.strykerFirst ? ['./stryker-setup.js', setupFile] : [setupFile];
  writeFileSync(
    join(directory, 'vitest.config.mjs'),
    `export default { test: { include: ['fixture.test.ts'], maxConcurrency: 1, provide: ${JSON.stringify(provided)}, setupFiles: ${JSON.stringify(setupFiles)} } };`,
  );
  const run = spawnSync(
    process.execPath,
    [join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
    {
      cwd: directory,
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      encoding: 'utf8',
    },
  );
  return {
    status: run.status,
    output: `${run.stdout}${run.stderr}`,
    testId: (...names: readonly string[]): string =>
      `${join(directory, 'fixture.test.ts')}#${names.join(testNameSeparator)}`,
    result: (): unknown => JSON.parse(readFileSync(resultPath, 'utf8')),
  };
};

describe('the mutation run setup for tests that start child processes', () => {
  it('credits a test with its child coverage and lets the next test start even when that test cleanup fails', () => {
    const run = runFixture({ mode: 'dry-run', strykerFirst: true, tests: cleanupFailureTests });

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('cleanup failed');
    expect(run.result()).toEqual({
      perTest: { [run.testId('a test whose own cleanup fails', 'starts a child')]: { 5: 1 } },
      laterTestRan: true,
      preloadLeftSet: false,
    });
  }, 60_000);

  it('measures a child started through tsx without adding to what that child prints', () => {
    const run = runFixture({ mode: 'dry-run', strykerFirst: true, tests: typeScriptChildTests });

    expect(run.status, run.output).toBe(0);
    expect(run.result()).toEqual({
      childOutput: '',
      perTest: { [run.testId('starts a child through tsx')]: { 5: 1 } },
      preloadLeftSet: false,
    });
  }, 60_000);

  it('stops a dry run whose tests Stryker has not named, so no child coverage is dropped unseen', () => {
    const run = runFixture({ mode: 'dry-run', strykerFirst: false, tests: cleanupFailureTests });

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('must load after the Stryker setup');
    expect(run.result()).toEqual({ perTest: {}, laterTestRan: false, preloadLeftSet: false });
  }, 60_000);

  it('runs the tests of a file that asks for more concurrency one at a time, as Stryker needs to tell their coverage apart', () => {
    const run = runFixture({ mode: 'dry-run', strykerFirst: true, tests: raisedConcurrencyTests });

    expect(run.status, run.output).toBe(0);
    expect(run.result()).toEqual({ mostAtOnce: 1, perTest: {}, preloadLeftSet: false });
  }, 60_000);

  it('lets every test of a mutant run start, where Stryker names no test', () => {
    const run = runFixture({ mode: 'mutant', strykerFirst: true, tests: cleanupFailureTests });

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('cleanup failed');
    expect(run.output).not.toContain('must load after the Stryker setup');
    expect(run.result()).toEqual({ perTest: {}, laterTestRan: true, preloadLeftSet: false });
  }, 60_000);
});
