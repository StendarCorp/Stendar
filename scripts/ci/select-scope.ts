import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions, StdioOptions } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { Schema } from 'effect';
import { registrationInventoryInputs } from './modules.ts';
import { fieldOf } from './unknown-fields.ts';

const workspacePackageSchema = Schema.Struct({ name: Schema.String, path: Schema.String });

export type WorkspacePackage = typeof workspacePackageSchema.Type;

export interface CiScope {
  readonly affected: boolean;
  readonly runtime: boolean;
  readonly packages: readonly string[];
}

const commitPattern = /^[a-f0-9]{40}$/;
const packageNamePattern = /^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/;

const workspaceWideInputs = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'turbo.json',
  '.nvmrc',
  '.npmrc',
  '.oxlintrc.json',
  'patches/',
  'scripts/lint/',
  'tests/applicability.ts',
  'tests/matchers.ts',
];

const rootFileReaders = [
  {
    reads: (file: string) => registrationInventoryInputs.includes(file),
    packages: ['local-runtime', '@stendar/verification-venue'],
  },
  {
    reads: (file: string) => file.startsWith('.agents/skills/verify-stendar/'),
    packages: ['@stendar/verify-stendar'],
  },
];

const productSourceRoots = new Set([
  'ai',
  'apps',
  'control',
  'examples',
  'features',
  'harness',
  'interfaces',
  'internal',
  'scripts',
  'sdk',
  'tooling',
]);
const unscannedDirectories = new Set([
  '.generated',
  '.turbo',
  'coverage',
  'dist',
  'node_modules',
  'tests',
]);

const repositoryScans = [
  {
    scans: (file: string) => {
      const segments = file.split('/');
      return (
        productSourceRoots.has(segments[0] ?? '') &&
        !segments.slice(0, -1).some((segment) => unscannedDirectories.has(segment)) &&
        /\.[cm]?[jt]sx?$/.test(file) &&
        !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
      );
    },
    packages: ['local-runtime'],
  },
];

const unreadRootPaths = [
  '.agents/',
  '.changeset/',
  '.claude/',
  '.github/',
  '.githooks/',
  'scripts/ci/',
  'scripts/open-source/',
  'scripts/security/',
  'scripts/skills/',
  'tests/integration/',
  '.git-blame-ignore-revs',
  '.gitignore',
  '.gitleaks.toml',
  '.oxfmtrc.json',
  'LICENSE',
];

const listed = (entries: readonly string[], file: string): boolean =>
  entries.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));

const fullScope: CiScope = { affected: false, runtime: true, packages: [] };

const shaRequirement =
  'scripts/ci/select-scope.ts requires exact base and head commit SHAs. Set TURBO_SCM_BASE and TURBO_SCM_HEAD to full 40-character commit SHAs, not branch names.';

const turboTasks: Readonly<Record<string, readonly string[]>> = {
  typecheck: ['typecheck', 'typecheck:repository'],
  test: ['test'],
};

export function selectCiScope(options: {
  readonly event: string;
  readonly changed: readonly string[];
  readonly packages: readonly WorkspacePackage[];
  readonly affectedPackages?: readonly string[];
}): CiScope {
  const { event, changed, packages, affectedPackages } = options;
  if (event !== 'pull_request') return fullScope;
  const added = new Set<string>();
  for (const file of changed) {
    if (packages.some((pkg) => file.startsWith(`${pkg.path}/`))) continue;
    if (listed(workspaceWideInputs, file)) return fullScope;
    const readers = rootFileReaders.filter((reader) => reader.reads(file));
    const scans = repositoryScans.filter((scan) => scan.scans(file));
    for (const { packages: names } of [...readers, ...scans]) {
      for (const name of names) added.add(name);
    }
    const isRootMarkdown = !file.includes('/') && file.endsWith('.md');
    if (readers.length === 0 && !isRootMarkdown && !listed(unreadRootPaths, file)) {
      return fullScope;
    }
  }
  if (!Array.isArray(affectedPackages)) {
    throw new Error(
      'scripts/ci/select-scope.ts requires the affected package graph. Pass affectedPackages from packageGraph(["--affected"]); do not fall back to an empty list, which would skip affected packages.',
    );
  }
  const readingPackages = [...added].sort();
  if (readingPackages.some((name) => !packages.some((pkg) => pkg.name === name))) return fullScope;
  return {
    affected: true,
    runtime:
      affectedPackages.includes('local-runtime') || readingPackages.includes('local-runtime'),
    packages: readingPackages,
  };
}

