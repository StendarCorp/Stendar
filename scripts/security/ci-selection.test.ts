import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import rootConfig from '../../tests/integration/vitest.config.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import {
  readIntegrationSelection,
  rootTestArguments,
  selectCiScope,
  staticCheckArguments,
  turboArguments,
} from '../ci/select-scope.ts';
import type { RootTestSelection } from '../ci/select-scope.ts';

const rootTestIncludes = (): string[] =>
  (rootConfig.test?.projects ?? []).flatMap((project) =>
    typeof project === 'object' && 'test' in project ? (project.test?.include ?? []) : [],
  );

const selectionEnvironment = () => ({
  ...isolatedChildEnvironment(),
  PATH: process.env.PATH,
  NODE_OPTIONS: process.env.NODE_OPTIONS,
  COREPACK_ENABLE_NETWORK: '0',
  TURBO_TELEMETRY_DISABLED: '1',
  TURBO_NO_UPDATE_NOTIFIER: '1',
});

const packages = [
  { name: '@stendar/core', path: 'sdk/core' },
  { name: '@stendar/cli', path: 'interfaces/cli' },
  { name: '@stendar/verify-stendar', path: 'tooling/verify-stendar' },
  { name: '@stendar/verification-venue', path: 'tooling/verification-venue' },
  { name: 'local-runtime', path: 'apps/local-runtime' },
];

const pullRequest = (changed: string[], affectedPackages: string[] = []) =>
  selectCiScope({ event: 'pull_request', changed, packages, affectedPackages });

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);

