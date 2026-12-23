import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repositoryRoot, runVitest, temporaryTests } from '../nested-vitest.js';
import { committedWorkflows, longestTestInStep } from '../root-run.js';

const workflow = (job: string, jobLimit: string, ...steps: readonly string[]): string =>
  `on: push
jobs:
  ${job}:
    ${jobLimit}
    steps:
${steps.map((step) => `      - { run: pnpm test, ${step} }\n`).join('')}`;

describe('a GitHub step that runs root tests', () => {
  it.each([
    ['pull-request-static', 'root-tests-intake', 5],
    ['pull-request-static', 'root-tests-diagnostics', 5],
    ['pull-request-static', 'root-tests-oxc', 5],
    ['pull-request-static', 'root-tests-lockfile', 5],
    ['pull-request-static', 'root-tests-docs-contracts', 5],
    ['pull-request-static', 'root-tests-skill-sources', 5],
    ['pull-request-static', 'root-tests-policy-root', 5],
    ['pull-request-static', 'root-tests-docs-style', 5],
    ['pull-request-static', 'root-tests-docs-telemetry', 5],
    ['pull-request-unit-tests', 'root-tests-contracts', 20],
    ['integration-test', 'root-tests-integration', 20],
    ['release-installed', 'root-tests-release-installed', 5],
    ['linux-x64', 'root-tests-release-contents', 5],
    ['supply-chain-ioc', 'root-tests-ioc', 12],
  ])(
    'is found by its id in the job %s: %s allows tests of up to %i minutes',
    (job, step, minutes) => {
      const { milliseconds } = longestTestInStep(committedWorkflows(), { job, step });

      expect(Math.round(milliseconds / 60_000)).toBe(minutes);
    },
  );

  it.each([
    ['has no id', [workflow('test', 'timeout-minutes: 30', 'timeout-minutes: 5')], '__run'],
    [
      'shares its id with a step of another workflow',
      [
        workflow('test', 'timeout-minutes: 30', 'id: suite, timeout-minutes: 5'),
        workflow('test', 'timeout-minutes: 30', 'id: suite, timeout-minutes: 5'),
      ],
      'suite',
    ],
    ['has no limit', [workflow('test', 'timeout-minutes: 30', 'id: suite')], 'suite'],
    [
      'has a limit of 0',
      [workflow('test', 'timeout-minutes: 30', 'id: suite, timeout-minutes: 0')],
      'suite',
    ],
    [
      'has a limit that only GitHub can work out',
      [
        workflow(
          'test',
          'timeout-minutes: 30',
          "id: suite, timeout-minutes: '${{ matrix.minutes }}'",
        ),
      ],
      'suite',
    ],
    [
      "has its job's own limit",
      [workflow('test', 'timeout-minutes: 30', 'id: suite, timeout-minutes: 30')],
      'suite',
    ],
    [
      'is in a job with no limit',
      [workflow('test', 'runs-on: ubuntu-24.04', 'id: suite, timeout-minutes: 5')],
      'suite',
    ],
  ])('is refused when it %s', (_name, workflows, step) => {
    expect(() => longestTestInStep(workflows, { job: 'test', step })).toThrow(
      /^The root tests run in the GitHub step /u,
    );
  });

  it('is told apart from a step with the same id in another job', () => {
    const limits = longestTestInStep(
      [
        workflow('other', 'timeout-minutes: 30', 'id: suite'),
        workflow('test', 'timeout-minutes: 30', 'id: suite, timeout-minutes: 5'),
      ],
      { job: 'test', step: 'suite' },
    );

    expect(limits.milliseconds).toBeLessThan(300_000);
    expect(limits.milliseconds).toBeGreaterThan(299_000);
  });
});

