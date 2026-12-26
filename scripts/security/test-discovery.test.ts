import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

import {
  checkIsolatedHome,
  checkTestDiscovery,
  checkTestTypecheck,
} from './check-test-discovery.ts';
import { matching } from '../../tests/matchers.js';

const roots: string[] = [];

function fixture(files: Record<string, string>) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'stendar-test-discovery-'));
  roots.push(repoRoot);
  const entries = {
    'pnpm-workspace.yaml': "packages:\n  - 'sdk/*'\n",
    'package.json': JSON.stringify({
      scripts: { 'test:integration': 'vitest run --config root.config.mjs' },
    }),
    'root.config.mjs': "export default { test: { include: ['scripts/**/*.test.ts'] } };",
    ...files,
  };
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(repoRoot, path)), { recursive: true });
    writeFileSync(join(repoRoot, path), content);
  }
  return { repoRoot, trackedFiles: Object.keys(entries) };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('tracked tests have an executed project', () => {
  it('accepts real Vitest discovery without executing the test body and ignores tests outside every project root', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'sdk/example/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'sdk/example/caller.test.ts': "throw new Error('Discovery must not execute tests');",
        'scripts/security/check.test.ts': "throw new Error('Discovery must not execute tests');",
        'retired/orphan.test.ts': '',
      }),
    );
    expect(result.issues).toEqual([]);
    expect(result.candidates).toBe(2);
  });

  it('discovers tests when the repo root is a symlink to the real tree', async () => {
    const { repoRoot, trackedFiles } = fixture({
      'sdk/example/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      'sdk/example/caller.test.ts': "throw new Error('Discovery must not execute tests');",
      'scripts/security/check.test.ts': "throw new Error('Discovery must not execute tests');",
      'retired/orphan.test.ts': '',
    });
    const linkRoot = join(tmpdir(), `stendar-test-discovery-link-${process.pid}-${Date.now()}`);
    symlinkSync(repoRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
    roots.push(linkRoot);

    const result = await checkTestDiscovery({ repoRoot: linkRoot, trackedFiles });

    expect(result.issues).toEqual([]);
    expect(result.candidates).toBe(2);
  });

  it('names the config of each Vitest project that discovers a test', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'sdk/example/package.json': JSON.stringify({
          scripts: { test: 'vitest run --config workspace.config.mjs' },
        }),
        'sdk/example/workspace.config.mjs':
          "export default { test: { projects: ['inner/vitest.config.mjs'] } };",
        'sdk/example/inner/vitest.config.mjs':
          "export default { test: { include: ['*.test.ts'] } };",
        'sdk/example/inner/caller.test.ts': '',
        'scripts/security/check.test.ts': '',
      }),
    );
    expect(result.issues).toEqual([]);
    expect(
      result.discoveries.find((discovery) => discovery.command.includes('sdk/example'))
        ?.testProjects,
    ).toEqual(['sdk/example/inner/vitest.config.mjs', 'sdk/example/workspace.config.mjs']);
  });

  it('reports the conventional path when the real config excludes a tracked test', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'sdk/example/package.json': JSON.stringify({
          scripts: { test: 'vitest run --config custom.config.mjs' },
        }),
        'sdk/example/custom.config.mjs':
          "export default { test: { include: ['chosen.test.ts'] } };",
        'sdk/example/chosen.test.ts': '',
        'sdk/example/orphan.spec.ts': '',
        'scripts/unowned.spec.ts': '',
      }),
    );
    expect(result.issues).toEqual([
      'scripts/unowned.spec.ts: no executed test command discovers this file; include it in a CI-owned test project.',
      'sdk/example/orphan.spec.ts: no executed test command discovers this file; include it in a CI-owned test project.',
    ]);
  });

  it('credits only the package test script, not an end-to-end script that a CI step runs', async () => {
    const result = await checkTestDiscovery(
      fixture({
        '.github/workflows/ci.yml':
          'jobs:\n  runtime:\n    steps:\n      - run: corepack pnpm --filter local-runtime test:wasi-e2e\n',
        'sdk/runtime/package.json': JSON.stringify({
          name: 'local-runtime',
          scripts: { 'test:wasi-e2e': 'vitest run --config e2e.config.mjs' },
        }),
        'sdk/runtime/e2e.config.mjs': "export default { test: { include: ['*.e2e.test.ts'] } };",
        'sdk/runtime/wasi.e2e.test.ts': '',
      }),
    );
    expect(result.issues).toEqual([
      'sdk/runtime/wasi.e2e.test.ts: no executed test command discovers this file; include it in a CI-owned test project.',
    ]);
  });

  it('rejects output destinations without overwriting a test file', async () => {
    const input = fixture({
      'sdk/example/package.json': JSON.stringify({
        scripts: { test: 'vitest run --json caller.test.ts' },
      }),
      'sdk/example/caller.test.ts': 'export const original = true;',
    });
    const result = await checkTestDiscovery(input);
    expect(result.issues).toEqual(
      matching.arrayContaining([
        matching.stringContaining('output-writing discovery arguments are unsupported'),
      ]),
    );
    expect(readFileSync(join(input.repoRoot, 'sdk/example/caller.test.ts'), 'utf8')).toBe(
      'export const original = true;',
    );
  });

  it('rejects name-filtered configs instead of counting files that CI only partly executes', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'sdk/example/package.json': JSON.stringify({
          scripts: { test: 'vitest run --config partial.config.mjs' },
        }),
        'sdk/example/partial.config.mjs':
          "export default { test: { testNamePattern: 'only one case' } };",
        'sdk/example/caller.test.ts': '',
      }),
    );
    expect(result.issues).toEqual(
      matching.arrayContaining([
        matching.stringContaining('partial or updating Vitest config cannot prove full discovery'),
        'sdk/example/caller.test.ts: no executed test command discovers this file; include it in a CI-owned test project.',
      ]),
    );
  });

  it('fails with an action for unsupported runners and snapshot artifacts or update scripts', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'sdk/example/package.json': JSON.stringify({
          scripts: { test: 'jest', 'test:update': 'vitest -u' },
        }),
        'sdk/example/caller.test.ts': '',
        'sdk/example/__snapshots__/caller.test.ts.snap': '',
      }),
    );
    expect(result.issues).toEqual(
      matching.arrayContaining([
        matching.stringContaining('sdk/example/package.json#test: unsupported test command'),
        matching.stringContaining(
          'sdk/example/package.json#test:update: remove the snapshot update command',
        ),
        matching.stringContaining(
          'sdk/example/__snapshots__/caller.test.ts.snap: remove the snapshot artifact',
        ),
      ]),
    );
  });
});