describe('CI selection preserves checks for shared inputs', () => {
  it('selects affected scope on merge_group and full scope on push through the CLI', () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'stendar-ci-scope-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      const commit = (...parents: string[]) =>
        git(
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit-tree',
          git('write-tree'),
          ...parents,
          '-m',
          'fixture',
        );
      const { packageManager } = Schema.decodeUnknownSync(
        Schema.Struct({ packageManager: Schema.String }),
      )(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));
      mkdirSync(path.join(cwd, 'sdk/core'), { recursive: true });
      const files = {
        'package.json': JSON.stringify({ packageManager, private: true }),
        'pnpm-workspace.yaml': 'packages:\n  - sdk/*\nverifyDepsBeforeRun: false\n',
        'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  sdk/core: {}\n",
        'turbo.json': '{"tasks":{}}\n',
        'sdk/core/package.json': '{"name":"@stendar/core"}\n',
      };
      for (const [file, content] of Object.entries(files)) {
        writeFileSync(path.join(cwd, file), content);
      }
      git('init', '--quiet');
      git('add', '.');
      const baseCommit = commit();
      writeFileSync(path.join(cwd, 'sdk/core/index.ts'), 'export const value = 1;\n');
      git('add', 'sdk/core/index.ts');
      const headCommit = commit('-p', baseCommit);
      git('update-ref', 'HEAD', headCommit);
      symlinkSync(
        fileURLToPath(new URL('../../node_modules', import.meta.url)),
        path.join(cwd, 'node_modules'),
      );

      const script = fileURLToPath(new URL('../ci/select-scope.ts', import.meta.url));
      const scope = (event: string) =>
        execFileSync(process.execPath, [script], {
          cwd,
          encoding: 'utf8',
          env: {
            ...selectionEnvironment(),
            GITHUB_EVENT_NAME: event,
            TURBO_SCM_BASE: baseCommit,
            TURBO_SCM_HEAD: headCommit,
          },
        });

      expect(scope('merge_group')).toBe('affected=true\nruntime=false\npackages=\n');
      expect(scope('push')).toBe('affected=false\nruntime=true\npackages=\n');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('leaves merge-group docs contracts to Integration', () => {
    const script = fileURLToPath(new URL('../ci/select-scope.ts', import.meta.url));
    const output = execFileSync(process.execPath, [script, '--docs-contracts'], {
      encoding: 'utf8',
      env: {
        ...selectionEnvironment(),
        GITHUB_EVENT_NAME: 'merge_group',
        TURBO_SCM_BASE: '',
        TURBO_SCM_HEAD: '',
      },
    });
    expect(output.trim()).toBe('false');
  });

  it('runs the CLI when CI invokes it through a symlink', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-ci-scope-link-'));
    try {
      const link = path.join(directory, 'select-scope.ts');
      symlinkSync(fileURLToPath(new URL('../ci/select-scope.ts', import.meta.url)), link);
      const output = execFileSync(process.execPath, [link, '--docs-contracts'], {
        encoding: 'utf8',
        env: {
          ...selectionEnvironment(),
          GITHUB_EVENT_NAME: 'merge_group',
          TURBO_SCM_BASE: '',
          TURBO_SCM_HEAD: '',
        },
      });
      expect(output.trim()).toBe('false');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs docs contracts for affected pull requests', () => {
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const cwd = mkdtempSync(path.join(tmpdir(), 'stendar-docs-scope-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      git('clone', '--quiet', '--shared', repo, '.');
      for (const file of ['turbo.json', 'package.json', 'docs/package.json']) {
        copyFileSync(path.join(repo, file), path.join(cwd, file));
      }
      symlinkSync(path.join(repo, 'node_modules'), path.join(cwd, 'node_modules'));
      const commit = () =>
        git(
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '--quiet',
          '--allow-empty',
          '-am',
          'fixture',
        );
      commit();
      const script = path.join(repo, 'scripts/ci/select-scope.ts');
      const selected = () =>
        execFileSync(process.execPath, [script, '--docs-contracts'], {
          cwd,
          encoding: 'utf8',
          env: {
            ...selectionEnvironment(),
            pnpm_config_verify_deps_before_run: 'false',
            GITHUB_EVENT_NAME: 'pull_request',
            TURBO_SCM_BASE: git('rev-parse', 'HEAD^'),
            TURBO_SCM_HEAD: git('rev-parse', 'HEAD'),
          },
        }).trim();
      for (const [file, expected] of Object.entries({
        'docs/src/content/docs/fixture.md': true,
        'interfaces/cli/src/contract-fixture.ts': true,
        'ai/mcp/src/contract-fixture.ts': true,
        'control/src/contract-fixture.ts': true,
        'tests/integration/docs-pages.ts': true,
        'tooling/verify-stendar/src/contract-fixture.ts': true,
        'apps/phone-page/src/contract-fixture.ts': false,
        'README.md': false,
      })) {
        writeFileSync(path.join(cwd, file), '\nfixture change\n', { flag: 'a' });
        git('add', '--', file);
        commit();
        expect(selected(), file).toBe(String(expected));
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses the full workspace on push', () => {
    expect(selectCiScope({ event: 'push', changed: [], packages })).toEqual({
      affected: false,
      runtime: true,
      packages: [],
    });
  });

  it.each(['pull_request', 'merge_group'])(
    'uses affected packages for a package-owned change on %s',
    (event) => {
      expect(
        selectCiScope({
          event,
          changed: ['sdk/core/src/index.ts'],
          packages,
          affectedPackages: ['@stendar/core', 'local-runtime'],
        }),
      ).toEqual({ affected: true, runtime: true, packages: [] });
    },
  );

  it.each([
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'turbo.json',
    '.nvmrc',
    '.oxlintrc.json',
    'patches/better-sqlite3-multiple-ciphers@13.0.3.patch',
    'scripts/lint/test-policy.ts',
    'tests/applicability.ts',
    'tests/matchers.ts',
  ])('runs every package for the shared input %s', (file) => {
    expect(pullRequest(['sdk/core/src/index.ts', file], ['@stendar/core'])).toEqual({
      affected: false,
      runtime: true,
      packages: [],
    });
  });

  it.each(['tsconfig.json', 'vitest.config.ts', 'new-area/data.json', 'scripts/new/tool.mjs'])(
    'runs every package for %s, a path outside every package that the selection does not know',
    (file) => {
      expect(pullRequest([file])).toEqual({ affected: false, runtime: true, packages: [] });
    },
  );

  it.each([
    '.github/workflows/ci.yml',
    '.agents/skills/poteto-mode/SKILL.md',
    '.claude/settings.json',
    'scripts/security/verify-change.test.ts',
    'tests/integration/workflow-hardening.test.ts',
    '.oxfmtrc.json',
    'LICENSE',
  ])(
    'checks only the affected packages for %s, which no package build or unit test reads',
    (file) => {
      expect(pullRequest([file])).toEqual({ affected: true, runtime: false, packages: [] });
    },
  );

  it.each([
    ['AGENTS.md', []],
    ['.agents/skills/verify-stendar/helpers/verify-stendar.sh', ['@stendar/verify-stendar']],
    ['.github/PULL_REQUEST_TEMPLATE.md', []],
    ['tests/integration/exchange-lifecycle-harness.ts', []],
    ['scripts/ci/modules.json', ['@stendar/verification-venue', 'local-runtime']],
    ['scripts/ci/registration-inventory.ts', ['@stendar/verification-venue', 'local-runtime']],
    ['scripts/ci/select-scope.ts', ['local-runtime']],
    ['scripts/security/ioc-rules.ts', ['@stendar/verification-venue', 'local-runtime']],
    ['scripts/security/fixtures/tests/helper.mjs', []],
  ])('adds the packages that read or scan %s', (file, readers) => {
    expect(pullRequest([file])).toEqual({
      affected: true,
      runtime: readers.includes('local-runtime'),
      packages: readers,
    });
  });

  it('keeps package selection on the affected graph for changes covered by the cross-workspace documentation contracts', () => {
    const docs = { name: '@stendar/docs', path: 'docs' };
    for (const [file, affected] of [
      ['docs/src/content/docs/guides/troubleshooting.md', docs.name],
      ['interfaces/cli/src/integration/host-doctor-rows.ts', '@stendar/cli'],
    ] as const) {
      expect(
        selectCiScope({
          event: 'pull_request',
          changed: [file],
          packages: [...packages, docs],
          affectedPackages: [affected],
        }),
      ).toEqual({ affected: true, runtime: false, packages: [] });
    }
  });

  it('runs the local runtime tests when only the phone page source changes, because the pairing test imports it', () => {
    const phonePage = { name: '@stendar/phone-page', path: 'apps/phone-page' };
    expect(
      selectCiScope({
        event: 'pull_request',
        changed: ['apps/phone-page/src/paired-link.ts'],
        packages: [...packages, phonePage],
        affectedPackages: [phonePage.name],
      }),
    ).toEqual({ affected: true, runtime: true, packages: ['local-runtime'] });
  });

  it('adds each reader once, in name order, beside the affected packages', () => {
    expect(
      pullRequest(
        [
          'scripts/ci/modules.json',
          'scripts/ci/registration-inventory.ts',
          'sdk/core/src/index.ts',
        ],
        ['@stendar/core'],
      ),
    ).toEqual({
      affected: true,
      runtime: true,
      packages: ['@stendar/verification-venue', 'local-runtime'],
    });
  });

  it('runs every package when a reader names a package the workspace no longer has', () => {
    expect(
      selectCiScope({
        event: 'pull_request',
        changed: ['scripts/ci/modules.json'],
        packages: packages.filter((pkg) => pkg.name !== '@stendar/verification-venue'),
        affectedPackages: [],
      }),
    ).toEqual({ affected: false, runtime: true, packages: [] });
  });

  it('runs a Turbo task across the whole workspace when the selection is not affected', () => {
    expect(turboArguments('test', ['--concurrency=2'], { affected: false })).toEqual([
      'pnpm',
      'turbo',
      'test',
      '--concurrency=2',
    ]);
  });

  it('filters a Turbo task to the changed range and each reading package', () => {
    expect(
      turboArguments('typecheck', [], { affected: true, packages: ['@stendar/core'], base, head }),
    ).toEqual([
      'pnpm',
      'turbo',
      'typecheck',
      'typecheck:repository',
      `--filter=...[${base}...${head}]`,
      '--filter=@stendar/core',
    ]);
  });

  it('typechecks the repository scripts and tests beside every package', () => {
    expect(turboArguments('typecheck', [], { affected: false })).toEqual([
      'pnpm',
      'turbo',
      'typecheck',
      'typecheck:repository',
    ]);
  });

  it('keeps the filters ahead of the options it passes to each package task', () => {
    expect(
      turboArguments('test', ['--concurrency=2', '--', '--shard=1/3'], {
        affected: true,
        base,
        head,
      }),
    ).toEqual([
      'pnpm',
      'turbo',
      'test',
      '--concurrency=2',
      `--filter=...[${base}...${head}]`,
      '--',
      '--shard=1/3',
    ]);
  });

  it('runs only the typecheck and test Turbo tasks', () => {
    expect(() => turboArguments('build', [], { affected: false })).toThrow(
      'Unsupported Turbo task',
    );
  });

  it('refuses an affected Turbo run without exact commit SHAs', () => {
    expect(() => turboArguments('test', [], { affected: true, base: 'main', head })).toThrow(
      'exact base and head commit SHAs',
    );
  });

  it('refuses a reading package name that is not a plain package name', () => {
    expect(() =>
      turboArguments('test', [], { affected: true, packages: ['x --force'], base, head }),
    ).toThrow('Unexpected package name');
  });

  it('does not run runtime binaries for an unrelated affected package', () => {
    expect(
      selectCiScope({
        event: 'pull_request',
        changed: ['sdk/core/src/index.ts'],
        packages,
        affectedPackages: ['@stendar/core'],
      }),
    ).toEqual({ affected: true, runtime: false, packages: [] });
  });

  it('passes affected package directories as arguments without shell interpretation', () => {
    expect(staticCheckArguments('lint', ['sdk/core', 'sdk/package with spaces'])).toEqual([
      'pnpm',
      'lint',
      '--',
      'sdk/core',
      'sdk/package with spaces',
    ]);
    expect(staticCheckArguments('format', [])).toBeNull();
    expect(staticCheckArguments('lint:types', null)).toEqual(['pnpm', 'lint:types']);
    expect(() => staticCheckArguments('publish', null)).toThrow('Unsupported static check');
  });

  it('rejects incomplete pull-request selection instead of skipping checks', () => {
    expect(() => selectCiScope({ event: 'pull_request', changed: [], packages })).toThrow(
      'affected package graph',
    );
  });
});

const selection = {
  testPrefixes: ['tests/integration/coinbase-exchange-'],
  fastLane: {
    needsBuild: ['tests/integration/release-tarball.test.ts'],
    slowLaneOnly: ['tests/integration/squashed-tree.test.ts'],
    readers: [
      {
        reads: ['scripts/lint/', '.oxlintrc.json', 'pnpm-lock.yaml'],
        tests: ['tests/integration/*-policy.test.ts'],
      },
    ],
    packageReaders: [
      {
        reads: ['sdk/core/docs/'],
        tests: ['tests/integration/core-docs.test.ts', 'tests/integration/contact.test.ts'],
      },
      {
        reads: ['interfaces/cli/src/tools.ts'],
        tests: ['tests/integration/core-docs.test.ts'],
      },
    ],
  },
} satisfies RootTestSelection;

const rootTests = (changed: string[]) =>
  rootTestArguments({ changed, packages, selection, shard: '2/3' });

const rootProject = [
  'pnpm',
  'exec',
  'vitest',
  'run',
  '--config',
  'tests/integration/vitest.config.ts',
  '--shard=2/3',
  '--passWithNoTests',
];

const alwaysExcluded = [
  '--exclude',
  'tests/integration/coinbase-exchange-*',
  '--exclude',
  'tests/integration/release-tarball.test.ts',
  '--exclude',
  'tests/integration/squashed-tree.test.ts',
];

describe('the pull request fast lane runs the root contract tests a change can break', () => {
  it('runs no root test for a change only inside packages that no root test reads', () => {
    expect(rootTests(['sdk/core/src/index.ts', 'interfaces/cli/README.md'])).toBeNull();
  });

  it('runs only the root tests that read a package path when a change touches that path and no file outside the packages', () => {
    expect(rootTests(['sdk/core/docs/guide.md', 'sdk/core/src/index.ts'])).toEqual([
      ...rootProject,
      'tests/integration/core-docs.test.ts',
      'tests/integration/contact.test.ts',
    ]);
  });

  it('runs a root test once when a change touches two package paths it reads', () => {
    expect(rootTests(['interfaces/cli/src/tools.ts', 'sdk/core/docs/guide.md'])).toEqual([
      ...rootProject,
      'tests/integration/core-docs.test.ts',
      'tests/integration/contact.test.ts',
    ]);
  });

  const docsReaderTests = [
    'tests/integration/docs-agent-discovery.test.ts',
    'tests/integration/security-contact-alignment.test.ts',
    'tests/integration/turbo-task-graph.test.ts',
  ];

  it.each([
    ['docs/src/content/docs/guides/new-page.md', docsReaderTests],
    ['docs/src/lib/navigation.ts', docsReaderTests],
    ['docs/src/pages/stendar-logo.png.ts', docsReaderTests],
  ])(
    'runs the root tests that compare the docs with the code when only %s changes',
    (file, tests) => {
      expect(
        rootTestArguments({
          changed: [file],
          packages: [
            { name: '@stendar/docs', path: 'docs' },
            { name: '@stendar/mcp', path: 'ai/mcp' },
          ],
          selection: readIntegrationSelection(),
          shard: '2/3',
        }),
      ).toEqual([...rootProject, ...tests]);
    },
  );

  it.each([
    '.github/workflows/ci.yml',
    'scripts/security/check-workflow-hardening.ts',
    'tests/integration/workflow-hardening.test.ts',
    'tsconfig.json',
    'README.md',
  ])(
    'runs the root project shard for %s without the money flows, the built-workspace tests, the slow-lane tests and the lint rule tests',
    (file) => {
      expect(rootTests(['sdk/core/src/index.ts', file])).toEqual([
        ...rootProject,
        ...alwaysExcluded,
        '--exclude',
        'tests/integration/*-policy.test.ts',
      ]);
    },
  );

  it.each([
    'scripts/lint/time-policy.ts',
    '.oxlintrc.json',
    'tests/integration/time-policy.test.ts',
  ])('adds the lint rule tests when %s changes', (file) => {
    expect(rootTests([file])).toEqual([...rootProject, ...alwaysExcluded]);
  });

  it('refuses a shard that is not a part of a whole', () => {
    expect(() =>
      rootTestArguments({ changed: ['scripts/ci/x.ts'], packages, selection, shard: '1/3 --x' }),
    ).toThrow('shard');
  });

  it('names only test files of the root project that the repository tracks', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const include = rootTestIncludes();
    const rootTestFiles = execFileSync('git', ['ls-files', '-z', '--', '*.test.ts'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((file) => include.some((glob) => path.posix.matchesGlob(file, glob)));
    const { testPrefixes, fastLane } = readIntegrationSelection();
    const patterns = [
      ...testPrefixes.map((prefix) => `${prefix}*`),
      ...fastLane.needsBuild,
      ...fastLane.slowLaneOnly,
      ...fastLane.readers.flatMap((reader) => reader.tests),
    ];
    const unmatched = patterns.filter(
      (pattern) => !rootTestFiles.some((file) => path.posix.matchesGlob(file, pattern)),
    );
    expect(unmatched).toEqual([]);
  });

  it('keeps every test the fast lane excludes out of every root test project, because the test runner applies a command-line exclude only to a project that sets no exclude of its own', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const args = rootTestArguments({
      changed: ['scripts/ci/x.ts'],
      packages,
      selection: readIntegrationSelection(),
      shard: '1/1',
    });
    if (args === null) throw new Error('a root script change must run the root project');
    const [, , , , ...options] = args;
    const excluded = options.filter((_, index) => options[index - 1] === '--exclude');
    const listed: unknown = JSON.parse(
      execFileSync(
        'corepack',
        [
          'pnpm',
          'exec',
          'vitest',
          'list',
          '--filesOnly',
          '--json',
          ...options.filter((option) => !option.startsWith('--shard=')),
        ],
        { cwd: root, encoding: 'utf8', env: selectionEnvironment(), maxBuffer: 8 * 1024 * 1024 },
      ),
    );
    const files = Schema.decodeUnknownSync(
      Schema.Array(Schema.Struct({ file: Schema.String, projectName: Schema.String })),
    )(listed).map(({ file, projectName }) => ({
      file: path.relative(root, file).split(path.sep).join('/'),
      projectName,
    }));

    expect(excluded.length).toBeGreaterThan(0);
    expect(new Set(files.map(({ projectName }) => projectName)).size).toBeGreaterThan(1);
    expect(
      files.filter(({ file }) => excluded.some((pattern) => path.posix.matchesGlob(file, pattern))),
    ).toEqual([]);
  });

  it('names each root test that reads a package path by its exact tracked file, because the test runner takes the name as a plain filter and not as a pattern', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const include = rootTestIncludes();
    const rootTestFiles = execFileSync('git', ['ls-files', '-z', '--', '*.test.ts'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\0')
      .filter((file) => include.some((glob) => path.posix.matchesGlob(file, glob)));
    const named = readIntegrationSelection().fastLane.packageReaders.flatMap(
      (reader) => reader.tests,
    );

    expect(named.filter((test) => !rootTestFiles.includes(test))).toEqual([]);
  });

  it('names only package paths that hold tracked files as the paths a root test reads', () => {
    const root = path.resolve(import.meta.dirname, '../..');
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    const packageRoots = tracked
      .filter((file) => file.endsWith('/package.json'))
      .map((file) => path.posix.dirname(file));
    const reads = readIntegrationSelection().fastLane.packageReaders.flatMap(
      (reader) => reader.reads,
    );
    const unread = reads.filter(
      (entry) =>
        !packageRoots.some((packageRoot) => entry.startsWith(`${packageRoot}/`)) ||
        !tracked.some((file) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry)),
    );

    expect(unread).toEqual([]);
  });
});
