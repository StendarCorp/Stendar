import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  browserTestTimeoutIssues,
  minimumBrowserTestTimeout,
  sharedChromeLauncher,
} from './check-browser-test-timeout.ts';

const roots: string[] = [];

const config = (test: string) =>
  `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { ${test} } });\n`;

const bothTimeouts = `testTimeout: ${minimumBrowserTestTimeout}, hookTimeout: ${minimumBrowserTestTimeout}`;

const headlessLauncher = "export const args = ['--headless=new'];\n";

const sharedLauncherImport = `import { openChromePage } from '../../../${sharedChromeLauncher.replace(/\.ts$/u, '.js')}';\nexport const open = openChromePage;\n`;

const playwrightLauncher =
  "import { chromium } from 'playwright';\nexport const open = () => chromium.launch();\n";

function fixture(files: Record<string, string>) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'stendar-browser-timeout-'));
  roots.push(repoRoot);
  const entries = {
    'package.json':
      '{"name":"root","scripts":{"test:integration":"vitest run --config tests/integration/vitest.config.ts"}}',
    'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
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

describe('a test home whose tests launch a browser declares timeouts a cold start can meet', () => {
  it('names the launcher and both settings to declare when the home leaves Vitest its defaults', async () => {
    const { issues, checked } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/open.test.ts': headlessLauncher,
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([
      `apps/page/tests/open.test.ts launches a browser, so apps/page/vitest.config.ts must set test.testTimeout instead of relying on Vitest's 5000 ms default; set it to ${minimumBrowserTestTimeout}.`,
      `apps/page/tests/open.test.ts launches a browser, so apps/page/vitest.config.ts must set test.hookTimeout instead of relying on Vitest's 10000 ms default; set it to ${minimumBrowserTestTimeout}.`,
    ]);
  });

  it('accepts timeouts at the floor a cold browser start needs and refuses either one under it', async () => {
    const atFloor = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': headlessLauncher,
        'apps/page/vitest.config.ts': config(bothTimeouts),
      }),
    );
    const under = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': headlessLauncher,
        'apps/page/vitest.config.ts': config('testTimeout: 10_000, hookTimeout: 10_000'),
      }),
    );

    expect(atFloor.issues).toEqual([]);
    expect(under.issues).toEqual([
      `apps/page/vitest.config.ts sets test.testTimeout to 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
      `apps/page/vitest.config.ts sets test.hookTimeout to 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
    ]);
  });

  it('refuses a test, suite or hook that declares its own timeout under the floor, and reads past the waits inside a test', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': `${headlessLauncher}
describe('browser', () => {
  beforeAll(async () => open(), 5_000);
  it('opens', async () => {
    await vi.waitFor(() => open(), { timeout: 1_000 });
  }, 20_000);
  it('opens again', { timeout: 90_000 }, async () => open());
});
`,
        'apps/page/vitest.config.ts': config(bothTimeouts),
      }),
    );

    expect(issues).toEqual([
      `apps/page/tests/browser.test.ts launches a browser and declares a 5000 ms timeout, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
      `apps/page/tests/browser.test.ts launches a browser and declares a 20000 ms timeout, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
    ]);
  });

  it('finds a package that drives a browser through Playwright or the shared Chrome launcher', async () => {
    const playwright = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': playwrightLauncher,
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );
    const shared = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': sharedLauncherImport,
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );

    expect(playwright.checked).toBe(1);
    expect(shared.checked).toBe(1);
    expect([...playwright.issues, ...shared.issues]).toHaveLength(4);
  });

  it('finds a browser launch however the test loads its driver or launcher', async () => {
    const launches = {
      'a double-quoted shared launcher import': `import { openChromePage } from "../../../${sharedChromeLauncher.replace(/\.ts$/u, '.js')}";\nexport const open = openChromePage;\n`,
      'a dynamic driver import':
        "export const open = async () => (await import('playwright')).chromium.launch();\n",
      'a re-exported shared launcher': `export { openChromePage } from '../../../${sharedChromeLauncher.replace(/\.ts$/u, '.js')}';\n`,
      'a helper that launches':
        "import { open } from '../src/helper.js';\nexport const run = open;\n",
    };
    const results = await Promise.all(
      Object.values(launches).map((source) =>
        browserTestTimeoutIssues(
          fixture({
            'apps/page/package.json': '{"name":"page"}',
            'apps/page/tests/browser.test.ts': source,
            'apps/page/src/helper.ts': headlessLauncher.replace('args', 'open'),
            'apps/page/vitest.config.ts': config(bothTimeouts),
          }),
        ),
      ),
    );

    expect(
      Object.fromEntries(
        Object.keys(launches).map((name, index) => [name, results[index]?.checked]),
      ),
    ).toEqual(Object.fromEntries(Object.keys(launches).map((name) => [name, 1])));
  });

  it('leaves a test alone that names a launch or the headless flag only in a string or a comment', async () => {
    const { checked } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/unit.test.ts': [
          "import { chromium } from 'playwright';",
          "export const note = 'call chromium.launch() with --headless to open one';",
          '// chromium.launch();',
          'export const kind = chromium.name();',
          "export const isHeadless = (argument: string) => argument === '--headless';",
          "export const isNewHeadless = (argument: string) => argument.startsWith('--headless=');",
          '',
        ].join('\n'),
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );

    expect(checked).toBe(0);
  });

  it('counts an import of the shared Chrome launcher as a launch whatever the launcher spells out', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        [sharedChromeLauncher]: 'export const openChromePage = () => undefined;\n',
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': sharedLauncherImport,
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );

    expect(issues).toContain(
      `apps/page/tests/browser.test.ts launches a browser, so apps/page/vitest.config.ts must set test.testTimeout instead of relying on Vitest's 5000 ms default; set it to ${minimumBrowserTestTimeout}.`,
    );
  });

  it('reads a wide web of shared helpers that never launch a browser once per file rather than once per path', async () => {
    const layers = 40;
    const helpers: Record<string, string> = {};
    for (let layer = 0; layer < layers; layer += 1) {
      for (const side of ['a', 'b']) {
        helpers[`apps/page/src/layer-${layer}-${side}.ts`] =
          layer === layers - 1
            ? 'export const done = true;\n'
            : `import './layer-${layer + 1}-a.js';\nimport './layer-${layer + 1}-b.js';\n`;
      }
    }
    const { checked } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': "import '../src/layer-0-a.js';\n",
        'apps/page/vitest.config.ts': config(bothTimeouts),
        ...helpers,
      }),
    );

    expect(checked).toBe(0);
  });

  it('checks the tests outside every workspace package against the configuration the integration script names', async () => {
    const { issues, checked } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/integration/vitest.config.ts': config('testTimeout: 10_000, hookTimeout: 10_000'),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([
      `tests/integration/vitest.config.ts sets test.testTimeout to 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
      `tests/integration/vitest.config.ts sets test.hookTimeout to 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
    ]);
  });

  it('reads a Vitest configuration written in another module format', async () => {
    const { issues, checked } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': headlessLauncher,
        'apps/page/vitest.config.mts': config(bothTimeouts),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([]);
  });

  it('leaves a home alone when only its prose and its source outside the tests name a browser', async () => {
    const { checked, issues } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/README.md': "It needs 'google-chrome' on PATH and runs it with --headless.\n",
        'apps/page/src/index.ts': "export const args = ['--headless=new'];\n",
        'apps/page/tests/unit.test.ts': 'export const sum = 1;\n',
        'apps/page/vitest.config.ts': config("environment: 'node'"),
      }),
    );

    expect(checked).toBe(0);
    expect(issues).toEqual([]);
  });
});
