import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { filesMissingFromDryRun } from './dry-run-files.ts';
import { sliceSetting } from './slices.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const reporter = fileURLToPath(new URL('dry-run-reporter.ts', import.meta.url));

const project: Readonly<Record<string, string>> = {
  'package.json': '{ "type": "module" }',
  'sum.js': 'export const sum = (a, b) => a + b;',
  'vitest.config.js': "export default { test: { include: ['*.test.js'] } };",
  'passed.test.js':
    "import { expect, it } from 'vitest';\nimport { sum } from './sum.js';\nit('adds', () => expect(sum(1, 2)).toBe(3));",
  'mixed.test.js':
    "import { expect, it } from 'vitest';\nit('runs', () => expect(1).toBe(1));\nit.skip('waits', () => {});",
  'skipped.test.js':
    "import { it } from 'vitest';\nit.skip('waits', () => {});\nit('lacks its condition', (context) => context.skip(true, 'no terminal'));",
  'stryker.config.js': `export default ${JSON.stringify({
    testRunner: 'vitest',
    plugins: ['@stryker-mutator/vitest-runner', reporter],
    vitest: { configFile: 'vitest.config.js', related: false },
    mutate: ['sum.js'],
    reporters: ['dry-run-files'],
    dryRunOnly: true,
    concurrency: 1,
  })};`,
};

let directory = '';

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

it('a real Stryker run reports a file as run only when one of its tests passed, not when all were skipped', () => {
  directory = mkdtempSync(join(tmpdir(), 'stendar-dry-run-reporter-'));
  const work = join(directory, 'project');
  const report = join(directory, 'report');
  mkdirSync(work);
  for (const [file, content] of Object.entries(project)) writeFileSync(join(work, file), content);
  symlinkSync(join(root, 'node_modules'), join(work, 'node_modules'));

  const run = spawnSync(
    process.execPath,
    [join(root, 'node_modules/@stryker-mutator/core/bin/stryker.js'), 'run', 'stryker.config.js'],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        STENDAR_MUTATION_REPORT_DIR: report,
        [sliceSetting]: 'cli-request-terms',
      },
    },
  );

  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  expect(
    filesMissingFromDryRun({
      sliceFiles: ['passed', 'mixed', 'skipped'].map((name) => join(work, `${name}.test.js`)),
      report: readFileSync(join(report, 'dry-run.json'), 'utf8'),
      reportRoot: work,
    }),
  ).toEqual([join(work, 'skipped.test.js')]);
}, 120_000);
