import { execFileSync, spawn } from 'node:child_process';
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
import { ownerRecord, removeStaleCheckouts } from '../run-static-checks.ts';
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
  phaseProblem,
  testOutcome,
  testReportSchema,
  type Observation,
  type Phase,
  type RunRecord,
} from './judge.ts';
import {
  mistakeReportSchema,
  testEnvironment,
  type Comparison,
  type MistakeReport,
} from './report.ts';
import { reportVariable, treeVariable } from './reporter.ts';

const runnerEntries = ['scripts/ci/mistakes/run.ts', 'scripts/ci/mistakes/reporter.ts'];
const reporter = join(import.meta.dirname, 'reporter.ts');
const evidenceName = 'mistake-cases';

const git = (
  cwd: string,
  args: readonly string[],
  { input, index }: { readonly input?: string; readonly index?: string } = {},
): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    input,
    env: { ...testEnvironment(), ...(index === undefined ? {} : { GIT_INDEX_FILE: index }) },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const listed = (output: string): string[] => output.split('\0').filter(Boolean);

const registryAt = (cwd: string, commit: string): string =>
  git(cwd, ['ls-tree', commit, '--', registryPath]) === ''
    ? '{"cases":[]}'
    : git(cwd, ['show', `${commit}:${registryPath}`]);

function mistakenCommit(
  tree: string,
  merged: string,
  index: string,
  { implementation, edit }: MistakeCase,
): string {
  const [entry = ''] = listed(git(tree, ['ls-tree', '-z', merged, '--', implementation]));
  const [, mode, blob] = /^(100644|100755) blob ([a-f0-9]+)\t/u.exec(entry) ?? [];
  if (mode === undefined || blob === undefined)
    throw new Error(`${implementation} is not a regular file in the commit under test`);
  const mistaken = applyEdit(git(tree, ['cat-file', 'blob', blob]), edit);
  if (mistaken === null)
    throw new Error(`the edit does not apply exactly once to ${implementation}`);
  const written = git(tree, ['hash-object', '-w', '--stdin'], { input: mistaken }).trim();
  git(tree, ['read-tree', merged], { index });
  git(tree, ['update-index', '--cacheinfo', `${mode},${written},${implementation}`], { index });
  return git(tree, [
    '-c',
    'user.name=verify-change',
    '-c',
    'user.email=verify-change@localhost',
    'commit-tree',
    '--no-gpg-sign',
    '-p',
    merged,
    '-m',
    'Registered mistake',
    git(tree, ['write-tree'], { index }).trim(),
  ]).trim();
}

function requireCheckoutAt(tree: string, commit: string): void {
  const [changed] = listed(git(tree, ['status', '--porcelain=v1', '-z']));
  if (changed !== undefined) throw new Error(`the isolated checkout is not clean: ${changed}`);
  if (git(tree, ['rev-parse', 'HEAD']).trim() !== commit)
    throw new Error('the isolated checkout is on another commit');
}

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
      env: { ...testEnvironment(), [reportVariable]: report, [treeVariable]: tree },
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

type Judgment = MistakeReport['cases'][number]['judgment'];
type Runs = Partial<Record<Phase, RunRecord>>;

const inconclusive = (cause: unknown, runs: Runs): Judgment => ({
  outcome: 'inconclusive',
  detail: cause instanceof Error ? cause.message : String(cause),
  runs,
});

async function judgeMistake({
  tree,
  directory,
  merged,
  mistake,
  command,
}: {
  readonly tree: string;
  readonly directory: string;
  readonly merged: string;
  readonly mistake: MistakeCase;
  readonly command: TestCommand;
}): Promise<unknown> {
  const { id, implementation, assertion } = mistake;
  const runs: Runs = {};
  const run = async (phase: Phase, commit: string): Promise<void> => {
    git(tree, ['checkout', '--quiet', '--detach', commit]);
    requireCheckoutAt(tree, commit);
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
      commit,
      implementation: git(tree, ['hash-object', '--', implementation]).trim(),
      milliseconds: Math.round(performance.now() - started),
      report,
    };
    requireCheckoutAt(tree, commit);
    const problem = phaseProblem(phase, observation, mistake);
    if (problem !== undefined) throw new Error(problem);
  };
  try {
    const mistaken = mistakenCommit(tree, merged, join(directory, `${id}.index`), mistake);
    await run('clean', merged);
    await run('edited', mistaken);
    await run('restored', merged);
  } catch (cause) {
    return inconclusive(cause, runs);
  }
  return runs.edited?.outcome === 'passed'
    ? { outcome: 'survived', detail: 'the named test passes with the mistake in place', runs }
    : {
        outcome: 'caught',
        detail: 'the named test fails with exactly the registered difference',
        runs,
      };
}

export async function judgeMistakes({
  cwd,
  directory,
  install = installTree,
  build = buildTree(cwd),
  ...comparison
}: Comparison & {
  readonly cwd: string;
  readonly directory: string;
  readonly install?: TreeStep | undefined;
  readonly build?: TreeStep | undefined;
}): Promise<MistakeReport> {
  const { base, merged } = comparison;
  const changed = git(cwd, ['diff', '--no-renames', '--name-only', '-z', base, merged, '--']);
  const selected = selectCases({
    cases: decodeCases(registryAt(cwd, merged)),
    earlier: earlierCases(registryAt(cwd, base)),
    changed: listed(changed),
    runnerFiles: runnerFiles(cwd),
  });
  if (selected.length === 0) return { ...comparison, setupMilliseconds: 0, cases: [] };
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
  git(cwd, ['worktree', 'add', '--detach', '--quiet', checkout, merged]);
  const setup = (): string => {
    const tree = realpathSync(checkout);
    const log = join(directory, 'setup.log');
    if (install({ tree, log }).status !== 0)
      throw new Error('pnpm install --frozen-lockfile failed in the isolated checkout');
    if (build({ tree, log }).status !== 0)
      throw new Error('the workspace build failed in the isolated checkout');
    return tree;
  };
  const judged = async (tree: string, mistake: SelectedCase) => {
    const command = testCommand(tree, mistake);
    const judgment = command
      ? await judgeMistake({ tree, directory, merged, mistake, command })
      : inconclusive(
          'the edit is in another package than the test, which loads the built copy',
          {},
        );
    return { ...mistake, command: command?.shown ?? null, judgment };
  };
  const cases: unknown[] = [];
  let setupMilliseconds = 0;
  try {
    const tree = setup();
    setupMilliseconds = Math.round(performance.now() - started);
    for (const mistake of selected) cases.push(await judged(tree, mistake));
  } catch (cause) {
    for (const mistake of selected.slice(cases.length))
      cases.push({ ...mistake, command: null, judgment: inconclusive(cause, {}) });
  }
  git(cwd, ['worktree', 'remove', '--force', checkout]);
  return Schema.decodeUnknownSync(mistakeReportSchema)({ ...comparison, setupMilliseconds, cases });
}

if (import.meta.main) {
  const [base, head, merged, directory] = process.argv.slice(2);
  if (base === undefined || head === undefined || merged === undefined || directory === undefined)
    throw new Error('Expected a base, a head, a merged commit and an evidence directory');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const report = await judgeMistakes({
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
