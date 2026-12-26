import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createVitest } from 'vitest/node';
import { repositoryRoot, runVitest, temporaryTests } from '../nested-vitest.js';

const blockUntilReleased = `import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, it, onTestFinished } from 'vitest';
const leaveMark = (mark) => appendFileSync(join(import.meta.dirname, 'marks'), mark + '\\n');
const blockUntilReleased = () => execFileSync('cat', [import.meta.filename + '.pipe'], { timeout: 20_000 });
`;

const blockedFiles = {
  'blocked-in-a-test.test.ts': `${blockUntilReleased}
afterAll(() => leaveMark('file cleaned up'));
it('blocks', () => {
  onTestFinished(() => leaveMark('test cleaned up'));
  blockUntilReleased();
}, 25_000);
`,
  'blocked-while-loading.test.ts': `${blockUntilReleased}
blockUntilReleased();
it('runs once its file has loaded', () => leaveMark('late test ran'));
`,
  'blocked-after-a-failed-setup.test.ts': `${blockUntilReleased}
beforeAll(() => { throw new Error('setup failed'); });
afterAll(() => {
  blockUntilReleased();
  leaveMark('failed file cleaned up');
}, 25_000);
it('never runs', () => {});
`,
};

const config = `import { nameRunningFiles } from ${JSON.stringify(join(repositoryRoot, 'tests/running-files.ts'))};
const project = (name, include, groupOrder) => ({
  plugins: [nameRunningFiles],
  test: { name, include, maxWorkers: 3, sequence: { groupOrder } },
});
export default {
  test: { projects: [project('first', ['quick.test.ts'], 0), project('last', ['blocked*.test.ts'], 1)] },
};
`;

const lastNotice = (output: string): string =>
  output.match(/^Test files started and not finished: .*$/gmu)?.at(-1) ?? '';

const openOnceSomethingReads = (pipe: string): number | undefined => {
  try {
    return openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENXIO') return undefined;
    throw error;
  }
};

it('names the files that block their processes while they are blocked, however late they start, and lets them clean up', async () => {
  const directory = temporaryTests({
    'vitest.config.ts': config,
    'quick.test.ts': `import { expect, it } from 'vitest';
it('fails', () => { expect('found').toBe('wanted'); });
`,
    ...blockedFiles,
  });
  const files = Object.keys(blockedFiles);
  const pipes = files.map((file) => join(directory, `${file}.pipe`));
  execFileSync('mkfifo', pipes);
  const heldOpen = new Map<string, number>();
  const release = (): void => {
    for (const pipe of heldOpen.values()) closeSync(pipe);
    heldOpen.clear();
  };
  let soFar = '';
  const run = runVitest(['--root', directory], {
    env: { GITHUB_ACTIONS: 'true' },
    onOutput: (output) => {
      soFar = output;
    },
  });
  onTestFinished(async () => {
    release();
    await run;
  });

  await vi.waitFor(
    () => {
      for (const pipe of pipes) {
        const opened = heldOpen.has(pipe) ? undefined : openOnceSomethingReads(pipe);
        if (opened !== undefined) heldOpen.set(pipe, opened);
      }
      expect([...heldOpen.keys()].toSorted(), soFar).toEqual(pipes.toSorted());
      for (const file of files) expect(lastNotice(soFar), soFar).toContain(file);
    },
    { timeout: 15_000 },
  );
  release();
  const { exitCode, output } = await run;

  expect(readFileSync(join(directory, 'marks'), 'utf8').trim().split('\n').toSorted()).toEqual([
    'failed file cleaned up',
    'file cleaned up',
    'late test ran',
    'test cleaned up',
  ]);
  expect(output).toMatch(/Test Files\s+2 failed \| 2 passed \(4\)/u);
  expect(output).toMatch(/^::error file=.*quick\.test\.ts,/mu);
  expect(lastNotice(output)).toBe('Test files started and not finished: none');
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
