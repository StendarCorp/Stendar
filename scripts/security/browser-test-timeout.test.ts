import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { minimumBrowserTestTimeout } from '../../tests/browser-test-group.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import {
  browserTestTimeoutIssues,
  type DiscoveredRun,
  discoverRun,
  sharedChromeLauncher,
} from './check-browser-test-timeout.ts';

const roots: string[] = [];

const browserWarmUpSetup = 'tests/browser-warm-up.ts';

const warmUp = 'WARM_UP_SETUP';

const warmedUp = `globalSetup: [new URL('${warmUp}', import.meta.url).pathname]`;

const config = (test: string) => `export default { test: { ${warmedUp}, ${test} } };\n`;

const testTimeouts = 'TEST_TIMEOUTS_SETUP';

const readsEachTest = `setupFiles: [new URL('${testTimeouts}', import.meta.url).pathname], provide: { shortestTestMilliseconds: ${minimumBrowserTestTimeout} }`;

const lowTimeouts = `${readsEachTest}, testTimeout: 10_000, hookTimeout: 10_000`;

const bothTimeouts = `${readsEachTest}, testTimeout: ${minimumBrowserTestTimeout}, hookTimeout: ${minimumBrowserTestTimeout}`;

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
    writeFileSync(
      join(repoRoot, path),
      content
        .replaceAll(warmUp, posix.relative(posix.dirname(path), browserWarmUpSetup))
        .replaceAll(testTimeouts, posix.relative(posix.dirname(path), 'tests/test-timeouts.ts')),
    );
  }
  return { repoRoot, trackedFiles: Object.keys(entries) };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('a test home whose tests launch a browser declares timeouts a cold start can meet', () => {
  it('names the launcher and both settings to declare when the home leaves Vitest its defaults', async () => {
    const { issues, checked } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/open.test.ts': headlessLauncher,
        'apps/page/vitest.config.ts': config(readsEachTest),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([
      `apps/page/vitest.config.ts runs apps/page/tests/open.test.ts with test.testTimeout at 5000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
      `apps/page/vitest.config.ts runs apps/page/tests/open.test.ts with test.hookTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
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
        'apps/page/vitest.config.ts': config(lowTimeouts),
      }),
    );

    expect(atFloor.issues).toEqual([]);
    expect(under.issues).toEqual([
      `apps/page/vitest.config.ts runs apps/page/tests/browser.test.ts with test.testTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
      `apps/page/vitest.config.ts runs apps/page/tests/browser.test.ts with test.hookTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
    ]);
  });

  it('refuses a hook that declares its own timeout under the floor, and reads past the waits inside a hook', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': `${headlessLauncher}
describe('browser', () => {
  beforeAll(async () => open(), 5_000);
  afterEach(async () => {
    await vi.waitFor(() => open(), { timeout: 1_000 });
  }, 90_000);
});
`,
        'apps/page/vitest.config.ts': config(bothTimeouts),
      }),
    );

    expect(issues).toEqual([
      `apps/page/tests/browser.test.ts launches a browser and gives a hook a 5000 ms timeout, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; raise it.`,
    ]);
  });

  it.each([
    ['runs without the setup that reads each test', `${readsEachTest}, `, ''],
    [
      'lets that setup accept a shorter test',
      `shortestTestMilliseconds: ${minimumBrowserTestTimeout}`,
      'shortestTestMilliseconds: 10_000',
    ],
  ])('refuses a browser project that %s', async (_name, given, instead) => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': headlessLauncher,
        'apps/page/vitest.config.ts': config(bothTimeouts).replace(given, instead),
      }),
    );

    expect(issues).toEqual([
      `apps/page/vitest.config.ts runs apps/page/tests/browser.test.ts, which launches a browser, and lets its tests declare a timeout under ${minimumBrowserTestTimeout} ms; build its projects with projectsWithBrowserTestsApart, which refuses one.`,
    ]);
  });

  it('finds a package that drives a browser through Playwright or the shared Chrome launcher', async () => {
    const playwright = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': playwrightLauncher,
        'apps/page/vitest.config.ts': config(readsEachTest),
      }),
    );
    const shared = await browserTestTimeoutIssues(
      fixture({
        'apps/page/package.json': '{"name":"page"}',
        'apps/page/tests/browser.test.ts': sharedLauncherImport,
        'apps/page/vitest.config.ts': config(readsEachTest),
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
      `apps/page/vitest.config.ts runs apps/page/tests/browser.test.ts with test.testTimeout at 5000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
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
        'tests/integration/vitest.config.ts': config(lowTimeouts),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([
      `tests/integration/vitest.config.ts runs tests/browser.test.ts with test.testTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
      `tests/integration/vitest.config.ts runs tests/browser.test.ts with test.hookTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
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

const isolatedBrowserProjects = (testsDir: string) => `export default {
  test: {
    projects: [
      { test: { name: 'main', ${bothTimeouts}, include: ['${testsDir}/*.test.ts'], exclude: ['${testsDir}/browser.test.ts'] } },
      { test: { name: 'browser', ${warmedUp}, ${bothTimeouts}, include: ['${testsDir}/browser.test.ts'], sequence: { groupOrder: 1 } } },
    ],
  },
};
`;

describe('a test run warms each browser up and starts it in a test group no other test shares', () => {
  it('names the browser test and a busy neighbour when both share the one test group', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': config(bothTimeouts),
      }),
    );

    expect(issues).toEqual([
      'tests/integration/vitest.config.ts runs tests/browser.test.ts, which launches a browser, in the same test group as a test file that does not, such as tests/busy.test.ts; move the browser tests into their own Vitest project with a sequence.groupOrder no other project shares, so the browser starts on a runner no other test is loading.',
    ]);
  });

  it('accepts browser tests in a project whose group order no other project shares', async () => {
    const { issues, checked } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests'),
      }),
    );

    expect(checked).toBe(1);
    expect(issues).toEqual([]);
  });

  it('refuses a browser project that shares its group order with another project', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          ', sequence: { groupOrder: 1 }',
          '',
        ),
      }),
    );

    expect(issues).toEqual([
      'tests/integration/vitest.config.ts project browser runs tests/browser.test.ts, which launches a browser, in the same test group as a test file that does not, such as tests/busy.test.ts; move the browser tests into their own Vitest project with a sequence.groupOrder no other project shares, so the browser starts on a runner no other test is loading.',
    ]);
  });

  it('reads the timeouts of the project that runs the browser test, not of the root', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          `name: 'browser', ${warmedUp}, ${bothTimeouts}`,
          `name: 'browser', ${warmedUp}, ${readsEachTest}, testTimeout: 10_000`,
        ),
      }),
    );

    expect(issues).toEqual([
      `tests/integration/vitest.config.ts project browser runs tests/browser.test.ts with test.testTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
      `tests/integration/vitest.config.ts project browser runs tests/browser.test.ts with test.hookTimeout at 10000 ms, under the ${minimumBrowserTestTimeout} ms a cold browser start on a loaded runner needs; set it to ${minimumBrowserTestTimeout}.`,
    ]);
  });

  it('refuses a browser project that does not warm the browser up before its tests', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          `name: 'browser', ${warmedUp}, `,
          "name: 'browser', ",
        ),
      }),
    );

    expect(issues).toEqual([
      `tests/integration/vitest.config.ts project browser runs tests/browser.test.ts, which launches a browser, without ${browserWarmUpSetup} in its test.globalSetup; add it, so the browser's one-off cold start on a fresh runner happens before any test's timeout starts.`,
    ]);
  });

  it('refuses a browser test the run never schedules, so no setting of it goes unchecked', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          "include: ['tests/browser.test.ts']",
          "include: ['tests/elsewhere/*.test.ts']",
        ),
      }),
    );

    expect(issues).toEqual([
      'tests/integration/vitest.config.ts does not run tests/browser.test.ts, which launches a browser, so its timeouts, warm-up and test group go unchecked; include it in exactly one project of tests/integration/vitest.config.ts.',
    ]);
  });

  it('refuses a browser test that two projects both schedule', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          ", exclude: ['tests/browser.test.ts']",
          '',
        ),
      }),
    );

    expect(issues).toContain(
      'tests/integration/vitest.config.ts runs tests/browser.test.ts, which launches a browser, 2 times, in projects main, browser; include it in exactly one project, the one that warms the browser up.',
    );
  });

  it('names the projects that schedule a browser test in the order the config declares them, whichever finds its files first', async () => {
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/integration/vitest.config.ts': `export default {
  test: {
    projects: [
      { test: { name: 'main', ${bothTimeouts}, include: ['tests/**/*.test.ts'] } },
      { test: { name: 'browser', ${warmedUp}, ${bothTimeouts}, include: ['tests/browser.test.ts'], sequence: { groupOrder: 1 } } },
    ],
  },
};
`,
        'tests/nested/busy.test.ts': 'export const busy = true;\n',
      }),
    );

    expect(issues).toEqual([
      'tests/integration/vitest.config.ts runs tests/browser.test.ts, which launches a browser, 2 times, in projects main, browser; include it in exactly one project, the one that warms the browser up.',
      `tests/integration/vitest.config.ts project main runs tests/browser.test.ts, which launches a browser, without ${browserWarmUpSetup} in its test.globalSetup; add it, so the browser's one-off cold start on a fresh runner happens before any test's timeout starts.`,
      'tests/integration/vitest.config.ts project main runs tests/browser.test.ts, which launches a browser, in the same test group as a test file that does not, such as tests/nested/busy.test.ts; move the browser tests into their own Vitest project with a sequence.groupOrder no other project shares, so the browser starts on a runner no other test is loading.',
    ]);
  });

  it('reports the same issues however Vitest orders the files it discovers', async () => {
    const files = {
      'tests/browser.test.ts': headlessLauncher,
      'tests/integration/vitest.config.ts': `export default {
  test: {
    projects: [
      { test: { name: 'main', ${bothTimeouts}, include: ['tests/**/*.test.ts'] } },
      { test: { name: 'browser', ${warmedUp}, ${bothTimeouts}, include: ['tests/browser.test.ts'], sequence: { groupOrder: 1 } } },
    ],
  },
};
`,
      'tests/nested/first.test.ts': 'export const busy = true;\n',
      'tests/nested/second.test.ts': 'export const busy = true;\n',
    };
    const declaredFirst = ['main', 'browser'];
    const browserFirst = ['browser', 'main'];
    const ordered =
      (projects: readonly string[], fileDirection: 1 | -1) => (specs: DiscoveredRun['specs']) =>
        specs.toSorted(
          (left, right) =>
            projects.indexOf(left.project) - projects.indexOf(right.project) ||
            fileDirection * left.file.localeCompare(right.file),
        );
    const arrangements = [
      (specs: DiscoveredRun['specs']) => specs,
      (specs: DiscoveredRun['specs']) => specs.toReversed(),
      ordered(declaredFirst, 1),
      ordered(browserFirst, 1),
      ordered(declaredFirst, -1),
      ordered(browserFirst, -1),
    ];
    const repository = fixture(files);
    let snapshot: DiscoveredRun | undefined;
    let discoveries = 0;

    for (const arrange of arrangements) {
      const { issues } = await browserTestTimeoutIssues({
        ...repository,
        discover: async (...where) => {
          if (snapshot === undefined) {
            discoveries += 1;
            snapshot = await discoverRun(...where);
          }
          return { ...snapshot, specs: arrange(snapshot.specs) };
        },
      });

      expect(issues).toEqual([
        'tests/integration/vitest.config.ts runs tests/browser.test.ts, which launches a browser, 2 times, in projects main, browser; include it in exactly one project, the one that warms the browser up.',
        `tests/integration/vitest.config.ts project main runs tests/browser.test.ts, which launches a browser, without ${browserWarmUpSetup} in its test.globalSetup; add it, so the browser's one-off cold start on a fresh runner happens before any test's timeout starts.`,
        'tests/integration/vitest.config.ts project main runs tests/browser.test.ts, which launches a browser, in the same test group as 2 test files that do not, such as tests/nested/first.test.ts; move the browser tests into their own Vitest project with a sequence.groupOrder no other project shares, so the browser starts on a runner no other test is loading.',
      ]);
    }

    expect(discoveries).toBe(1);
    expect(snapshot?.projects).toEqual(declaredFirst);
    expect(
      snapshot?.specs.map(({ project, file }) => `${project} ${posix.basename(file)}`).toSorted(),
    ).toEqual([
      'browser browser.test.ts',
      'main browser.test.ts',
      'main first.test.ts',
      'main second.test.ts',
    ]);
  });

  it('plans the run with only the variables the planner needs, not every variable of the process that checks', async () => {
    vi.stubEnv('STENDAR_PLANNER_SENTINEL', 'inert');
    const { issues } = await browserTestTimeoutIssues(
      fixture({
        'tests/browser.test.ts': headlessLauncher,
        'tests/busy.test.ts': 'export const busy = true;\n',
        'tests/integration/vitest.config.ts': isolatedBrowserProjects('tests').replace(
          `name: 'browser', ${warmedUp}, ${bothTimeouts}`,
          `name: 'browser', ${warmedUp}, ${readsEachTest}, testTimeout: process.env.STENDAR_PLANNER_SENTINEL === undefined ? ${minimumBrowserTestTimeout} : 1, hookTimeout: ${minimumBrowserTestTimeout}`,
        ),
      }),
    );

    expect(issues).toEqual([]);
  });
});

describe('loading the browser test timeout check', () => {
  it('runs nothing when a program whose own arguments start with --plan imports it', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "await import('./check-browser-test-timeout.ts');\nprocess.stdout.write('imported');",
        'importer',
        '--plan',
      ],
      {
        cwd: dirname(fileURLToPath(import.meta.url)),
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH ?? '' },
      },
    );

    expect(output).toBe('imported');
  });
});
