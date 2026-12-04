import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const setupFile = fileURLToPath(new URL('./child-processes.ts', import.meta.url));
const instrumentation = fileURLToPath(
  new URL('../../../interfaces/cli/tests/child-instrumentation.ts', import.meta.url),
);

const strykerStandIn = `
import { afterEach, beforeEach } from 'vitest';
const namespace = (globalThis.__stryker__ ??= {});
beforeEach(({ task }) => {
  namespace.currentTestId = task.name;
});
afterEach(() => {
  namespace.currentTestId = undefined;
});
`;

const fixtureTests = (resultPath: string): string => `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, it } from 'vitest';
import { childNodeOptions, harnessLoadedChannel } from ${JSON.stringify(instrumentation)};

const child = \`
import { channel } from 'node:diagnostics_channel';
const namespace = (globalThis.__stryker__ ??= {});
channel(\${JSON.stringify(harnessLoadedChannel)}).publish(undefined);
const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
const hits = (coverage.perTest[namespace.currentTestId] ??= {});
hits['5'] = (hits['5'] ?? 0) + 1;
\`;

let laterTestRan = false;

describe('a test whose own cleanup fails', () => {
  afterEach(() => {
    throw new Error('cleanup failed');
  });

  it('starts a child', () => {
    spawnSync(process.execPath, ['--input-type=module', '-e', child], {
      env: { PATH: process.env.PATH, ...childNodeOptions(process.env) },
    });
  });
});

it('runs after it', () => {
  laterTestRan = true;
});

afterAll(() => {
  writeFileSync(
    ${JSON.stringify(resultPath)},
    JSON.stringify({
      perTest: globalThis.__stryker__?.mutantCoverage?.perTest ?? {},
      laterTestRan,
      preloadLeftSet: process.env.STENDAR_TEST_CHILD_NODE_OPTIONS !== undefined,
    }),
  );
});
`;

const runFixture = (mode: 'dry-run' | 'mutant', setupFiles: readonly string[]) => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-mutation-setup-'));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const resultPath = join(directory, 'result.json');
  symlinkSync(join(repositoryRoot, 'node_modules'), join(directory, 'node_modules'));
  writeFileSync(join(directory, 'stryker-stand-in.ts'), strykerStandIn);
  writeFileSync(join(directory, 'fixture.test.ts'), fixtureTests(resultPath));
  writeFileSync(
    join(directory, 'vitest.config.mjs'),
    `export default { test: { include: ['fixture.test.ts'], provide: { mode: ${JSON.stringify(mode)} }, setupFiles: ${JSON.stringify(setupFiles)} } };`,
  );
  const run = spawnSync(
    process.execPath,
    [join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
    { cwd: directory, env: { PATH: process.env.PATH }, encoding: 'utf8' },
  );
  return {
    status: run.status,
    output: `${run.stdout}${run.stderr}`,
    result: (): unknown => JSON.parse(readFileSync(resultPath, 'utf8')),
  };
};

describe('the mutation run setup for tests that start child processes', () => {
  it('credits a test with its child coverage and lets the next test start even when that test cleanup fails', () => {
    const run = runFixture('dry-run', ['./stryker-stand-in.ts', setupFile]);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('cleanup failed');
    expect(run.result()).toEqual({
      perTest: { 'starts a child': { 5: 1 } },
      laterTestRan: true,
      preloadLeftSet: false,
    });
  }, 60_000);

  it('stops a dry run whose tests Stryker has not named, so no child coverage is dropped unseen', () => {
    const run = runFixture('dry-run', [setupFile]);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('must load after the Stryker setup');
    expect(run.result()).toEqual({ perTest: {}, laterTestRan: false, preloadLeftSet: false });
  }, 60_000);

  it('lets every test of a mutant run start, where Stryker names no test', () => {
    const run = runFixture('mutant', [setupFile]);

    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain('cleanup failed');
    expect(run.output).not.toContain('must load after the Stryker setup');
    expect(run.result()).toEqual({ perTest: {}, laterTestRan: true, preloadLeftSet: false });
  }, 60_000);
});
