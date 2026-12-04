import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { harnessLoadedChannel } from '../../../interfaces/cli/tests/child-instrumentation.ts';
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

const runChild = (nodeOption: string): string => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', instrumentedChild], {
    env: { PATH: process.env.PATH, NODE_OPTIONS: nodeOption },
    encoding: 'utf8',
  });
  expect(child.status).toBe(0);
  return child.stdout;
};

describe('a child process of a mutation test run', () => {
  it('runs with the mutant of the test that started it switched on, and credits that test with nothing', () => {
    const children = watchChildren('7');

    const activeMutant = runChild(children.nodeOption);
    children.credit('test-with-mutant');

    expect(activeMutant).toBe('7');
    expect(mutantNamespace().mutantCoverage?.perTest['test-with-mutant']).toBeUndefined();
  });

  it('credits the test that started it with the code it reached after its harness loaded', () => {
    const children = watchChildren(undefined);

    runChild(children.nodeOption);
    runChild(children.nodeOption);
    children.credit('test-in-dry-run');

    expect(mutantNamespace().mutantCoverage?.perTest['test-in-dry-run']).toEqual({ 2: 4 });
  });

  it('credits no test when no test is being measured', () => {
    const children = watchChildren(undefined);

    runChild(children.nodeOption);
    children.credit(undefined);

    expect(mutantNamespace().mutantCoverage).toBeUndefined();
  });
});
