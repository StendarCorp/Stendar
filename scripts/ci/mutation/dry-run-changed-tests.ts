import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedFiles } from '../select-scope.ts';
import { testsAffectedBy } from './changed-tests.ts';
import { filesMissingFromDryRun, sliceTestFiles } from './dry-run-files.ts';
import { dryRunReport } from './dry-run-reporter.ts';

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

const affected = testsAffectedBy({
  changed: changedFiles(range),
  files: execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean),
  read: (file) => readFileSync(file, 'utf8'),
  sliceTests: (await sliceTestFiles()).map((file) => relative(root, file)),
});
const selected = affected.filter((_, position) => position % shard.count === shard.index - 1);

process.stdout.write(
  `This change affects ${String(affected.length)} test files of the mutation run. Shard ${String(shardArgument)} runs ${String(selected.length)} of them.\n${selected.map((file) => `${file}\n`).join('')}`,
);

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
      `Stryker ran no test from these files, so nothing shows that they work in a mutation run:\n${missing.map((file) => relative(root, file)).join('\n')}`,
    );
  }
}
