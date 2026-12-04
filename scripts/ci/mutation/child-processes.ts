import { afterEach, beforeEach } from 'vitest';
import { childNodeOptionsVariable } from '../../../interfaces/cli/tests/child-instrumentation.ts';
import { mutantNamespace, watchChildren, type WatchedChildren } from './child-coverage.ts';

let children: WatchedChildren | undefined;

beforeEach(() => {
  if (children !== undefined) {
    throw new Error(
      'a mutation run must start one test at a time, because the child process options are shared by the whole worker',
    );
  }
  children = watchChildren(mutantNamespace().activeMutant);
  process.env[childNodeOptionsVariable] = children.nodeOption;
});

afterEach(() => {
  delete process.env[childNodeOptionsVariable];
  const finished = children;
  children = undefined;
  finished?.credit(mutantNamespace().currentTestId);
});