export function turboArguments(
  task: string,
  args: readonly string[],
  scope: {
    readonly affected: boolean;
    readonly packages?: readonly string[];
    readonly base?: string | undefined;
    readonly head?: string | undefined;
  },
): [string, ...string[]] {
  const { affected, packages = [], base, head } = scope;
  const tasks = Object.hasOwn(turboTasks, task) ? turboTasks[task] : undefined;
  if (tasks === undefined)
    throw new Error(
      `Unsupported Turbo task: ${task}. Use typecheck or test, or add the task to turboArguments with a test.`,
    );
  if (!affected) return ['pnpm', 'turbo', ...tasks, ...args];
  if (
    base === undefined ||
    head === undefined ||
    !commitPattern.test(base) ||
    !commitPattern.test(head)
  ) {
    throw new Error(shaRequirement);
  }
  for (const name of packages) {
    if (!packageNamePattern.test(name))
      throw new Error(
        `Unexpected package name: ${name}. Pass a workspace package name from the Turbo package graph.`,
      );
  }
  const separator = args.indexOf('--');
  const turboOptions = separator === -1 ? args : args.slice(0, separator);
  const taskOptions = separator === -1 ? [] : args.slice(separator);
  return [
    'pnpm',
    'turbo',
    ...tasks,
    ...turboOptions,
    `--filter=...[${base}...${head}]`,
    ...packages.map((name) => `--filter=${name}`),
    ...taskOptions,
  ];
}

export function staticCheckArguments(
  check: string,
  paths: readonly string[] | null,
): string[] | null {
  if (!['lint', 'lint:types', 'format'].includes(check)) {
    throw new Error(
      `Unsupported static check: ${check}. Use lint, lint:types or format, or add the check to staticCheckArguments with a test.`,
    );
  }
  if (paths !== null && paths.length === 0) return null;
  return ['pnpm', check, ...(paths === null ? [] : ['--', ...paths])];
}

export function packageGraph(
  args: readonly string[],
  {
    cwd,
    env,
    stdio = ['ignore', 'pipe', 'inherit'],
  }: {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdio?: StdioOptions;
  } = {},
): WorkspacePackage[] {
  const result: unknown = JSON.parse(
    execFileSync('corepack', ['pnpm', 'exec', 'turbo', 'ls', '--output=json', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio,
    }),
  );
  const items = fieldOf(fieldOf(result, 'packages'), 'items');
  if (!Array.isArray(items)) {
    throw new Error(
      'scripts/ci/select-scope.ts could not read the Turbo package graph. Run `pnpm exec turbo ls --output=json` to see what Turbo printed, and fix the Turbo or workspace setup rather than running a reduced scope.',
    );
  }
  return [...Schema.decodeUnknownSync(Schema.Array(workspacePackageSchema))(items)];
}

export function changedFiles(
  { base, head }: { readonly base: string; readonly head: string },
  options: ExecFileSyncOptions = {},
): string[] {
  return execFileSync(
    'git',
    ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`, '--'],
    {
      ...options,
      encoding: 'utf8',
    },
  )
    .split('\0')
    .filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check') {
    const args = staticCheckArguments(
      String(process.argv[3]),
      process.env.CI_AFFECTED === 'true'
        ? packageGraph(['--affected']).map((pkg) => pkg.path)
        : null,
    );
    if (args) execFileSync('corepack', args, { stdio: 'inherit' });
    else process.stdout.write(`No affected packages for ${process.argv[3]}.\n`);
    process.exit(0);
  }
  if (process.argv[2] === '--turbo') {
    const args = turboArguments(String(process.argv[3]), process.argv.slice(4), {
      affected: process.env.CI_AFFECTED === 'true',
      packages: (process.env.CI_PACKAGES ?? '').split(' ').filter(Boolean),
      base: process.env.TURBO_SCM_BASE,
      head: process.env.TURBO_SCM_HEAD,
    });
    process.stdout.write(`corepack ${args.join(' ')}\n`);
    execFileSync('corepack', args, { stdio: 'inherit' });
    process.exit(0);
  }
  const event = process.env.GITHUB_EVENT_NAME;
  if (!event)
    throw new Error(
      'scripts/ci/select-scope.ts requires GITHUB_EVENT_NAME. Set it to the GitHub event name, such as pull_request or push.',
    );
  let scope = fullScope;
  if (event === 'pull_request') {
    const base = process.env.TURBO_SCM_BASE;
    const head = process.env.TURBO_SCM_HEAD;
    if (
      base === undefined ||
      head === undefined ||
      !commitPattern.test(base) ||
      !commitPattern.test(head)
    ) {
      throw new Error(shaRequirement);
    }
    scope = selectCiScope({
      event,
      changed: changedFiles({ base, head }),
      packages: packageGraph([]),
      affectedPackages: packageGraph(['--affected']).map((pkg) => pkg.name),
    });
  }
  const output = `affected=${scope.affected}\nruntime=${scope.runtime}\npackages=${scope.packages.join(' ')}\n`;
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}