describe('every executed test project runs in the shared temporary home', () => {
  it('names each project whose resolved Vitest config leaves out the shared home setup, and only those', async () => {
    const result = await checkTestDiscovery(
      fixture({
        'tests/isolated-home.ts': '',
        'root.config.mjs':
          "export default { test: { include: ['scripts/**/*.test.ts'], globalSetup: ['tests/isolated-home.ts'] } };",
        'scripts/security/check.test.ts': '',
        'sdk/isolated/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'sdk/isolated/vitest.config.mjs':
          "export default { test: { globalSetup: [new URL('../../tests/isolated-home.ts', import.meta.url).pathname] } };",
        'sdk/isolated/caller.test.ts': '',
        'sdk/forgotten/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'sdk/forgotten/vitest.config.mjs': "export default { test: { environment: 'node' } };",
        'sdk/forgotten/caller.test.ts': '',
        'sdk/unconfigured/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'sdk/unconfigured/caller.test.ts': '',
      }),
    );
    expect(result.issues).toEqual([]);
    expect(checkIsolatedHome(result, [])).toEqual([
      "sdk/forgotten/vitest.config.mjs: add tests/isolated-home.ts to test.globalSetup as fileURLToPath(new URL('<path from the config to tests/isolated-home.ts>', import.meta.url)), so its tests run in a temporary home and never reach the developer's real Stendar install.",
      "sdk/unconfigured/ (no Vitest config file): add tests/isolated-home.ts to test.globalSetup as fileURLToPath(new URL('<path from the config to tests/isolated-home.ts>', import.meta.url)), so its tests run in a temporary home and never reach the developer's real Stendar install.",
    ]);
  });

  it('names the config file whose inline projects leave out the shared home setup, and accepts one that only re-exports a config with it', async () => {
    const projects = (setup: string): string =>
      `export default { test: { projects: [{ test: { include: ['scripts/**/*.test.ts']${setup} } }] } };`;
    const discover = (setup: string) =>
      checkTestDiscovery(
        fixture({
          'tests/isolated-home.ts': '',
          'tests/shared.config.mjs': projects(setup),
          'root.config.mjs': "export { default } from './tests/shared.config.mjs';",
          'scripts/security/check.test.ts': '',
        }),
      );
    const rootConfig = [{ path: 'root.config.mjs', text: '' }];

    const complete = await discover(", globalSetup: ['tests/isolated-home.ts']");
    const forgotten = await discover('');

    expect(checkIsolatedHome(complete, rootConfig)).toEqual([]);
    expect(checkIsolatedHome(forgotten, rootConfig)).toEqual([
      matching.stringContaining('root.config.mjs: add tests/isolated-home.ts to test.globalSetup'),
    ]);
  });

  it('names a tracked Vitest config that no CI command loads when its text does not point test.globalSetup at the shared home setup', () => {
    expect(
      checkIsolatedHome({ discoveries: [] }, [
        {
          path: 'scripts/ci/mutation/vitest.config.ts',
          text: "export default { test: { globalSetup: [fileURLToPath(new URL('../../../tests/isolated-home.ts', import.meta.url))] } };",
        },
        {
          path: 'scripts/ci/other/vitest.config.ts',
          text: "export default { test: { globalSetup: [fileURLToPath(new URL('../../tests/isolated-home.ts', import.meta.url))] } };",
        },
      ]),
    ).toEqual([
      "scripts/ci/other/vitest.config.ts: add tests/isolated-home.ts to test.globalSetup as fileURLToPath(new URL('<path from the config to tests/isolated-home.ts>', import.meta.url)), so its tests run in a temporary home and never reach the developer's real Stendar install.",
    ]);
  });
});

