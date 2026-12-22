#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

import { processRunning, recordProcess } from '../../control/src/resources/process-signal.ts';

export const WORKFLOW_PATH = '.github/workflows/ci.yml';

const setup = 'CI job setup';
const gitleaks =
  'merging needs the green secret scan from the pull request CI run, so verify:change does not repeat the gitleaks scan';

const stepsLeftToGitHub = {
  'secret-scan': {
    'Scan the working tree and check that gitleaks read every tracked file': gitleaks,
    'Scan git history': gitleaks,
    'Check workflow action version tags':
      'the live lookup uses the built-in workflow token, and verify:change runs the offline checks in scripts/security/check-workflow-action-tags.test.ts',
  },
  'pull-request-static': {},
  'pull-request-model': {},
} satisfies Record<string, Record<string, string>>;

export interface LeftToGitHub {
  readonly check: string;
  readonly jobs: readonly string[];
  readonly because: string;
}

export const stepsOnlyGitHubRuns: readonly LeftToGitHub[] = Object.entries(
  stepsLeftToGitHub,
).flatMap(([job, steps]) =>
  Object.entries(steps).map(([check, because]) => ({ check, jobs: [job], because })),
);

type Commit = 'base' | 'head';

export interface StaticCheck {
  readonly job: string;
  readonly name: string;
  readonly run: string;
  readonly commits: Readonly<Record<string, Commit>>;
  readonly packages: boolean;
}

interface Checkout {
  readonly directory?: string;
  readonly error?: string;
}

export interface ComparedCommits {
  readonly base?: string | undefined;
  readonly head?: string | undefined;
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value === null ||
    value === undefined
  )
    return String(value);
  if (Array.isArray(value))
    return value
      .map((item: unknown) => (item === null || item === undefined ? '' : textOf(item)))
      .join(',');
  if (value instanceof Date) return value.toString();
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return Function.prototype.toString.call(value);
  return '[object Object]';
};

export const withoutImplicitInstall = (): Record<string, string | undefined> => ({
  ...process.env,
  pnpm_config_verify_deps_before_run: 'false',
});

export const notChecks = {
  'secret-scan': {
    'Start the job clock': setup,
    Checkout: setup,
    'Setup Node.js for security helpers': setup,
    'Resolve pinned gitleaks': gitleaks,
    'Install pinned gitleaks': gitleaks,
    ...stepsLeftToGitHub['secret-scan'],
    'Run the indicator-of-compromise scanner and gitleaks on their fixtures':
      'the step needs gitleaks on PATH, and verify:change runs the same fixtures with the pinned gitleaks in scripts/security/scanner-fixtures.test.ts',
    'Check the job stayed inside its time budget': setup,
  },
  'pull-request-static': {
    ...stepsLeftToGitHub['pull-request-static'],
    'Start the job clock': setup,
    Checkout: setup,
    'Setup pnpm': setup,
    'Setup Node.js': setup,
    'Install the pinned Corepack': setup,
    'Restore the pnpm store': setup,
    'Install Linux native dependency headers': setup,
    'Locate the pnpm store': setup,
    'Install dependencies':
      'verify:change installs a merged tree itself, and otherwise runs in a checkout installed before the run',
    'Select affected work': setup,
    'Check executable verification for changed interfaces':
      'verify:change already ran the feature verification check on the proposed change',
    'Lint workspace': 'verify:change lints the whole merged tree in its own step',
    'Format workspace': 'verify:change checks the format of the whole merged tree in its own step',
    'Typecheck affected packages': 'verify:change typechecks the merged tree in its own step',
    'Lint type-aware affected packages': 'verify:change runs the type-aware lint in its own step',
    'Check the generated daemon log error names':
      'verify:change runs the generated daemon log error names check in its own step',
    'Check the job stayed inside its time budget': setup,
  },
  'pull-request-model': {
    ...stepsLeftToGitHub['pull-request-model'],
    'Start the job clock': setup,
    Checkout: setup,
    'Restore protected model setup': setup,
    'Prepare protected model drivers':
      'hosted bootstrap reads model data from the PR and drivers from the protected base; local verification tests the merged tree',
    'Setup Node.js': setup,
    'Check the job stayed inside its time budget': setup,
  },
};

const installCommand = 'corepack pnpm install --frozen-lockfile';

const installs = (step: unknown): boolean => {
  const run = field(step, 'run');
  return (
    typeof step === 'object' &&
    step !== null &&
    typeof run === 'string' &&
    run.trim() === installCommand &&
    Object.keys(step).every((key) => key === 'name' || key === 'run')
  );
};

export const processStartTime = (pid: number): string | null =>
  recordProcess(pid)?.startTime ?? null;

const processSpace = (): string | null => {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return null;
  }
};

export const ownerRecord = (): string =>
  `${JSON.stringify({
    pid: process.pid,
    startTime: processStartTime(process.pid),
    host: hostname(),
    space: processSpace(),
  })}\n`;

