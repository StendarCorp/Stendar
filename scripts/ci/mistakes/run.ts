import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { Schema } from 'effect';

import { posixCommand } from '../../../control/src/contracts/shell-words.ts';
import { childExit, stopChild } from '../../../control/src/resources/process-signal.ts';
import { enumerateWorkspacePackages } from '../../open-source/check-readiness-classifications.ts';
import { buildTree, installTree, owningWorkspace, type TreeStep } from '../prove-fix.ts';
import { ownerRecord, removeStaleCheckouts, withoutImplicitInstall } from '../run-static-checks.ts';
import { createTypeScriptImportResolver } from '../typescript-import-resolver.ts';
import {
  applyEdit,
  decodeCases,
  earlierCases,
  registryPath,
  selectCases,
  type MistakeCase,
  type SelectedCase,
} from './cases.ts';
import {
  controlProblem,
  inconclusive,
  judgeEdited,
  judgeRestored,
  testOutcome,
  testReportSchema,
  type Judgment,
  type Observation,
  type Phase,
} from './judge.ts';
import { reportVariable, treeVariable } from './reporter.ts';

const runnerEntries = ['scripts/ci/mistakes/run.ts', 'scripts/ci/mistakes/reporter.ts'];
const reporter = join(import.meta.dirname, 'reporter.ts');
const evidenceName = 'mistake-cases';

type RunRecord = ReturnType<typeof testOutcome> & {
  readonly milliseconds: number;
  readonly report: string;
};

interface CaseReport extends Judgment {
  readonly id: string;
  readonly selectedBy: SelectedCase['selectedBy'];
  readonly implementation: string;
  readonly edit: MistakeCase['edit'];
  readonly command: string | null;
  readonly assertion: MistakeCase['assertion'];
  readonly difference: MistakeCase['difference'];
  readonly unaffected: MistakeCase['unaffected'];
  readonly runs: Readonly<Partial<Record<Phase, RunRecord>>>;
}

export interface MistakeReport {
  readonly base: string;
  readonly head: string;
  readonly merged: string;
  readonly setupMilliseconds: number;
  readonly checkoutRemoved: boolean;
  readonly cases: readonly CaseReport[];
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const listed = (output: string): string[] => output.split('\0').filter(Boolean);

const registryAt = (cwd: string, commit: string): string =>
  listed(git(cwd, 'ls-tree', '-z', '--name-only', commit, '--', registryPath)).length === 0
    ? '{"cases":[]}'
    : git(cwd, 'show', `${commit}:${registryPath}`);

function runnerFiles(repoRoot: string): string[] {
  const resolver = createTypeScriptImportResolver({ repoRoot });
  const files = new Set<string>();
  const pending = runnerEntries.filter((file) => existsSync(join(repoRoot, file)));
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const edge of resolver.resolve(file))
      if (edge.kind === 'repository' && !edge.typeOnly) pending.push(edge.resolvedFile);
  }
  return [...files];
}

interface TestCommand {
  readonly directory: string;
  readonly args: readonly string[];
  readonly shown: string;
}

const escaped = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

const only = (tests: readonly string[]): string =>
  `^(?:${tests.map((test) => test.split(' > ').map(escaped).join('(?: >)? ')).join('|')})$`;

