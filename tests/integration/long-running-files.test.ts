import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../isolated-home.js';
import { withWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');

const integrationReportersWithShortNotice = `import config from '../integration/vitest.config.js';
export default {
  test: {
    include: ['*.test.ts'],
    reporters: config.test.reporters.map((reporter) =>
      typeof reporter === 'string' ? reporter : new reporter.constructor(2),
    ),
  },
};
`;

const files = {
  'vitest.config.ts': integrationReportersWithShortNotice,
  'blocking.test.ts': `import { setTimeout } from 'node:timers/promises';
import { it } from 'vitest';
it('waits', async () => { await setTimeout(500); });
it('blocks', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000); });
`,
  'loading.test.ts': `import { setTimeout } from 'node:timers/promises';
import { it } from 'vitest';
await setTimeout(4_000);
it('starts late', () => {});
`,
  'quick.test.ts': `import { it } from 'vitest';
it('returns', () => {});
`,
};

it('names each test file that is still running after a while and lets it finish', () => {
  const { status, output } = withWorkspaceFixture({ parent: 'tests', files }, (directory) => {
    const result = spawnSync(
      process.execPath,
      [resolve(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, CI: 'true' },
      },
    );
    return {
      status: result.status,
      output: stripVTControlCharacters(result.stdout + result.stderr),
    };
  });

  expect(status, output).toBe(0);
  expect(output.match(/^\S+ is still running after 2 seconds\..*$/gmu)?.toSorted()).toEqual([
    'blocking.test.ts is still running after 2 seconds. The last test it reported starting, though a later one may have begun: waits',
    'loading.test.ts is still running after 2 seconds. It has not reported a test yet.',
  ]);
  expect(output).toMatch(/Test Files\s+3 passed \(3\)/u);
});
