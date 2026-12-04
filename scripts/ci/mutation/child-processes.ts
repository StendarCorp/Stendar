import { beforeAll, beforeEach, inject, vi } from 'vitest';
import { childNodeOptionsVariable } from '../../../interfaces/cli/tests/child-instrumentation.ts';
import { mutantNamespace, watchChildren, type WatchedChildren } from './child-coverage.ts';

let children: WatchedChildren | undefined;

beforeAll(() => {
  vi.setConfig({ maxConcurrency: 1 });
});

beforeEach(({ onTestFinished }) => {
  if (children !== undefined) {
    throw new Error(
      'a mutation run must start one test at a time, because the child process options are shared by the whole worker',
    );
  }
  const testId = mutantNamespace().currentTestId;
  if (inject('mode') === 'dry-run' && testId === undefined) {
    throw new Error(
      'the mutation run setup must load after the Stryker setup, which names each test before it starts',
    );
  }
  const watched = watchChildren(mutantNamespace().activeMutant);
  children = watched;
  process.env[childNodeOptionsVariable] = watched.nodeOption;
  onTestFinished(() => {
    delete process.env[childNodeOptionsVariable];
    children = undefined;
    watched.credit(testId);
  });
});