function testCommand(
  tree: string,
  { implementation, assertion, unaffected }: MistakeCase,
): TestCommand | null {
  const workspaces = enumerateWorkspacePackages(
    tree,
    readFileSync(join(tree, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const workspace = owningWorkspace(workspaces, assertion.file);
  if (workspace !== owningWorkspace(workspaces, implementation)) return null;
  const file = workspace ? assertion.file.slice(workspace.length + 1) : assertion.file;
  const script = workspace ? 'test' : 'test:integration';
  const filter = ['-t', only([assertion.test, ...unaffected])];
  return {
    directory: join(tree, workspace),
    args: ['pnpm', 'run', script, file, ...filter, `--reporter=${reporter}`],
    shown: posixCommand([
      'corepack',
      'pnpm',
      ...(workspace ? ['--dir', workspace] : []),
      'run',
      script,
      file,
      ...filter,
    ]),
  };
}

async function observe({
  tree,
  command,
  report,
  log,
  seconds,
}: {
  readonly tree: string;
  readonly command: TestCommand;
  readonly report: string;
  readonly log: string;
  readonly seconds: number;
}): Promise<Observation> {
  const descriptor = openSync(log, 'a', 0o600);
  try {
    const child = spawn('corepack', [...command.args], {
      cwd: command.directory,
      env: { ...withoutImplicitInstall(), [reportVariable]: report, [treeVariable]: tree },
      stdio: ['ignore', descriptor, descriptor],
      detached: true,
    });
    await once(child, 'spawn');
    let timer: NodeJS.Timeout | undefined;
    const exited = await Promise.race([
      childExit(child),
      new Promise<undefined>((expire) => {
        timer = setTimeout(expire, seconds * 1_000, undefined);
      }),
    ]);
    clearTimeout(timer);
    if (exited === undefined) {
      await stopChild(child, { group: true, signal: 'SIGKILL' });
      return { kind: 'timed-out', seconds };
    }
    if (!existsSync(report)) return { kind: 'no-report', exitCode: exited.code };
    return {
      kind: 'reported',
      exitCode: exited.code,
      report: Schema.decodeUnknownSync(testReportSchema)(JSON.parse(readFileSync(report, 'utf8'))),
    };
  } finally {
    closeSync(descriptor);
  }
}

const treeProblem = (tree: string): string | undefined => {
  const status = git(tree, 'status', '--porcelain=v1', '-z');
  return status === '' ? undefined : `the isolated checkout is not clean: ${listed(status)[0]}`;
};

const describeCase = ({ mistake, selectedBy }: SelectedCase) => {
  const { id, implementation, edit, assertion, difference, unaffected } = mistake;
  return { id, selectedBy, implementation, edit, assertion, difference, unaffected };
};

const failureOf = (cause: unknown): Judgment =>
  inconclusive(cause instanceof Error ? cause.message : String(cause));

async function judgeInTree({
  tree,
  directory,
  mistake,
  command,
  runs,
}: {
  readonly tree: string;
  readonly directory: string;
  readonly mistake: MistakeCase;
  readonly command: TestCommand;
  readonly runs: Partial<Record<Phase, RunRecord>>;
}): Promise<Judgment> {
  const { id, implementation, edit, assertion } = mistake;
  const path = join(tree, implementation);
  const original = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const mistaken = applyEdit(original, edit);
  if (mistaken === null)
    return inconclusive(`the edit does not apply exactly once to ${implementation}`);
  const observed = async (phase: Phase): Promise<Observation> => {
    const report = join(directory, `${id}-${phase}.json`);
    const started = performance.now();
    const observation = await observe({
      tree,
      command,
      report,
      log: join(directory, `${id}.log`),
      seconds: mistake.secondsPerRun,
    });
    runs[phase] = {
      ...testOutcome(observation, assertion),
      milliseconds: Math.round(performance.now() - started),
      report,
    };
    return observation;
  };
  const dirtyBefore = treeProblem(tree);
  if (dirtyBefore !== undefined) return inconclusive(dirtyBefore);
  const clean = await observed('clean');
  const problem = controlProblem('clean', clean, mistake);
  if (problem !== undefined) return inconclusive(problem);
  let edited: Observation;
  try {
    writeFileSync(path, mistaken);
    edited = await observed('edited');
  } finally {
    writeFileSync(path, original);
  }
  const dirtyAfter = treeProblem(tree);
  if (dirtyAfter !== undefined) return inconclusive(dirtyAfter);
  const judged = judgeEdited(mistake, { clean, edited });
  if (judged.outcome === 'inconclusive') return judged;
  const restored = await observed('restored');
  return judgeRestored(mistake, { clean, restored }, judged);
}

async function runCase({
  tree,
  directory,
  selected: { mistake, selectedBy },
}: {
  readonly tree: string;
  readonly directory: string;
  readonly selected: SelectedCase;
}): Promise<CaseReport> {
  const command = testCommand(tree, mistake);
  const runs: Partial<Record<Phase, RunRecord>> = {};
  const judgment = command
    ? await judgeInTree({ tree, directory, mistake, command, runs }).catch(failureOf)
    : inconclusive('the edit is in another package than the test, which loads the built copy');
  return {
    ...describeCase({ mistake, selectedBy }),
    ...judgment,
    command: command?.shown ?? null,
    runs,
  };
}

export async function runMistakeCases({
  cwd,
  base,
  head,
  merged,
  directory,
  install = installTree,
  build = buildTree(cwd),
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly merged: string;
  readonly directory: string;
  readonly install?: TreeStep | undefined;
  readonly build?: TreeStep | undefined;
}): Promise<MistakeReport> {
  const selected = selectCases({
    cases: decodeCases(registryAt(cwd, merged)),
    earlier: earlierCases(registryAt(cwd, base)),
    changed: listed(git(cwd, 'diff', '--no-renames', '--name-only', '-z', base, merged, '--')),
    runnerFiles: runnerFiles(cwd),
  });
  const comparison = { base, head, merged };
  if (selected.length === 0)
    return { ...comparison, setupMilliseconds: 0, checkoutRemoved: true, cases: [] };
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
  const started = performance.now();
  const setup = (): string => {
    git(cwd, 'worktree', 'add', '--detach', '--quiet', checkout, merged);
    const tree = realpathSync(checkout);
    const log = join(directory, 'setup.log');
    if (install({ tree, log }).status !== 0)
      throw new Error('pnpm install --frozen-lockfile failed in the isolated checkout');
    if (build({ tree, log }).status !== 0)
      throw new Error('the workspace build failed in the isolated checkout');
    return tree;
  };
  const cases: CaseReport[] = [];
  let setupMilliseconds = 0;
  try {
    const tree = setup();
    setupMilliseconds = Math.round(performance.now() - started);
    for (const each of selected) cases.push(await runCase({ tree, directory, selected: each }));
  } catch (cause) {
    for (const each of selected.slice(cases.length))
      cases.push({ ...describeCase(each), ...failureOf(cause), command: null, runs: {} });
  }
  const removal = spawnSync('git', ['worktree', 'remove', '--force', checkout], { cwd });
  return { ...comparison, setupMilliseconds, checkoutRemoved: removal.status === 0, cases };
}

if (import.meta.main) {
  const [base, head, merged, directory] = process.argv.slice(2);
  if (base === undefined || head === undefined || merged === undefined || directory === undefined)
    throw new Error('Expected a base, a head, a merged commit and an evidence directory');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const report = await runMistakeCases({
    cwd: process.cwd(),
    base,
    head,
    merged,
    directory: realpathSync(directory),
  });
  writeFileSync(join(directory, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
}
