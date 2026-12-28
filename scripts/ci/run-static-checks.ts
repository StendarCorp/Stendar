#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { addAbortListener } from 'node:events';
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
import { load } from 'js-yaml';

import {
  processGroupState,
  processMayRun,
  recordProcess,
  stopChild,
} from '../../control/src/resources/process-signal.ts';
import { holdTermination } from '../../control/src/resources/termination.ts';

export const WORKFLOW_PATH = '.github/workflows/ci.yml';

const setup = 'CI job setup';
const gitleaks =
  'merging needs the green secret scan from the pull request CI run, so verify:change does not repeat the gitleaks scan';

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
    'Scan the working tree and check that gitleaks read every tracked file': gitleaks,
    'Run the indicator-of-compromise scanner and gitleaks on their fixtures':
      'the step needs gitleaks on PATH, and verify:change runs the same fixtures with the pinned gitleaks in scripts/security/scanner-fixtures.test.ts',
    'Scan git history': gitleaks,
    'Check workflow action version tags':
      'the live lookup uses the built-in workflow token, and verify:change runs the offline checks in scripts/security/check-workflow-action-tags.test.ts',
    'Check the job stayed inside its time budget': setup,
  },
  'pull-request-static': {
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
  if (
    typeof pid !== 'number' ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    field(owner, 'host') !== hostname() ||
    field(owner, 'space') !== processSpace()
  )
    return false;
  try {
    if (!processMayRun(pid)) return true;
    const current = recordProcess(pid);
    return (
      current !== undefined && typeof startTime === 'string' && current.startTime !== startTime
    );
  } catch {
    return false;
  }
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

const activeGroupFile = (directory: string) => join(dirname(directory), 'active-group');

const groupInUse = (path: string): boolean => {
  try {
    const marker = readFileSync(path, 'utf8');
    return !/^[1-9]\d*$/u.test(marker) || processGroupState(Number(marker)) !== 'exited';
  } catch (cause) {
    return !(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT');
  }
};

export const proofLanes = ['proof-0', 'proof-1'] as const;

export const proofWorkspaceInUse = (directory: string): boolean =>
  proofLanes.some((lane) => existsSync(join(directory, 'active-group-' + lane + '.owner')));

export const mergedCheckoutInUse = (directory: string): boolean => {
  const parent = dirname(directory);
  const owners = ['static-owner', 'proof-owner'].map((name) => join(parent, name));
  return (
    owners.some((owner) => existsSync(owner) && !deadOwner(owner)) ||
    proofWorkspaceInUse(parent) ||
    ['tests', 'checks', ...proofLanes].some((lane) =>
      groupInUse(join(parent, 'active-group-' + lane)),
    )
  );
};

const removeStaticCheckout = (cwd: string, directory: string, ...force: string[]): void => {
  if (groupInUse(activeGroupFile(directory))) return;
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

export async function runStaticChecks(
  cwd: string,
  compared: ComparedCommits = {},
  evidenceDirectory?: string,
): Promise<string[]> {
  const merged =
    evidenceDirectory && join(evidenceDirectory, 'merged') === cwd ? evidenceDirectory : undefined;
  const owner = merged && join(merged, 'static-owner');
  if (owner) writeFileSync(owner, ownerRecord(), { mode: 0o600 });
  const checks = readStaticChecks(cwd);
  const failed = new Set<StaticCheck>();
  const checkouts = new Map<string, Checkout>();
  const controller = new AbortController();
  const hold = holdTermination(() => controller.abort());
  const runTogether = async (groups: Map<string, StaticCheck[]>) => {
    const results = await Promise.allSettled(
      [...groups].map(async ([lane, steps]) => {
        const active = merged && join(merged, 'active-group-' + lane);
        for (const step of steps) {
          if (controller.signal.aborted) break;
          if (!(await runCheck(cwd, compared, step, checkouts, controller.signal, active)))
            failed.add(step);
        }
      }),
    );
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  };
  try {
    const clean = checks.filter((check) => !check.packages);
    await runTogether(Map.groupBy(clean, (check) => check.job));
    const installed = checks.filter((check) => check.packages);
    await runTogether(
      Map.groupBy(installed, (check) =>
        check.name === 'Test the Doctor and MCP documentation against the workspace' ||
        check.run.startsWith('corepack pnpm exec vitest run ')
          ? 'tests'
          : 'checks',
      ),
    );
  } finally {
    try {
      for (const checkout of checkouts.values())
        if (checkout.directory) removeStaticCheckout(cwd, checkout.directory, '--force');
    } finally {
      hold.release();
      if (owner) rmSync(owner);
    }
  }
  const names = checks.filter((check) => failed.has(check)).map((check) => check.name);
  if (names.length) process.stdout.write(`static checks failed: ${names.join('; ')}\n`);
  return names;
}

async function runCheck(
  cwd: string,
  compared: ComparedCommits,
  check: StaticCheck,
  checkouts: Map<string, Checkout>,
  signal: AbortSignal,
  installedGroup: string | undefined,
): Promise<boolean> {
  process.stdout.write(`static check (${check.job}): ${check.name}\n`);
  const missing = [...new Set(Object.values(check.commits))].filter(
    (commit) => compared[commit] === undefined,
  );
  if (missing.length) {
    process.stdout.write(
      `${check.name} needs the compared ${missing.join(' and ')} commit: run node scripts/ci/run-static-checks.ts <base-sha> <head-sha>\n`,
    );
    return false;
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
    return false;
  }
  const env = check.packages ? withoutImplicitInstall() : withoutInstalledPackages();
  if (check.job === 'pull-request-model') env.STENDAR_FORMAL_DIR = 'formal';
  for (const [name, commit] of Object.entries(check.commits)) env[name] = compared[commit];
  const active =
    !check.packages && checkout.directory ? activeGroupFile(checkout.directory) : installedGroup;
  return (
    (await runInCheckout({
      name: check.name,
      command: 'bash',
      args: ['-e', '-o', 'pipefail', '-c', check.run],
      cwd: checkout.directory,
      env,
      signal,
      active,
      stdio: 'inherit',
    })) === 0
  );
}

export async function runInCheckout({
  name,
  command,
  args,
  cwd,
  env,
  signal,
  active,
  stdio,
}: {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
  readonly active: string | undefined;
  readonly stdio: 'inherit' | ['ignore', number, number];
}): Promise<number | null> {
  if (active) writeFileSync(active, 'starting', { mode: 0o600, flag: 'wx' });
  const group = process.platform === 'linux';
  const child = spawn(command, args, { cwd, env, stdio, detached: group });
  const outcome = Promise.withResolvers<number | null>();
  child.once('error', (error) => {
    process.stderr.write(`${name}: ${error.message}\n`);
    outcome.resolve(null);
  });
  child.once('close', (status) => outcome.resolve(status));
  const abort = addAbortListener(signal, () => outcome.resolve(null));
  let status: number | null;
  try {
    if (active && child.pid !== undefined) writeFileSync(active, String(child.pid));
    status = await outcome.promise;
  } finally {
    abort[Symbol.dispose]();
    if (child.pid !== undefined) await stopChild(child, { group });
  }
  if (group && child.pid !== undefined && processGroupState(child.pid) !== 'exited')
    throw new Error(`${name}: worker group ${String(child.pid)} has no confirmed exit`);
  if (active) rmSync(active);
  return status;
}

if (import.meta.main) {
  const [base, head, evidenceDirectory] = process.argv.slice(2);
  process.exitCode = (await runStaticChecks(process.cwd(), { base, head }, evidenceDirectory))
    .length
    ? 1
    : 0;
}
