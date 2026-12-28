import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { matchesGlob, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults } from 'vitest/config';
import { changedFiles } from '../select-scope.ts';
import { testsAffectedBy } from './changed-tests.ts';
import { filesMissingFromDryRun, sliceTestFiles } from './dry-run-files.ts';
import { dryRunReport } from './dry-run-reporter.ts';
import { selectedMutationSlice } from './slices.ts';

const cliPackage = 'interfaces/cli/';
const root = fileURLToPath(new URL('../../../', import.meta.url));

const commit = (value: string | undefined, label: string): string => {
  if (value === undefined || !/^[a-f0-9]{40}$/u.test(value)) {
    throw new TypeError(`the ${label} must be a full commit id, got ${String(value)}`);
  }
  return value;
};

const shardOf = (value: string | undefined): { readonly index: number; readonly count: number } => {
  const [, index = 0, count = 0] = (/^(\d+)\/(\d+)$/u.exec(String(value)) ?? []).map(Number);
  if (index < 1 || index > count) {
    throw new TypeError(`the shard must look like 1/3, got ${String(value)}`);
  }
  return { index, count };
};

const [baseArgument, headArgument, shardArgument] = process.argv.slice(2);
const range = { base: commit(baseArgument, 'base'), head: commit(headArgument, 'head') };
const shard = shardOf(shardArgument);

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const matches = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((pattern) => matchesGlob(file, pattern));
const affected = testsAffectedBy({
  changed: changedFiles(range),
  files,
  read: (file) => readFileSync(file, 'utf8'),
  tests: files.filter(
    (file) => file.startsWith(cliPackage) && matches(file, configDefaults.include),
  ),
});
const { slice } = selectedMutationSlice();
const inNoSlice = affected.filter((file) => !matches(file, slice.tests));
if (inNoSlice.length > 0) {
  throw new Error(
    `No mutation slice includes these CLI tests, so nothing shows that they work in a mutation run. Move each one to where the slices find their tests:\n${inNoSlice.join('\n')}`,
  );
}

const inMutationRun = new Set((await sliceTestFiles()).map((file) => relative(root, file)));
const runnable = affected.filter((file) => inMutationRun.has(file));
const leftOut = affected.filter((file) => !inMutationRun.has(file));
const selected = runnable.filter((_, position) => position % shard.count === shard.index - 1);

process.stdout.write(
  `This change affects ${String(runnable.length)} test files of the mutation run. Shard ${String(shardArgument)} runs ${String(selected.length)} of them.\n${selected.map((file) => `${file}\n`).join('')}`,
);
if (leftOut.length > 0) {
  process.stdout.write(
    `::warning::Nothing was run for ${leftOut.join(', ')}. This change affects these test files, but every mutation run leaves them out.\n`,
  );
}

if (selected.length > 0) {
  const pnpm = (...command: readonly string[]) =>
    execFileSync('corepack', ['pnpm', ...command], { stdio: 'inherit' });
  rmSync(dryRunReport, { force: true });
  pnpm('turbo', 'build', '--filter=@stendar/cli...');
  pnpm(
    'exec',
    'stryker',
    'run',
    'scripts/ci/mutation/dry-run.config.ts',
    '--testFiles',
    selected.join(','),
  );
  const missing = filesMissingFromDryRun({
    sliceFiles: selected.map((file) => `${root}${file}`),
    report: readFileSync(dryRunReport, 'utf8'),
    reportRoot: root,
  });
  if (missing.length > 0) {
    throw new Error(
      `Stryker passed no test from these files, so nothing shows that they work in a mutation run:\n${missing.map((file) => relative(root, file)).join('\n')}`,
    );
  }
}