describe('a run of the root tests', () => {
  const intakeStep = {
    GITHUB_ACTIONS: 'true',
    GITHUB_JOB: 'pull-request-static',
    GITHUB_ACTION: 'root-tests-intake',
  };
  const quickTest = 'scripts/security/check-public-intake.test.ts';

  it('starts without --config in a GitHub step with a fitting limit, and names its files', async () => {
    const { exitCode, output } = await runVitest([quickTest], {
      env: intakeStep,
    });

    expect(output).toContain(`Test files running now: ${quickTest}`);
    expect(exitCode, output).toBe(0);
  });

  it.each([
    [
      'in a GitHub step with no id',
      [],
      { GITHUB_JOB: 'pull-request-static', GITHUB_ACTION: '__run_9' },
      'GitHub step __run_9',
    ],
    ['on GitHub when the step is hidden from it', [], {}, 'GitHub step (unknown)'],
  ])('refuses to start %s', async (_name, args, step, problem) => {
    const { exitCode, output } = await runVitest([...args, quickTest], {
      env: { GITHUB_ACTIONS: 'true', ...step },
    });

    expect(output).toContain(problem);
    expect(output).not.toContain('Test files running now');
    expect(exitCode).toBe(1);
  });

  it.each([
    ['its GitHub step', 12, intakeStep, 'its GitHub step root-tests-intake ends after 5 minutes.'],
    ['a root test may', 40, {}, 'a root test may take 20 minutes.'],
  ])('fails a file whose tests may take longer than %s', async (_name, retries, env, limit) => {
    const { exitCode, output } = await runVitest([quickTest, `--retry=${String(retries)}`], {
      env,
    });

    expect(output).toContain(`retries and repeats included, but ${limit}`);
    expect(output).not.toMatch(/Tests\s+\d+ passed/u);
    expect(exitCode).toBe(1);
  });

  it("refuses to start at the repository root with a package's config", async () => {
    const { exitCode, output } = await runVitest([
      '--config',
      'control/vitest.config.ts',
      quickTest,
    ]);

    expect(output).toContain('starts at the repository root with control/vitest.config.ts');
    expect(output).not.toMatch(/Tests\s+\d+ passed/u);
    expect(exitCode).toBe(1);
  });

  it.each(['testTimeout', 'hookTimeout'])(
    'refuses to start when the config sets %s to 0',
    async (setting) => {
      const directory = temporaryTests({
        'vitest.config.ts': `export default { test: { ${setting}: 0, globalSetup: [${JSON.stringify(join(repositoryRoot, 'tests/root-run.ts'))}] } };\n`,
        'any.test.ts': "import { it } from 'vitest';\nit('runs', () => {});\n",
      });

      const { exitCode, output } = await runVitest(['--root', directory]);

      expect(output).toContain(`sets ${setting} to 0 ms`);
      expect(output).not.toMatch(/Tests\s+\d+ passed/u);
      expect(exitCode).toBe(1);
    },
  );
});

describe("each test's own timeout, as Vitest reads it", () => {
  const files = {
    fits: "it('fits', { timeout: 20_000, retry: 2 }, () => {});",
    positional: "it('positional', () => {}, 0);",
    option: "it('option', { timeout: 0 }, () => {});",
    infinite: "it('infinite', () => {}, Infinity);",
    negative: "it('negative', () => {}, -1);",
    configured: "vi.setConfig({ testTimeout: 0 });\nit('configured', () => {});",
    suite: "describe('suite', { timeout: 60_001 }, () => { it('suite', () => {}); });",
    shadowed:
      "const limit = 1_000;\ndescribe('suite', () => { const limit = 60_001; it('shadowed', () => {}, limit); });",
    extended: "import { slow } from './slow.ts';\nslow('extended', () => {}, 60_001);",
    table: "it.each`value\n${1}`('table', () => {}, 60_001);",
    retried: "it('retried', { timeout: 20_000, retry: 3 }, () => {});",
    delayed: "it('delayed', { timeout: 20_000, retry: { count: 1, delay: 20_001 } }, () => {});",
    repeated: "it('repeated', { timeout: 20_000, repeats: 3 }, () => {});",
  };

  it('fails a file before anything in it runs when a test has no limit or may take too long', async () => {
    const directory = temporaryTests({
      'vitest.config.ts': `export default {
  test: {
    include: ['*.test.ts'],
    setupFiles: [${JSON.stringify(join(repositoryRoot, 'tests/test-timeouts.ts'))}],
    provide: { longestTest: { milliseconds: 60_000, reason: 'this run ends after a minute' } },
  },
};
`,
      'slow.ts': "import { it } from 'vitest';\nexport const slow = it.extend({});\n",
      ...Object.fromEntries(
        Object.entries(files).map(([name, source]) => [
          `${name}.test.ts`,
          `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, it, vi } from 'vitest';
beforeAll(() => writeFileSync(join(import.meta.dirname, '${name}.ran'), ''));
${source}
`,
        ]),
      ),
    });

    const { exitCode, output } = await runVitest(['--root', directory]);
    const ran = Object.keys(files).filter((name) => existsSync(join(directory, `${name}.ran`)));

    expect(ran, output).toEqual(['fits']);
    expect(output).toMatch(/Test Files\s+12 failed \| 1 passed \(13\)/u);
    expect(
      output.match(/"\w+" has no time limit, but this run ends after a minute\./gu),
    ).toHaveLength(5);
    expect(exitCode).toBe(1);
  });

  it('fails a browser file with a test under the cold start minimum', async () => {
    const directory = temporaryTests({
      'vitest.config.ts': `export default {
  test: {
    testTimeout: 30_000,
    setupFiles: [${JSON.stringify(join(repositoryRoot, 'tests/test-timeouts.ts'))}],
    provide: { shortestTestMilliseconds: 30_000 },
  },
};
`,
      'long-enough.test.ts': "import { it } from 'vitest';\nit('waits', () => {});\n",
      'too-short.test.ts':
        "import { it } from 'vitest';\nconst short = 29_999;\nit('hurries', () => {}, short);\n",
    });

    const { exitCode, output } = await runVitest(['--root', directory]);

    expect(output).toContain(
      '"hurries" sets its timeout to 29999 ms, instead of at least the 30000 ms',
    );
    expect(output).toMatch(/Test Files\s+1 failed \| 1 passed \(2\)/u);
    expect(exitCode).toBe(1);
  });
});
