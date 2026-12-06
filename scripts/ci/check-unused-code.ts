import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { mutationSlices, sliceSetting } from './mutation/slices.ts';

const knipCli = join(
  dirname(createRequire(import.meta.url).resolve('knip')),
  '..',
  'bin',
  'knip.js',
);

const [loadableSlice] = mutationSlices.keys();

const unusedCodeGuidance = [
  'Knip found unused code. The knip block in the root package.json configures it.',
  'Delete an unused file, export, type or dependency rather than keeping it for later.',
  'An export used only in its own file drops the export keyword.',
  'Two exported names for one value keep one name, and its importers use that name.',
  'A file that a process starts by path, such as a child process entry or a compile-fail fixture, goes in the entry list of its workspace in that block.',
  'An export that only a type probe test compiles against goes in the ignoreIssues of its workspace in that block.',
  'Rerun the check with pnpm check:unused-code, which sets the mutation slice that Knip needs to load the Stryker configuration.',
].join('\n');

type KnipRun = {
  readonly status: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
};

type CheckResult = { readonly status: number; readonly output: string };

const unfinishedStatus = 2;

export const reportKnipRun = (run: KnipRun): CheckResult => {
  const report = `${run.stdout}${run.stderr}`;
  if (run.status === 0)
    return { status: 0, output: 'Knip found no unused files, exports, types or dependencies.\n' };
  if (run.status === 1) return { status: 1, output: `${report}${unusedCodeGuidance}\n` };
  const ending =
    run.status === null
      ? `was stopped by ${run.signal ?? 'an unknown signal'}`
      : `exited ${String(run.status)}`;
  return {
    status: run.status ?? unfinishedStatus,
    output: `${report}Knip could not finish and ${ending}. Its output above names the cause.\n`,
  };
};

export const runUnusedCodeCheck = ({ cwd }: { readonly cwd: string }): CheckResult => {
  const run = spawnSync(
    process.execPath,
    [knipCli, '--no-progress', '--treat-config-hints-as-errors'],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, [sliceSetting]: loadableSlice },
    },
  );
  if (run.error !== undefined) throw run.error;
  return reportKnipRun(run);
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  const result = runUnusedCodeCheck({ cwd: process.cwd() });
  (result.status === 0 ? process.stdout : process.stderr).write(result.output);
  process.exitCode = result.status;
}
