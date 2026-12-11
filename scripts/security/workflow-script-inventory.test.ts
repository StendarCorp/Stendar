import { describe, expect, it } from 'vitest';
import { workflowScriptReferences } from './workflow-script-inventory.ts';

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