describe('tracked tests are typechecked', () => {
  it('accepts a package whose typecheck program includes every one of its tests', async () => {
    const result = await checkTestTypecheck(
      fixture({
        'sdk/example/package.json': JSON.stringify({
          scripts: { typecheck: 'tsc -p tests/tsconfig.json' },
        }),
        'sdk/example/tests/tsconfig.json': JSON.stringify({ include: ['../src', '.'] }),
        'sdk/example/src/index.ts': 'export const value = 1;',
        'sdk/example/tests/caller.test.ts': '',
        'sdk/example/tests/nested/flow.spec.ts': '',
      }),
    );
    expect(result).toEqual({ issues: [], checked: 2 });
  });

  it('reports each test that the package typecheck program leaves out', async () => {
    const result = await checkTestTypecheck(
      fixture({
        'sdk/example/package.json': JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }),
        'sdk/example/tsconfig.json': JSON.stringify({ include: ['src'], exclude: ['tests'] }),
        'sdk/example/src/index.ts': 'export const value = 1;',
        'sdk/example/tests/caller.test.ts': '',
      }),
    );
    expect(result.issues).toEqual([
      'sdk/example/tests/caller.test.ts: sdk/example/package.json#typecheck does not typecheck this test; set it to tsc -p tests/tsconfig.json with a tests/tsconfig.json that includes the tests.',
    ]);
  });

  it('reports a package that owns tests but has no typecheck command it can read', async () => {
    const result = await checkTestTypecheck(
      fixture({
        'sdk/missing/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
        'sdk/missing/tests/caller.test.ts': '',
        'sdk/scripted/package.json': JSON.stringify({
          scripts: { typecheck: 'tsc -p tests/tsconfig.json && echo done' },
        }),
        'sdk/scripted/tests/caller.test.ts': '',
        'sdk/untested/package.json': JSON.stringify({ scripts: {} }),
        'sdk/untested/src/index.ts': '',
      }),
    );
    expect(result.issues).toEqual([
      'sdk/missing/package.json#typecheck: define a typecheck command, tsc -p tests/tsconfig.json, that includes the tests.',
      'sdk/scripted/package.json#typecheck: use a single tsc -p <config> command so this check can read the files it typechecks.',
    ]);
  });
});

describe('loading the discovery check', () => {
  it.each(['--discover', '--report'])(
    'runs nothing when a program whose own arguments start with %s imports it',
    (flag) => {
      const output = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          "await import('./check-test-discovery.ts');\nprocess.stdout.write('imported');",
          'importer',
          flag,
        ],
        {
          cwd: dirname(fileURLToPath(import.meta.url)),
          encoding: 'utf8',
          env: { ...isolatedChildEnvironment(), PATH: process.env.PATH ?? '' },
        },
      );

      expect(output).toBe('imported');
    },
  );

  it('leaves TypeScript unloaded for a caller that only imports the module, until something loads it', () => {
    const typescriptLoaded = `Object.keys(require.cache).some((path) => /[\\\\/]typescript[\\\\/]lib[\\\\/]typescript\\.js$/.test(path))`;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        [
          "import { createRequire } from 'node:module';",
          'const require = createRequire(import.meta.url);',
          "await import('./check-test-discovery.ts');",
          `const afterImport = ${typescriptLoaded};`,
          "require('typescript');",
          `process.stdout.write(JSON.stringify([afterImport, ${typescriptLoaded}]));`,
        ].join('\n'),
      ],
      { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' },
    );

    expect(JSON.parse(output)).toEqual([false, true]);
  });
});
