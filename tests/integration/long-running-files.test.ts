import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, onTestFinished, vi } from 'vitest';
import { processRunning, stopChild } from '../../control/src/resources/process-signal.js';
import { isolatedChildEnvironment } from '../isolated-home.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const nestedRunLimitMilliseconds = 20_000;

const integrationReportersWithShortNotice = `import config from ${JSON.stringify(join(repositoryRoot, 'tests/integration/vitest.config.ts'))};
export default {
  test: {
    include: ['*.test.ts'],
    reporters: config.test.reporters.map((reporter) =>
      typeof reporter === 'string' ? reporter : new reporter.constructor(2),
    ),
  },
};
`;

const fixture = (files: Readonly<Record<string, string>>): string => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'stendar-long-running-files-')));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  symlinkSync(join(repositoryRoot, 'node_modules'), join(directory, 'node_modules'));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source);
  return directory;
};

const runVitest = async (directory: string, stop?: AbortSignal) => {
  const limit = AbortSignal.timeout(nestedRunLimitMilliseconds);
  const child = spawn(
    process.execPath,
    [join(repositoryRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--root', directory],
    {
      cwd: repositoryRoot,
      env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output += stripVTControlCharacters(chunk);
    });
  }
  try {
    await once(child, 'close', {
      signal: stop === undefined ? limit : AbortSignal.any([limit, stop]),
    });
    return { status: child.exitCode, output };
  } catch (cause) {
    throw new Error(`The nested test run was stopped before it ended.\n${output}`, { cause });
  } finally {
    if (child.pid !== undefined) await stopChild(child, { group: true });
  }
};

it('names each test file that is still running after a while and lets it finish', async () => {
  const directory = fixture({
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
  });

  const { status, output } = await runVitest(directory);

  expect(status, output).toBe(0);
  expect(output.match(/^\S+ is still running after 2 seconds\..*$/gmu)?.toSorted()).toEqual([
    'blocking.test.ts is still running after 2 seconds. The last test it reported starting, though a later one may have begun: waits',
    'loading.test.ts is still running after 2 seconds. It has not reported a test yet.',
  ]);
  expect(output).toMatch(/Test Files\s+3 passed \(3\)/u);
});

it('stops a nested run that is cut short, with the blocked test process it started', async () => {
  const directory = fixture({
    'blocking.test.ts': `import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
it('blocks', () => {
  writeFileSync(new URL('blocked', import.meta.url), String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25_000);
});
`,
  });
  const stop = new AbortController();
  const blocked = vi
    .waitFor(
      () => {
        const pid = Number(readFileSync(join(directory, 'blocked'), 'utf8'));
        expect(processRunning(pid)).toBe(true);
        return pid;
      },
      { timeout: 15_000 },
    )
    .finally(() => {
      stop.abort();
    });

  await expect(runVitest(directory, stop.signal)).rejects.toThrow(/stopped before it ended/u);

  expect(processRunning(await blocked)).toBe(false);
});
