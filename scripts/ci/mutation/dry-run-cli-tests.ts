import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { basename, matchesGlob, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults } from 'vitest/config';
import { changedFiles } from '../select-scope.ts';
import { filesMissingFromDryRun, sliceTestFiles } from './dry-run-files.ts';
import { dryRunReport } from './dry-run-reporter.ts';
import { selectedMutationSlice } from './slices.ts';
import mutationRun from './stryker.config.ts';

const cliPackage = 'interfaces/cli/';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const estimatedSeconds = new Map<string, number>([
  ['setup-ceremony', 340],
  ['locked-daemon', 240],
  ['consent-prompt-terminal', 140],
  ['integration-commands', 115],
  ['doctor-command', 60],
  ['type-ahead-terminal', 25],
  ['terminal-reads-release', 25],
  ['consent-terminal-fuzz', 25],
]);

const seconds = (file: string): number => estimatedSeconds.get(basename(file, '.test.ts')) ?? 3;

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

const filesOfShard = (
  files: readonly string[],
  shard: { readonly index: number; readonly count: number },
): readonly string[] => {
  const planned = Array.from({ length: shard.count }, () => 0);
  return files
    .toSorted((a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1))
    .filter((file) => {
      const earliest = planned.indexOf(Math.min(...planned));
      planned[earliest] = (planned[earliest] ?? 0) + seconds(file);
      return earliest === shard.index - 1;
    });
};

const [baseArgument, headArgument, shardArgument] = process.argv.slice(2);
const changed = changedFiles({
  base: commit(baseArgument, 'base'),
  head: commit(headArgument, 'head'),
});
const shard = shardOf(shardArgument);

const foldersOutsideTheCopy = mutationRun.ignorePatterns.map((pattern) => `${pattern.slice(1)}/`);
if (
  changed.length > 0 &&
  changed.every((file) => foldersOutsideTheCopy.some((folder) => file.startsWith(folder)))
) {
  process.stdout.write(
    `::notice::No test was run. Every changed file is in a folder that a mutation run does not copy, so its tests cannot read it: ${foldersOutsideTheCopy.join(', ')}.\n`,
  );
  process.exit();
}

const matches = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((pattern) => matchesGlob(file, pattern));
const cliTests = execFileSync('git', ['ls-files', '-z', cliPackage], { encoding: 'utf8' })
  .split('\0')
  .filter((file) => matches(file, configDefaults.include));
const { slice } = selectedMutationSlice();
const inNoSlice = cliTests.filter((file) => !matches(file, slice.tests));
if (inNoSlice.length > 0) {
  throw new Error(
    `No mutation slice includes these CLI tests, so nothing shows that they work in a mutation run. Move each one to where the slices find their tests:\n${inNoSlice.join('\n')}`,
  );
}

const inMutationRun = (await sliceTestFiles()).map((file) => relative(root, file));
const leftOut = cliTests.filter((file) => !inMutationRun.includes(file));
const selected = filesOfShard(inMutationRun, shard);
if (selected.length === 0) {
  throw new Error(
    `Shard ${String(shardArgument)} has no test file to run, so it shows nothing about the mutation run, which has ${String(inMutationRun.length)} test files.`,
  );
}

process.stdout.write(
  `Shard ${String(shardArgument)} runs ${String(selected.length)} of the ${String(inMutationRun.length)} test files of the mutation run.\n${selected.map((file) => `${file}\n`).join('')}`,
);
if (leftOut.length > 0) {
  process.stdout.write(
    `::warning::Nothing was run for ${leftOut.join(', ')}. Every mutation run leaves these test files out.\n`,
  );
}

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
