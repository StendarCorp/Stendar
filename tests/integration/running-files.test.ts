import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createVitest } from 'vitest/node';
import { repositoryRoot, runVitest, temporaryTests } from '../nested-vitest.js';

const waitForRelease = `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, it, onTestFinished } from 'vitest';
const here = (name) => join(import.meta.dirname, name);
const leaveMark = (mark) => appendFileSync(here('marks'), mark + '\\n');
const blockUntilReleased = () => {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let waits = 0; !existsSync(here('released')); waits += 1) {
    if (waits === 1_000) throw new Error('nothing released this file');
    Atomics.wait(cell, 0, 0, 20);
  }
};
`;

const config = `import { nameRunningFiles } from ${JSON.stringify(join(repositoryRoot, 'tests/running-files.ts'))};
const project = (name, include, groupOrder) => ({
  plugins: [nameRunningFiles],
  test: { name, include, maxWorkers: 2, sequence: { groupOrder } },
});
export default {
  test: { projects: [project('first', ['quick.test.ts'], 0), project('last', ['blocked*.test.ts'], 1)] },
};
`;

const lastNotice = (output: string): string =>
  output.match(/^Test files running now: .*$/gmu)?.at(-1) ?? '';

it('names the files that block their processes while they are blocked, however late they start, and lets them pass and clean up', async () => {
  const directory = temporaryTests({
    'vitest.config.ts': config,
    'quick.test.ts': `import { expect, it } from 'vitest';
it('fails', () => { expect('found').toBe('wanted'); });
`,
    'blocked-in-a-test.test.ts': `${waitForRelease}
afterAll(() => leaveMark('file cleaned up'));
it('blocks', () => {
  onTestFinished(() => leaveMark('test cleaned up'));
  blockUntilReleased();
}, 25_000);
`,
    'blocked-while-loading.test.ts': `${waitForRelease}
blockUntilReleased();
it('runs once its file has loaded', () => leaveMark('late test ran'));
`,
  });
  const marks = join(directory, 'marks');
  const marksWhenNamed: boolean[] = [];

  const { exitCode, output } = await runVitest(['--root', directory], {
    env: { GITHUB_ACTIONS: 'true' },
    onOutput: (soFar) => {
      const named = ['blocked-in-a-test.test.ts', 'blocked-while-loading.test.ts'].every((file) =>
        lastNotice(soFar).includes(file),
      );
      if (!named || marksWhenNamed.length > 0) return;
      marksWhenNamed.push(existsSync(marks));
      writeFileSync(join(directory, 'released'), '');
    },
  });

  expect(marksWhenNamed, output).toEqual([false]);
  expect(readFileSync(marks, 'utf8').trim().split('\n').toSorted()).toEqual([
    'file cleaned up',
    'late test ran',
    'test cleaned up',
  ]);
  expect(output).toMatch(/Test Files\s+1 failed \| 2 passed \(3\)/u);
  expect(output).toMatch(/^::error file=.*quick\.test\.ts,/mu);
  expect(lastNotice(output)).toBe('Test files running now: nothing');
  expect(exitCode).toBe(1);
});

it('names files once in every run of the root tests, with and without --config', async () => {
  for (const configFile of [undefined, 'tests/integration/vitest.config.ts']) {
    const vitest = await createVitest('test', {
      ...(configFile === undefined ? {} : { config: configFile }),
      root: repositoryRoot,
      watch: false,
    });
    onTestFinished(() => vitest.close());

    expect(vitest.projects.map(({ name }) => name)).toEqual(['integration', 'integration-browser']);
    expect(
      vitest.config.reporters.filter(
        (reporter) => typeof reporter === 'object' && 'onTestModuleQueued' in reporter,
      ),
    ).toHaveLength(1);
  }
});
