import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { posixCommand } from '../../../control/src/contracts/shell-words.ts';
import { enumerateWorkspacePackages } from '../../open-source/check-readiness-classifications.ts';
import { owningWorkspace } from '../prove-fix.ts';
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

export const phases = ['clean', 'edited', 'restored'] as const;
export type Phase = (typeof phases)[number];

export interface Comparison {
  readonly base: string;
  readonly head: string;
  readonly merged: string;
}

interface PlannedRun {
  readonly commit: string;
  readonly implementation: string;
}

interface TestCommand {
  readonly workspace: string;
  readonly args: readonly [script: string, ...rest: string[]];
  readonly shown: string;
}

export interface MistakePlan {
  readonly command: TestCommand;
  readonly runs: Readonly<Record<Phase, PlannedRun>>;
}

export interface PlannedMistake {
  readonly mistake: SelectedCase;
  readonly plan: MistakePlan | { readonly problem: string };
}

const runnerEntries = ['report.ts', 'run.ts', 'reporter.ts'].map(
  (file) => `scripts/ci/mistakes/${file}`,
);

const toolVariables = [
  'PATH',
  'HOME',
  'TMPDIR',
  'CI',
  'COREPACK_HOME',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'PNPM_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'pnpm_config_cache_dir',
  'npm_config_cache',
  'npm_config_nodedir',
  'DO_NOT_TRACK',
  'TURBO_TELEMETRY_DISABLED',
];
const downloadVariables = [
  'NPM_CONFIG_USERCONFIG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
];

const only = (names: readonly string[]): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    names
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  ),
  pnpm_config_verify_deps_before_run: 'false',
});

export const testEnvironment = () => only(toolVariables);
export const setupEnvironment = () => only([...toolVariables, ...downloadVariables]);

export const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const git = (
  cwd: string,
  args: readonly string[],
  {
    input,
    variables = {},
  }: { readonly input?: string; readonly variables?: Readonly<Record<string, string>> } = {},
): string =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    input,
    env: { ...testEnvironment(), ...variables },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

export const listed = (output: string): string[] => output.split('\0').filter(Boolean);

const registryAt = (cwd: string, commit: string): string =>
  git(cwd, ['ls-tree', commit, '--', registryPath]) === ''
    ? '{"cases":[]}'
    : git(cwd, ['show', `${commit}:${registryPath}`]);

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

const madeBy = (role: 'AUTHOR' | 'COMMITTER') => ({
  [`GIT_${role}_NAME`]: 'verify-change',
  [`GIT_${role}_EMAIL`]: 'verify-change@localhost',
  [`GIT_${role}_DATE`]: '2000-01-01T00:00:00Z',
});

function plannedRuns(
  cwd: string,
  merged: string,
  index: string,
  { implementation, edit }: MistakeCase,
): MistakePlan['runs'] {
  const [entry = ''] = listed(git(cwd, ['ls-tree', '-z', merged, '--', implementation]));
  const [, mode, blob] = /^(100644|100755) blob ([a-f0-9]+)\t/u.exec(entry) ?? [];
  if (mode === undefined || blob === undefined)
    throw new Error(`${implementation} is not a regular file in the commit under test`);
  const mistaken = applyEdit(git(cwd, ['cat-file', 'blob', blob]), edit);
  if (mistaken === null)
    throw new Error(`the edit does not apply exactly once to ${implementation}`);
  const written = git(cwd, ['hash-object', '-w', '--stdin'], { input: mistaken }).trim();
  const variables = { GIT_INDEX_FILE: index, ...madeBy('AUTHOR'), ...madeBy('COMMITTER') };
  git(cwd, ['read-tree', merged], { variables });
  git(cwd, ['update-index', '--cacheinfo', `${mode},${written},${implementation}`], { variables });
  const tree = git(cwd, ['write-tree'], { variables }).trim();
  const commit = git(
    cwd,
    ['commit-tree', '--no-gpg-sign', '-p', merged, '-m', 'Registered mistake', tree],
    { variables },
  ).trim();
  const clean = { commit: merged, implementation: blob };
  return { clean, edited: { commit, implementation: written }, restored: clean };
}

const escaped = (text: string): string => text.replaceAll(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

const matchingOnly = (tests: readonly string[]): string =>
  `^(?:${tests.map((test) => test.split(' > ').map(escaped).join('(?: >)? ')).join('|')})$`;

function testCommand(cwd: string, { assertion, unaffected }: MistakeCase): TestCommand {
  const workspaces = enumerateWorkspacePackages(
    cwd,
    readFileSync(join(cwd, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const workspace = owningWorkspace(workspaces, assertion.file);
  const file = workspace ? assertion.file.slice(workspace.length + 1) : assertion.file;
  const script = workspace ? 'test' : 'test:integration';
  const args = [script, file, '-t', matchingOnly([assertion.test, ...unaffected])] as const;
  return {
    workspace,
    args,
    shown: posixCommand([
      'corepack',
      'pnpm',
      ...(workspace ? ['--dir', workspace] : []),
      'run',
      ...args,
    ]),
  };
}

export function planMistakes({
  cwd,
  directory,
  base,
  merged,
}: Pick<Comparison, 'base' | 'merged'> & {
  readonly cwd: string;
  readonly directory: string;
}): PlannedMistake[] {
  const changed = git(cwd, ['diff', '--no-renames', '--name-only', '-z', base, merged, '--']);
  const selected = selectCases({
    cases: decodeCases(registryAt(cwd, merged)),
    earlier: earlierCases(registryAt(cwd, base)),
    changed: listed(changed),
    runnerFiles: runnerFiles(cwd),
  });
  return selected.map((mistake): PlannedMistake => {
    try {
      const runs = plannedRuns(cwd, merged, join(directory, `${mistake.id}.index`), mistake);
      return { mistake, plan: { command: testCommand(cwd, mistake), runs } };
    } catch (cause) {
      return { mistake, plan: { problem: messageOf(cause) } };
    }
  });
}