const recordedOwner = (
  path: string,
): { readonly kind: 'record'; readonly owner: unknown } | { readonly kind: 'unreadable' } => {
  try {
    return { kind: 'record', owner: JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return { kind: 'unreadable' };
  }
};

const deadOwner = (path: string): boolean => {
  const read = recordedOwner(path);
  if (read.kind === 'unreadable') return false;
  const { owner } = read;
  const pid = field(owner, 'pid');
  const startTime = field(owner, 'startTime');
  return (
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    field(owner, 'host') === hostname() &&
    field(owner, 'space') === processSpace() &&
    !processRunning(typeof startTime === 'string' ? { pid, startTime } : pid)
  );
};

const removeWorktree = (cwd: string, directory: string, ...force: string[]): void => {
  spawnSync('git', ['worktree', 'remove', ...force, directory], { cwd });
  rmSync(directory, { recursive: true, force: true });
};

const removeLeftover = (cwd: string, directory: string): void =>
  removeWorktree(cwd, directory, '-f', '-f');

export function removeStaleCheckouts(
  cwd: string,
  ours: (directory: string) => boolean,
  remove: (cwd: string, directory: string) => void = removeLeftover,
): void {
  const listed = spawnSync('git', ['worktree', 'list', '--porcelain', '-z'], {
    cwd,
    encoding: 'utf8',
  });
  if (listed.status !== 0) return;
  for (const field of listed.stdout.split('\0')) {
    if (!field.startsWith('worktree ')) continue;
    const directory = field.slice('worktree '.length);
    if (ours(directory) && deadOwner(join(dirname(directory), 'owner'))) remove(cwd, directory);
  }
}

const checkoutPrefix = 'stendar-static-checks-';

const staticCheckout = (directory: string): boolean =>
  basename(directory) === 'checkout' && basename(dirname(directory)).startsWith(checkoutPrefix);

const removeStaticCheckout = (cwd: string, directory: string, ...force: string[]): void => {
  removeWorktree(cwd, directory, ...force);
  rmSync(dirname(directory), { recursive: true, force: true });
};

const removeStaticLeftover = (cwd: string, directory: string): void =>
  removeStaticCheckout(cwd, directory, '-f', '-f');

const withoutInstalledPackages = (): Record<string, string | undefined> => {
  const { NODE_PATH: _nodePath, ...env } = withoutImplicitInstall();
  env.PATH = (env.PATH ?? '')
    .split(delimiter)
    .filter((entry) => entry && !entry.split(sep).includes('node_modules'))
    .join(delimiter);
  return env;
};

const reachablePackages = (directory: string): string | null => {
  for (let current = directory; ; current = dirname(current)) {
    if (existsSync(join(current, 'node_modules'))) return join(current, 'node_modules');
    if (dirname(current) === current) return null;
  }
};

const cleanCheckout = (cwd: string): Checkout => {
  const git = (...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  const top = git('rev-parse', '--show-toplevel');
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(cwd))
    return { error: `${cwd} is not the top of a git checkout` };
  const status = git('status', '--porcelain=v1', '--untracked-files=no');
  if (status.status !== 0 || status.stdout !== '')
    return {
      error:
        'the checkout has tracked edits that are not committed, and a check before the install runs on the commit: commit them and run again',
    };
  removeStaleCheckouts(cwd, staticCheckout, removeStaticLeftover);
  const parent = mkdtempSync(join(tmpdir(), checkoutPrefix));
  writeFileSync(join(parent, 'owner'), ownerRecord(), { mode: 0o600 });
  const directory = join(parent, 'checkout');
  const added = git(
    '-c',
    'core.hooksPath=/dev/null',
    'worktree',
    'add',
    '--detach',
    '--quiet',
    directory,
    'HEAD',
  );
  if (added.status !== 0) {
    rmSync(parent, { recursive: true, force: true });
    return { error: `git worktree add could not make a clean checkout of HEAD: ${added.stderr}` };
  }
  const packages = reachablePackages(directory);
  if (packages) return { directory, error: `the clean checkout can reach ${packages}` };
  return { directory };
};

const comparedCommits = new Map<unknown, Commit>([
  ['${{ github.event.pull_request.base.sha }}', 'base'],
  ['${{ needs.review-plan.outputs.policy_base }}', 'base'],
  ['${{ github.event.pull_request.head.sha }}', 'head'],
  [
    "${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || github.event.pull_request.base.sha }}",
    'base',
  ],
  [
    "${{ github.event_name == 'merge_group' && github.event.merge_group.head_sha || github.event.pull_request.head.sha }}",
    'head',
  ],
]);

const unreproducible = ['if', 'working-directory', 'continue-on-error', 'uses'];

const environmentOf = (env: unknown, names: Record<string, Commit>, blocked: string[]): void => {
  const entries: [string, unknown][] = env === undefined || env === null ? [] : Object.entries(env);
  for (const [name, value] of entries) {
    const commit = comparedCommits.get(value);
    if (commit !== undefined) names[name] = commit;
    else blocked.push(`env ${name}`);
  }
};

const stepName = (step: unknown): string => {
  const name = field(step, 'name');
  return typeof name === 'string'
    ? name
    : textOf(field(step, 'run') ?? field(step, 'uses') ?? 'unnamed');
};

export function readStaticChecks(cwd: string): StaticCheck[] {
  const workflow: unknown = load(readFileSync(join(cwd, WORKFLOW_PATH), 'utf8'));
  const checks: StaticCheck[] = [];
  for (const [job, skipped] of Object.entries(notChecks)) {
    const definition = field(field(workflow, 'jobs'), job);
    const steps = field(definition, 'steps');
    if (!Array.isArray(steps)) throw new TypeError(`${WORKFLOW_PATH} has no ${job} job steps`);
    const jobSteps: readonly unknown[] = steps;
    for (const [index, step] of jobSteps.entries()) {
      const name = stepName(step);
      if (Object.hasOwn(skipped, name)) continue;
      const names: Record<string, Commit> = {};
      if (typeof step !== 'object' || step === null)
        throw new TypeError(`${WORKFLOW_PATH} ${job} step ${index + 1} is not a mapping`);
      const blocked = unreproducible.filter((key) => key in step);
      const run = field(step, 'run');
      if (typeof run !== 'string') blocked.push('no run');
      else if (run.includes('${{')) blocked.push('an expression in run');
      if ((field(step, 'shell') ?? 'bash') !== 'bash') blocked.push('shell');
      if (field(workflow, 'defaults') !== undefined || field(definition, 'defaults') !== undefined)
        blocked.push('defaults on its workflow or job');
      environmentOf(field(workflow, 'env'), names, blocked);
      environmentOf(field(definition, 'env'), names, blocked);
      environmentOf(field(step, 'env'), names, blocked);
      if (blocked.length)
        throw new TypeError(
          `${job} step "${name}" sets ${blocked.join(', ')}, which a local run of the check cannot reproduce. Make the step a plain bash check whose only env values are the pull request base and head SHAs, or list it in notChecks in scripts/ci/run-static-checks.ts with the reason verify:change does not need it.`,
        );
      if (typeof run !== 'string') continue;
      checks.push({
        job,
        name,
        run,
        commits: names,
        packages: jobSteps.slice(0, index).some(installs),
      });
    }
  }
  return checks;
}

export function runStaticChecks(cwd: string, compared: ComparedCommits = {}): string[] {
  const failed: string[] = [];
  const checkouts = new Map<string, Checkout>();
  try {
    for (const check of readStaticChecks(cwd)) runCheck(cwd, compared, check, checkouts, failed);
  } finally {
    for (const checkout of checkouts.values())
      if (checkout.directory) removeStaticCheckout(cwd, checkout.directory, '--force');
  }
  if (failed.length) process.stdout.write(`static checks failed: ${failed.join('; ')}\n`);
  return failed;
}

function runCheck(
  cwd: string,
  compared: ComparedCommits,
  check: StaticCheck,
  checkouts: Map<string, Checkout>,
  failed: string[],
): void {
  process.stdout.write(`static check (${check.job}): ${check.name}\n`);
  const missing = [...new Set(Object.values(check.commits))].filter(
    (commit) => compared[commit] === undefined,
  );
  if (missing.length) {
    process.stdout.write(
      `${check.name} needs the compared ${missing.join(' and ')} commit: run node scripts/ci/run-static-checks.ts <base-sha> <head-sha>\n`,
    );
    failed.push(check.name);
    return;
  }
  let checkout: Checkout = { directory: cwd };
  if (!check.packages) {
    const existing = checkouts.get(check.job) ?? cleanCheckout(cwd);
    checkouts.set(check.job, existing);
    checkout = existing;
  }
  if (checkout.error) {
    process.stdout.write(
      `${check.name} runs before its job installs dependencies, so it runs in a clean checkout of the commit, and ${checkout.error}\n`,
    );
    failed.push(check.name);
    return;
  }
  const env = check.packages ? withoutImplicitInstall() : withoutInstalledPackages();
  if (check.job === 'pull-request-model') env.STENDAR_FORMAL_DIR = 'formal';
  for (const [name, commit] of Object.entries(check.commits)) env[name] = compared[commit];
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', check.run], {
    cwd: checkout.directory,
    env,
    stdio: 'inherit',
  });
  if (result.status !== 0 || result.error) failed.push(check.name);
}

function isDirectInvocation(): boolean {
  const invokedPath = process.argv[1];
  if (!invokedPath) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(invokedPath)).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  const [base, head] = process.argv.slice(2);
  process.exitCode = runStaticChecks(process.cwd(), { base, head }).length ? 1 : 0;
}
