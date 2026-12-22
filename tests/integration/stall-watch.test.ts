import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../isolated-home.js';
import { withWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');

const integrationConfigWithShortLimit = `import config from '../integration/vitest.config.js';
const [project] = config.test.projects;
export default {
  test: { ...project.test, include: ['*.test.ts'], provide: { stallLimitMilliseconds: 5_000 } },
};
`;

const block = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)';

it('ends a test file that stops responding, names it with its last test, and runs the other files', () => {
  const files = {
    'vitest.config.ts': integrationConfigWithShortLimit,
    'blocked.test.ts': `import { it } from 'vitest';
it('returns', () => {});
it('never returns', () => { ${block}; });
`,
    'loading.test.ts': `import { it } from 'vitest';
await new Promise(() => {});
it('is never reached', () => {});
`,
    'slow.test.ts': `import { setTimeout } from 'node:timers/promises';
import { it, vi } from 'vitest';
vi.useFakeTimers();
it('waits longer than the limit without blocking', async () => { await setTimeout(6_000); });
`,
    'blocking-in-turn.test.ts': `import { it } from 'vitest';
const pause = new Int32Array(new SharedArrayBuffer(4));
it.each([1, 2, 3])('blocks for less than the limit, time %i', () => { Atomics.wait(pause, 0, 0, 2_000); });
`,
  };
  const { status, output } = withWorkspaceFixture({ parent: 'tests', files }, (directory) => {
    const result = spawnSync(
      process.execPath,
      [resolve(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
        timeout: 25_000,
        killSignal: 'SIGKILL',
      },
    );
    return {
      status: result.status,
      output: stripVTControlCharacters(result.stdout + result.stderr),
    };
  });

  expect(status, output).toBe(1);
  expect(output).toMatch(
    /blocked\.test\.ts stopped responding for 5 seconds.* The last test it started: never returns$/mu,
  );
  expect(output).toMatch(
    /loading\.test\.ts stopped responding for 5 seconds.* It had not started a test\.$/mu,
  );
  expect(output).toMatch(/Test Files\s+2 passed \(4\)/u);
});
