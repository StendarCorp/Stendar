import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Schema } from 'effect';
import { workspaceManifests } from '../ci/repository-facts.ts';
import {
  workflowScriptInventoryIssues,
  workflowScriptReferences,
} from './workflow-script-inventory.ts';

describe('workflow script inventory', () => {
  it.each([
    'tools/check.sh --gate',
    'node --enable-source-maps tools/check.mjs',
    'env CI=true ./tools/check --gate',
    'bash "tools/with space/check.sh"',
  ])('protects the tracked script referenced by %s', (line) => {
    const scripts = new Set([
      'tools/check.sh',
      'tools/check.mjs',
      'tools/check',
      'tools/with space/check.sh',
    ]);
    expect(workflowScriptReferences(line, '.', scripts)).toHaveLength(1);
  });

  it('inventories the config and test modules loaded by the workflow test runner', () => {
    const config = 'tests/integration/vitest.config.ts';
    const tests = [
      'scripts/security/policy-root.test.ts',
      'scripts/security/check-agent-reads.test.ts',
    ];
    const run = ['corepack pnpm exec vitest run --config', config, ...tests].join(' ');
    expect(workflowScriptReferences(run, '.', new Set([config, ...tests]))).toEqual([
      config,
      ...tests,
    ]);
  });

  it('reports an unprotected documentation test launched by the repository CI', () => {
    const repo = resolve(import.meta.dirname, '../..');
    const root = mkdtempSync(join(tmpdir(), 'workflow-docs-inventory-'));
    const test = 'tests/integration/docs-mcp-tools.test.ts';
    try {
      for (const dir of ['.github/workflows', 'scripts/security', 'tests/integration']) {
        mkdirSync(join(root, dir), { recursive: true });
      }
      for (const file of [
        'pnpm-workspace.yaml',
        'pnpm-lock.yaml',
        'turbo.json',
        '.github/workflows/ci.yml',
        ...[...workspaceManifests(repo).keys()].map((dir) => join(dir, 'package.json')),
      ]) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        copyFileSync(join(repo, file), join(root, file));
      }
      writeFileSync(join(root, 'scripts/security/policy-root.json'), '{"protectedPaths":[]}');
      writeFileSync(join(root, test), '');
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      execFileSync('git', ['add', '.'], { cwd: root });
      expect(workflowScriptInventoryIssues(root)).toEqual([
        `${test}: workflow-launched script is missing from scripts/security/policy-root.json`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('inventories Turbo package builds, root tasks and explicitly loaded scripts', () => {
    const root = mkdtempSync(join(tmpdir(), 'turbo-workflow-inventory-'));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'fixture',
        private: true,
        packageManager: Schema.decodeUnknownSync(Schema.Struct({ packageManager: Schema.String }))(
          JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')),
        ).packageManager,
        scripts: { docs: 'node --run publish -- doc.ts', publish: 'node --import ./setup.mjs' },
      }),
      'packages/a/package.json': JSON.stringify({
        name: '@fixture/a',
        version: '1.0.0',
        scripts: { build: 'tsx build.ts ignored.ts', verify: 'node verify.ts' },
      }),
      'packages/b/package.json': JSON.stringify({
        name: '@fixture/b',
        version: '1.0.0',
        scripts: { build: 'node build.ts', probe: 'node observed.ts' },
      }),
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'pnpm-lock.yaml':
        "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/a: {}\n  packages/b: {}\n",
      'turbo.json': JSON.stringify({ tasks: { build: {}, verify: {}, probe: {}, '//#docs': {} } }),
      '.github/workflows/ci.yml': JSON.stringify({
        jobs: {
          check: {
            steps: [
              { run: 'corepack pnpm turbo build' },
              { run: 'pnpm exec turbo run //#docs' },
              { run: 'pnpm turbo run probe --filter=${{ matrix.package }}' },
            ],
          },
        },
      }),
      'scripts/security/policy-root.json': '{"protectedPaths":[]}',
      'packages/a/build.ts': '',
      'packages/a/ignored.ts': '',
      'packages/a/verify.ts': '',
      'packages/b/build.ts': '',
      'packages/b/observed.ts': '',
      'doc.ts': '',
      'setup.mjs': '',
    };
    try {
      for (const [file, content] of Object.entries(files)) {
        mkdirSync(join(root, file, '..'), { recursive: true });
        writeFileSync(join(root, file), content);
      }
      execFileSync('git', ['init', '--quiet'], { cwd: root });
      execFileSync('git', ['add', '.'], { cwd: root });
      const missing = workflowScriptInventoryIssues(root).map((issue) => issue.split(':')[0]);
      expect(missing).toEqual([
        'doc.ts',
        'packages/a/build.ts',
        'packages/b/build.ts',
        'packages/b/observed.ts',
        'setup.mjs',
      ]);
      for (const [run, expected] of [
        [
          'pnpm turbo run build --output-logs errors-only --filter=@fixture/a verify',
          ['packages/a/build.ts', 'packages/a/verify.ts'],
        ],
        ['pnpm turbo run --log-order grouped --filter @fixture/a build', ['packages/a/build.ts']],
      ] as const) {
        writeFileSync(
          join(root, '.github/workflows/ci.yml'),
          JSON.stringify({ jobs: { check: { steps: [{ run }] } } }),
        );
        expect
          .soft(
            workflowScriptInventoryIssues(root).map((issue) => issue.split(':')[0]),
            run,
          )
          .toEqual(expected);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('only inventories an executed script when other commands use tracked files as data', () => {
    const scripts = new Set(['control/src/doctor/index.ts', 'tools/check.sh']);
    expect(
      workflowScriptReferences(
        'git diff --exit-code -- control/src/doctor/index.ts && tools/check.sh control/src/doctor/index.ts',
        '.',
        scripts,
      ),
    ).toEqual(['tools/check.sh']);
  });

  it('forwards script operands without reinterpreting data arguments as shell code', () => {
    const files = new Set(['tools/with space/check.sh', 'tools/data.ts']);
    const packages = new Map([['.', { name: 'root', scripts: { verify: 'bash' } }]]);
    expect(
      workflowScriptReferences(
        "pnpm run verify 'tools/with space/check.sh' 'x; node tools/data.ts'",
        '.',
        files,
        packages,
      ),
    ).toEqual(['tools/with space/check.sh']);
  });

  it('follows nested pnpm package scripts in their working directory, including cycles', () => {
    const scripts = new Set(['tools/read.ts', 'packages/ui/verify.ts', 'packages/ui/args.ts']);
    const packages = new Map([
      [
        '.',
        {
          name: 'root',
          scripts: {
            verify: 'corepack pnpm --filter @test/ui run verify',
            unused: 'node tools/read.ts',
          },
        },
      ],
      [
        'packages/ui',
        {
          name: '@test/ui',
          scripts: {
            verify: 'pnpm nested && git diff args.ts',
            nested: 'node verify.ts && pnpm verify',
          },
        },
      ],
    ]);
    expect(workflowScriptReferences('pnpm verify', '.', scripts, packages)).toEqual([
      'packages/ui/verify.ts',
    ]);
    expect(
      workflowScriptReferences('pnpm -C packages/ui run verify', '.', scripts, packages),
    ).toEqual(['packages/ui/verify.ts']);
    expect(workflowScriptReferences('pnpm run verify', 'packages/ui', scripts, packages)).toEqual([
      'packages/ui/verify.ts',
    ]);
  });
});
