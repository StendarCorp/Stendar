import { spawn } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { Schema } from 'effect';

import { childExit, stopChild } from '../../../control/src/resources/process-signal.ts';
import { runUntilTermination } from '../../../control/src/resources/termination.ts';
import { buildTree, installTree, type TreeStep } from '../prove-fix.ts';
import { ownerRecord, removeStaleCheckouts } from '../run-static-checks.ts';
import type { MistakeCase } from './cases.ts';
import { proofOf, runRecordSchema, type RunRecord } from './judge.ts';
import {
  git,
  listed,
  messageOf,
  phases,
  planMistakes,
  testEnvironment,
  type Comparison,
  type MistakePlan,
  type Phase,
} from './plan.ts';
import { reportVariable, treeVariable } from './reporter.ts';

const reporter = join(import.meta.dirname, 'reporter.ts');
const evidenceName = 'mistake-cases';

function requireCheckoutAt(tree: string, commit: string): void {
  const [changed] = listed(git(tree, ['status', '--porcelain=v1', '--untracked-files=all', '-z']));
  if (changed !== undefined) throw new Error(`the isolated checkout is not clean: ${changed}`);
  if (git(tree, ['rev-parse', 'HEAD']).trim() !== commit)
    throw new Error('the isolated checkout is on another commit');
}

class StillRunning extends Error {}

async function exitCodeOf({
  tree,
  command,
  report,
  log,
  limit,
  stop,
}: {
  readonly tree: string;
  readonly command: MistakePlan['command'];
  readonly report: string;
  readonly log: string;
  readonly limit: AbortSignal;
  readonly stop: typeof stopChild;
}): Promise<number | null | undefined> {
  const descriptor = openSync(log, 'a', 0o600);
  try {
    const [script, ...args] = command.args;
    const run = ['--run', script, '--', ...args, '--retry=0', `--reporter=${reporter}`];
    const child = spawn(process.execPath, run, {
      cwd: join(tree, command.workspace),
      env: { ...testEnvironment(), [reportVariable]: report, [treeVariable]: tree },
      stdio: ['ignore', descriptor, descriptor],
      detached: true,
    });
    await once(child, 'spawn');
    const ended = Promise.withResolvers<undefined>();
    const waiting = addAbortListener(limit, () => ended.resolve(undefined));
    const exited = await Promise.race([childExit(child), ended.promise]);
    waiting[Symbol.dispose]();
    await stop(child, { group: true, signal: 'SIGKILL' }).catch((cause: unknown) => {
      throw new StillRunning('a test left processes that could not be stopped', { cause });
    });
    return exited?.code;
  } finally {
    closeSync(descriptor);
  }
}

async function recordRun({
  tree,
  directory,
  mistake,
  plan,
  phase,
  build,
  stopped,
  stop,
}: {
  readonly tree: string;
  readonly directory: string;
  readonly mistake: MistakeCase;
  readonly plan: MistakePlan;
  readonly phase: Phase;
  readonly build: TreeStep;
  readonly stopped: AbortSignal;
  readonly stop: typeof stopChild;
}): Promise<RunRecord> {
  const { id, implementation, secondsPerRun: seconds } = mistake;
  const { commit } = plan.runs[phase];
  const report = join(directory, `${id}-${phase}.tests.json`);
  const log = join(directory, `${id}.log`);
  try {
    git(tree, ['checkout', '--quiet', '--detach', commit]);
    if (build({ tree, log }).status !== 0)
      return { problem: `the workspace build failed before the ${phase} run` };
    requireCheckoutAt(tree, commit);
    const limit = AbortSignal.any([AbortSignal.timeout(seconds * 1_000), stopped]);
    const started = performance.now();
    const exitCode = await exitCodeOf({ tree, command: plan.command, report, log, limit, stop });
    const milliseconds = Math.round(performance.now() - started);
    stopped.throwIfAborted();
    requireCheckoutAt(tree, commit);
    if (exitCode === undefined)
      return { problem: `the ${phase} run passed its ${seconds} second budget` };
    if (!existsSync(report))
      return { problem: `the ${phase} run exited ${exitCode} without a test report` };
    const tests: unknown = JSON.parse(readFileSync(report, 'utf8'));
    return Schema.decodeUnknownSync(runRecordSchema)({
      commit: git(tree, ['rev-parse', 'HEAD']).trim(),
      implementation: git(tree, ['hash-object', '--', implementation]).trim(),
      milliseconds,
      exitCode,
      report: tests,
    });
  } catch (cause) {
    if (cause instanceof StillRunning) throw cause;
    return { problem: messageOf(cause) };
  }
}

export async function runMistakes({
  cwd,
  directory,
  base,
  merged,
  install = installTree,
  build = buildTree(cwd),
  stopped = new AbortController().signal,
  stop = stopChild,
}: Pick<Comparison, 'base' | 'merged'> & {
  readonly cwd: string;
  readonly directory: string;
  readonly install?: TreeStep | undefined;
  readonly build?: TreeStep | undefined;
  readonly stopped?: AbortSignal | undefined;
  readonly stop?: typeof stopChild | undefined;
}): Promise<void> {
  const planned = planMistakes({ cwd, directory, base, merged });
  const evidenceParent = dirname(dirname(directory));
  removeStaleCheckouts(
    cwd,
    (checkout) =>
      basename(checkout) === 'checkout' &&
      basename(dirname(checkout)) === evidenceName &&
      dirname(dirname(dirname(checkout))) === evidenceParent,
  );
  writeFileSync(join(directory, 'owner'), ownerRecord(), { mode: 0o600 });
  const checkout = join(directory, 'checkout');
  git(cwd, ['worktree', 'add', '--detach', '--quiet', checkout, merged]);
  try {
    const tree = realpathSync(checkout);
    if (install({ tree, log: join(directory, 'install.log') }).status !== 0)
      throw new Error('pnpm install --frozen-lockfile failed in the isolated checkout');
    for (const { mistake, plan } of planned) {
      if ('problem' in plan) continue;
      for (const phase of phases) {
        stopped.throwIfAborted();
        const record = await recordRun({
          tree,
          directory,
          mistake,
          plan,
          phase,
          build,
          stopped,
          stop,
        });
        writeFileSync(join(directory, `${mistake.id}-${phase}.json`), JSON.stringify(record), {
          mode: 0o600,
        });
        if ('problem' in proofOf(phase, record, mistake, plan)) break;
      }
    }
  } finally {
    git(cwd, ['worktree', 'remove', '--force', checkout]);
  }
}

if (import.meta.main) {
  const [base, merged, directory] = process.argv.slice(2);
  if (base === undefined || merged === undefined || directory === undefined)
    throw new Error('Expected a base, a merged commit and an evidence directory');
  await runUntilTermination(async (stopped) => {
    await runMistakes({
      cwd: process.cwd(),
      base,
      merged,
      directory: realpathSync(directory),
      stopped,
    });
    return 0;
  });
}
