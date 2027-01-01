import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions, StdioOptions } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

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
  '.oxlintrc.json',
  'patches/',
  'scripts/lint/',
  'tests/applicability.ts',
  'tests/matchers.ts',
];

const rootFileReaders = [
  {
    reads: (file: string) => file.startsWith('.agents/skills/verify-stendar/'),
    packages: ['@stendar/verify-stendar'],
  },
  {
    reads: (file: string) => registrationInventoryInputs.includes(file),
    packages: ['local-runtime', '@stendar/verification-venue'],
  },
];

const packageSourceReaders = [
  {
    reads: (file: string) => file.startsWith('apps/phone-page/src/'),
    packages: ['local-runtime'],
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
  '.claude/',
  '.github/',
  '.githooks/',
  'scripts/ci/',
  'scripts/open-source/',
  'scripts/security/',
  'scripts/skills/',
  'tests/integration/',
  '.gitignore',
  '.gitleaks.toml',
  '.oxfmtrc.json',
  'LICENSE',
];

const listed = (entries: readonly string[], file: string): boolean =>
  entries.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));

const insidePackage = (file: string, packages: readonly WorkspacePackage[]): boolean =>
  packages.some((pkg) => file.startsWith(`${pkg.path}/`));

const isRootMarkdown = (file: string): boolean => !file.includes('/') && file.endsWith('.md');

const fullScope: CiScope = { affected: false, runtime: true, packages: [] };

const usesAffectedScope = (event: string): boolean =>
  event === 'pull_request' || event === 'merge_group';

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
  if (!usesAffectedScope(event)) return fullScope;
  const added = new Set<string>();
  for (const file of changed) {
    for (const reader of packageSourceReaders.filter(({ reads }) => reads(file))) {
      for (const name of reader.packages) added.add(name);
    }
    if (insidePackage(file, packages)) continue;
    if (listed(workspaceWideInputs, file)) return fullScope;
    const readers = rootFileReaders.filter((reader) => reader.reads(file));
    const scans = repositoryScans.filter((scan) => scan.scans(file));
    for (const { packages: names } of [...readers, ...scans]) {
      for (const name of names) added.add(name);
    }
    if (readers.length === 0 && !isRootMarkdown(file) && !listed(unreadRootPaths, file)) {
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

const rootTestReaderSchema = Schema.Struct({
  reads: Schema.NonEmptyArray(Schema.String),
  tests: Schema.NonEmptyArray(Schema.String),
});

const exchangePolicyFields = {
  harnessRoots: Schema.NonEmptyArray(Schema.String),
  testPrefixes: Schema.NonEmptyArray(Schema.String),
};

export const decodeExchangePolicy = Schema.decodeUnknownSync(Schema.Struct(exchangePolicyFields));

const integrationSelectionSchema = Schema.Struct({
  ...exchangePolicyFields,
  fastLane: Schema.Struct({
    needsBuild: Schema.Array(Schema.String),
    slowLaneOnly: Schema.Array(Schema.String),
    readers: Schema.Array(rootTestReaderSchema),
    packageReaders: Schema.Array(rootTestReaderSchema),
  }),
});

export type IntegrationSelection = typeof integrationSelectionSchema.Type;

export type RootTestSelection = Pick<IntegrationSelection, 'testPrefixes' | 'fastLane'>;

export function readIntegrationSelection(): IntegrationSelection {
  return Schema.decodeUnknownSync(integrationSelectionSchema)(
    JSON.parse(readFileSync(new URL('./integration-selection.json', import.meta.url), 'utf8')),
  );
}

const shardPattern = /^[1-9][0-9]*\/[1-9][0-9]*$/;

export function rootTestArguments(options: {
  readonly changed: readonly string[];
  readonly packages: readonly WorkspacePackage[];
  readonly selection: RootTestSelection;
  readonly shard: string;
}): [string, ...string[]] | null {
  const { changed, packages, selection, shard } = options;
  if (!shardPattern.test(shard))
    throw new Error(
      `Unexpected root test shard: ${shard}. Pass the shard as index/count, such as 1/3.`,
    );
  const { testPrefixes, fastLane } = selection;
  const rootProject = [
    'exec',
    'vitest',
    'run',
    '--config',
    'tests/integration/vitest.config.ts',
    `--shard=${shard}`,
    '--passWithNoTests',
  ];
  const rootChanges = changed.filter((file) => !insidePackage(file, packages));
  if (rootChanges.length === 0) {
    const packageTests = new Set(
      fastLane.packageReaders
        .filter((reader) => changed.some((file) => listed(reader.reads, file)))
        .flatMap((reader) => reader.tests),
    );
    return packageTests.size === 0 ? null : ['pnpm', ...rootProject, ...packageTests];
  }
  const unaffectedGroups = fastLane.readers.filter(
    (reader) =>
      !rootChanges.some(
        (file) =>
          listed(reader.reads, file) ||
          reader.tests.some((pattern) => path.posix.matchesGlob(file, pattern)),
      ),
  );
  const excluded = [
    ...testPrefixes.map((prefix) => `${prefix}*`),
    ...fastLane.needsBuild,
    ...fastLane.slowLaneOnly,
    ...unaffectedGroups.flatMap((reader) => reader.tests),
  ];
  return ['pnpm', ...rootProject, ...excluded.flatMap((pattern) => ['--exclude', pattern])];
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

function affectedCommits(): { readonly base: string; readonly head: string } {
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
  return { base, head };
}

if (import.meta.main) {
  if (process.argv[2] === '--docs-contracts') {
    let selected = false;
    if (process.env.GITHUB_EVENT_NAME !== 'merge_group') {
      const { base, head } = affectedCommits();
      const query = execFileSync(
        'corepack',
        [
          'pnpm',
          'exec',
          'turbo',
          'query',
          'affected',
          '--tasks',
          'test:docs-contracts',
          '--base',
          base,
          '--head',
          head,
        ],
        { encoding: 'utf8' },
      );
      const schema = Schema.Struct({
        data: Schema.Struct({ affectedTasks: Schema.Struct({ length: Schema.Number }) }),
      });
      selected = Schema.decodeUnknownSync(schema)(JSON.parse(query)).data.affectedTasks.length > 0;
    }
    process.stdout.write(`${selected}\n`);
    process.exit(0);
  }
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
  if (process.argv[2] === '--root-tests') {
    const args = rootTestArguments({
      changed: changedFiles(affectedCommits()),
      packages: packageGraph([]),
      selection: readIntegrationSelection(),
      shard: String(process.argv[3]),
    });
    if (args) {
      process.stdout.write(`corepack ${args.join(' ')}\n`);
      execFileSync('corepack', args, { stdio: 'inherit' });
    } else {
      process.stdout.write(
        'No changed file sits outside the workspace packages or in a package path that a root test reads, so no root test runs.\n',
      );
    }
    process.exit(0);
  }
  const event = process.env.GITHUB_EVENT_NAME;
  if (!event)
    throw new Error(
      'scripts/ci/select-scope.ts requires GITHUB_EVENT_NAME. Set it to the GitHub event name, such as pull_request or push.',
    );
  let scope = fullScope;
  if (usesAffectedScope(event)) {
    scope = selectCiScope({
      event,
      changed: changedFiles(affectedCommits()),
      packages: packageGraph([]),
      affectedPackages: packageGraph(['--affected']).map((pkg) => pkg.name),
    });
  }
  const output = `affected=${scope.affected}\nruntime=${scope.runtime}\npackages=${scope.packages.join(' ')}\n`;
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}
