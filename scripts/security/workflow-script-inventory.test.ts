import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { Schema } from 'effect';
import {
  workflowScriptInventoryIssues,
  workflowScriptReferences,
} from './workflow-script-inventory.ts';

function inventoryIssues(run: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'workflow-inventory-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'fixture',
      private: true,
      packageManager: Schema.decodeUnknownSync(Schema.Struct({ packageManager: Schema.String }))(
        JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')),
      ).packageManager,
      scripts: {
        docs: 'node --run publish -- doc.ts',
        publish: 'node --import ./setup.mjs',
        'pnpm:devPreinstall': 'node setup.mjs',
      },
    }),
    'packages/a/package.json': JSON.stringify({
      name: '@fixture/a',
      version: '1.0.0',
      scripts: {
        build: 'tsx build.ts ignored.ts',
        verify: 'node verify.ts',
        postinstall: 'node install.ts',
        'root-test': 'pnpm -w exec vitest run --config setup.mjs doc.ts',
      },
    }),
    'packages/b/package.json': JSON.stringify({
      name: '@fixture/b',
      version: '1.0.0',
      scripts: { build: 'node build.ts', probe: 'node observed.ts', verify: 'node verify.ts' },
    }),
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'pnpm-lock.yaml':
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/a: {}\n  packages/b: {}\n",
    'turbo.json': JSON.stringify({ tasks: { build: {}, verify: {}, probe: {}, '//#docs': {} } }),
    '.github/workflows/ci.yml': JSON.stringify({
      jobs: {
        check: {
          steps: [{ name: 'Run check', run }],
        },
      },
    }),
    'scripts/security/policy-root.json': '{"protectedPaths":[]}',
    'packages/a/build.ts': '',
    'packages/a/ignored.ts': '',
    'packages/a/verify.ts': '',
    'packages/a/install.ts': '',
    'packages/a/src/local.ts': '',
    'scratch/package.json': JSON.stringify({ scripts: { nested: 'node standalone.ts' } }),
    'scratch/standalone.ts': '',
    'packages/b/build.ts': '',
    'packages/b/observed.ts': '',
    'packages/b/verify.ts': '',
    'doc.ts': '',
    'setup.mjs': '',
  };
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  return workflowScriptInventoryIssues(root);
}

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

  it.each([
    ['corepack pnpm turbo build', ['packages/a/build.ts', 'packages/b/build.ts']],
    ['pnpm exec turbo run //#docs', ['doc.ts', 'setup.mjs']],
    ['pnpm -C packages/a root-test', ['doc.ts', 'setup.mjs']],
    ['pnpm --filter @fixture/a verify', ['packages/a/verify.ts']],
    ['pnpm --filter a verify', ['packages/a/verify.ts']],
    ['pnpm install --frozen-lockfile', ['packages/a/install.ts', 'setup.mjs']],
    ['sfw pnpm install --frozen-lockfile', ['packages/a/install.ts', 'setup.mjs']],
    ['pnpm install --ignore-scripts', []],
    ['cd packages/a/src && node --run verify', ['packages/a/verify.ts']],
    ['cd packages/a/src && pnpm verify', ['packages/a/verify.ts']],
    ['cd packages/a/src && pnpm run verify', ['packages/a/verify.ts']],
    ['cd packages/a/src && pnpm exec node local.ts', ['packages/a/src/local.ts']],
    ['cd scratch && node --run nested', ['scratch/standalone.ts']],
    ['cd packages/a/src && node --run docs', []],
    ['pnpm turbo run probe --filter=${{ matrix.package }}', ['packages/b/observed.ts']],
    [
      'pnpm turbo run build --output-logs errors-only --filter=@fixture/a verify',
      ['packages/a/build.ts', 'packages/a/verify.ts'],
    ],
    ['pnpm turbo run --log-order grouped --filter @fixture/a build', ['packages/a/build.ts']],
  ] as const)('inventories scripts launched by %s', (run, expected) => {
    expect(inventoryIssues(run)).toEqual(
      expected.map(
        (file) =>
          file + ': workflow-launched script is missing from scripts/security/policy-root.json',
      ),
    );
  });

  it.each([
    'pnpm -r verify',
    'pnpm --recursive run verify',
    "pnpm --filter '*' verify",
    "pnpm --filter '@fixture/?' verify",
    'pnpm --filter . verify',
    'pnpm --filter .. verify',
    'pnpm --filter ../other verify',
    'pnpm --filter ./packages verify',
    'pnpm --filter=@fixture/a... verify',
    'pnpm --filter=...^@fixture/a verify',
    "pnpm --filter='!@fixture/a' verify",
    "pnpm --filter='{packages/a}' verify",
    "pnpm --filter='[origin/main]' verify",
    'pnpm --filter=${{ matrix.package }} verify',
    'pnpm --reporter append-only -r verify',
  ])('checks every possible package script for %s', (run) => {
    const paths = inventoryIssues(run).map((issue) => issue.split(':')[0]);
    expect(paths).toEqual(['packages/a/verify.ts', 'packages/b/verify.ts']);
  });

  it.each([
    'pnpm tsx doc.ts',
    'env -u MODE CI=true node doc.ts',
    "bash -c 'node doc.ts'",
    "bash -c -e 'node doc.ts'",
    "bash -c +e 'node doc.ts'",
    "bash +e -c 'node doc.ts'",
    "bash -lc 'node doc.ts'",
    "bash -c -- 'node doc.ts'",
    "sh -ec 'pnpm tsx doc.ts'",
  ])('follows the script launched through %s', (run) => {
    expect(workflowScriptReferences(run, '.', new Set(['doc.ts']))).toEqual(['doc.ts']);
  });

  it.each([
    ['pnpm --unknown-option value verify', 'Unresolved pnpm option'],
    ["sh -c '$COMMAND'", 'Unresolved shell command string'],
    ["pnpm --filter='${{' verify", 'Unresolved pnpm workspace expression'],
    ['pnpm workspace-helper doc.ts', 'Unresolved pnpm executable'],
    ['pnpm exec workspace-helper doc.ts', 'Unresolved pnpm executable'],
    ["bash <<'COMMANDS'\nnode doc.ts\nCOMMANDS", 'Unresolved shell input'],
    ['bash < commands.sh', 'Unresolved shell input'],
    ['sh -s arg', 'Unresolved shell input'],
    ['pnpm turbo run "$task"', 'Expected a literal Turbo task name'],
    ['pnpm turbo run build "$task"', 'Expected a literal Turbo task name'],
  ])('identifies the workflow step containing %s', (run, reason) => {
    const issues = inventoryIssues(run);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('.github/workflows/ci.yml (check, Run check): ' + reason);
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

  it('resolves a relative launch from the directory entered by the step', () => {
    const scripts = new Set(['tools/check.ts', 'check.ts']);
    expect(workflowScriptReferences('cd tools && node check.ts', '.', scripts)).toEqual([
      'tools/check.ts',
    ]);
  });

  it('restores the enclosing directory after a subshell', () => {
    const scripts = new Set(['tools/check.ts', 'tools/next.ts', 'next.ts']);
    expect(
      workflowScriptReferences('(cd tools && node check.ts); node next.ts', '.', scripts),
    ).toEqual(['tools/check.ts', 'next.ts']);
  });

  it('checks either directory after a conditional change', () => {
    const scripts = new Set(['tools/check.ts', 'check.ts']);
    expect(
      workflowScriptReferences(
        'if test -d tools; then cd tools; fi; node check.ts',
        '.',
        scripts,
      ).sort(),
    ).toEqual(['check.ts', 'tools/check.ts']);
  });

  it('reports a tracked launch whose directory is selected at runtime', () => {
    expect(inventoryIssues('cd "$scratch" && node verify.ts')).toEqual([
      '.github/workflows/ci.yml (check, Run check): Unresolved working directory for verify.ts',
    ]);
    expect(inventoryIssues('cd "$scratch" && sha256sum --check receipt')).toEqual([]);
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
