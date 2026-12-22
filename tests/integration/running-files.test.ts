import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, onTestFinished } from 'vitest';
import { createVitest } from 'vitest/node';
import { stopChild } from '../../control/src/resources/process-signal.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const nestedRunLimitMilliseconds = 20_000;

const startVitest = (files: Readonly<Record<string, string>>) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-running-files-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  symlinkSync(join(repositoryRoot, 'node_modules'), join(directory, 'node_modules'));
  const config = `import { nameRunningFiles } from ${JSON.stringify(join(repositoryRoot, 'tests/running-files.ts'))};
export default { plugins: [nameRunningFiles(1)], test: { include: ['*.test.ts'] } };
`;
  for (const [name, source] of Object.entries({ ...files, 'vitest.config.ts': config }))
    writeFileSync(join(directory, name), source);
  const child = spawn(
    process.execPath,
    [join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
    {
      cwd: repositoryRoot,
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  onTestFinished(async () => {
    await stopChild(child, { group: true });
  });
  let output = '';
  const reading = new EventTarget();
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += stripVTControlCharacters(chunk);
      reading.dispatchEvent(new Event('read'));
    });
  const signal = AbortSignal.timeout(nestedRunLimitMilliseconds);
  return {
    child,
    output: () => output,
    ended: () => once(child, 'close', { signal }),
    printed: async (text: string) => {
      while (!output.includes(text)) await once(reading, 'read', { signal });
    },
  };
};

it('names each file that is still running, again and again, and changes nothing about how it ends', async () => {
  const run = startVitest({
    'blocking.test.ts': `import { setTimeout } from 'node:timers/promises';
import { it } from 'vitest';
it('waits', async () => { await setTimeout(500); });
it('blocks', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000); });
`,
    'loading.test.ts': `import { setTimeout } from 'node:timers/promises';
import { it } from 'vitest';
await setTimeout(3_000);
it('starts late', () => {});
`,
    'quick.test.ts': `import { expect, it } from 'vitest';
it('fails', () => { expect('found').toBe('wanted'); });
`,
  });

  await run.ended();

  for (const notice of [
    'blocking.test.ts is still running after 1 seconds. The last test it reported starting, though a later one may have begun: waits',
    'blocking.test.ts is still running after 2 seconds. The last test it reported starting, though a later one may have begun: waits',
    'loading.test.ts is still running after 1 seconds. It has not reported a test yet.',
    'loading.test.ts is still running after 2 seconds. It has not reported a test yet.',
  ])
    expect(run.output()).toContain(notice);
  expect(run.output()).not.toContain('quick.test.ts is still running');
  expect(run.output()).toMatch(/Test Files\s+1 failed \| 2 passed \(3\)/u);
  expect(run.output()).toMatch(/^::error file=.*quick\.test\.ts,/mu);
  expect(run.child.exitCode).toBe(1);
});

it('has named a file that never returns by the time the run is ended from outside', async () => {
  const run = startVitest({
    'blocked.test.ts': `import { it } from 'vitest';
it('blocks', () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000); });
`,
  });

  await run.printed('blocked.test.ts is still running after 1 seconds.');
  await stopChild(run.child, { group: true });

  expect(run.output()).not.toMatch(/Test Files/u);
});

it('is part of every run of the root tests, once', async () => {
  const vitest = await createVitest('test', {
    config: join(repositoryRoot, 'tests/integration/vitest.config.ts'),
    root: repositoryRoot,
    watch: false,
  });
  onTestFinished(() => vitest.close());

  const naming = vitest.config.reporters.filter(
    (reporter) => typeof reporter === 'object' && 'onTestModuleQueued' in reporter,
  );

  expect(vitest.projects.length).toBeGreaterThan(1);
  expect(naming).toHaveLength(1);
});
