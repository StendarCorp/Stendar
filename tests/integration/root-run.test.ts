import { join } from 'node:path';
import { expect, it } from 'vitest';
import { repositoryRoot, runVitest, temporaryTests } from '../nested-vitest.js';

const quickTest = 'scripts/security/check-public-intake.test.ts';

it('a run of the root tests without --config names its files', async () => {
  const { exitCode, output } = await runVitest([quickTest]);

  expect(output).toContain(`Test files started and not finished: ${quickTest}`);
  expect(exitCode, output).toBe(0);
});

it("a run at the repository root with a package's config is refused", async () => {
  const { exitCode, output } = await runVitest(['--config', 'control/vitest.config.ts', quickTest]);

  expect(output).toContain('starts at the repository root with control/vitest.config.ts');
  expect(output).not.toMatch(/Tests\s+\d+ passed/u);
  expect(exitCode).toBe(1);
});

it('a browser file fails before its tests run when one is under the cold start minimum, however its timeout is given', async () => {
  const tests = {
    fits: "it('fits', () => {}, 30_000);",
    configured: "it('configured', () => {});",
    positional: "it('positional', () => {}, 29_999);",
    shadowed:
      "const limit = 30_000;\ndescribe('suite', () => { const limit = 29_999; it('shadowed', () => {}, limit); });",
    suite: "describe('suite', { timeout: 29_999 }, () => { it('suite', () => {}); });",
    unlimited: "it('unlimited', () => {}, 0);",
    odd: "it('odd', () => {}, Number.NaN);",
  };
  const directory = temporaryTests({
    'vitest.config.ts': `export default {
  test: {
    testTimeout: 30_000,
    setupFiles: [${JSON.stringify(join(repositoryRoot, 'tests/test-timeouts.ts'))}],
    provide: { shortestTestMilliseconds: 30_000 },
  },
};
`,
    ...Object.fromEntries(
      Object.entries(tests).map(([name, source]) => [
        `${name}.test.ts`,
        `import { describe, it } from 'vitest';\n${source}\n`,
      ]),
    ),
  });

  const { exitCode, output } = await runVitest(['--root', directory]);

  for (const name of ['positional', 'shadowed', 'suite', 'unlimited', 'odd'])
    expect(output).toContain(`"${name}" sets its timeout to `);
  expect(output).toMatch(/Test Files\s+5 failed \| 2 passed \(7\)/u);
  expect(output).toMatch(/Tests\s+2 passed \| 5 skipped \(7\)/u);
  expect(exitCode).toBe(1);
});
