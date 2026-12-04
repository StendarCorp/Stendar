import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  childNodeOptions,
  childNodeOptionsVariable,
  harnessLoadedChannel,
} from '../../../interfaces/cli/tests/child-instrumentation.ts';
import { mutantNamespace, watchChildren } from './child-coverage.ts';

const instrumentedChild = `
import { channel } from 'node:diagnostics_channel';
const namespace = (globalThis.__stryker__ ??= {});
const cover = (mutant) => {
  const coverage = (namespace.mutantCoverage ??= { static: {}, perTest: {} });
  const hits = namespace.currentTestId === undefined
    ? coverage.static
    : (coverage.perTest[namespace.currentTestId] ??= {});
  hits[mutant] = (hits[mutant] ?? 0) + 1;
};
cover('1');
channel(${JSON.stringify(harnessLoadedChannel)}).publish(undefined);
cover('2');
cover('2');
process.stdout.write(String(namespace.activeMutant));
`;

afterEach(() => {
  delete mutantNamespace().mutantCoverage;
});

const watched = (activeMutant: string | undefined) => {
  const children = watchChildren(activeMutant);
  onTestFinished(() => {
    children.credit(undefined);
  });
  return children;
};

const runChild = (nodeOption: string): string => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', instrumentedChild], {
    env: {
      PATH: process.env.PATH,
      ...childNodeOptions({
        [childNodeOptionsVariable]: nodeOption,
        NODE_OPTIONS: '--no-warnings',
      }),
    },
    encoding: 'utf8',
  });
  expect(child.status).toBe(0);
  return child.stdout;
};

describe('a child process of a mutation test run', () => {
  it('runs with the mutant of the test that started it switched on, and credits that test with nothing', () => {
    const children = watched('7');

    const activeMutant = runChild(children.nodeOption);
    children.credit('test-with-mutant');

    expect(activeMutant).toBe('7');
    expect(mutantNamespace().mutantCoverage?.perTest['test-with-mutant']).toBeUndefined();
  });

  it('credits the test that started it with the code it reached after its harness loaded', () => {
    const children = watched(undefined);

    runChild(children.nodeOption);
    runChild(children.nodeOption);
    children.credit('test-in-dry-run');

    expect(mutantNamespace().mutantCoverage?.perTest['test-in-dry-run']).toEqual({ 2: 4 });
  });

  it('credits no test when no test is being measured', () => {
    const children = watched(undefined);

    runChild(children.nodeOption);
    children.credit(undefined);

    expect(mutantNamespace().mutantCoverage).toBeUndefined();
  });
});

describe('the node options a CLI test gives a child it starts', () => {
  it('are none when no mutation run set the preload, not even the ones its parent has', () => {
    expect(childNodeOptions({ NODE_OPTIONS: '--no-warnings' })).toEqual({});
  });
});
