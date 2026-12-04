import { beforeEach, inject } from 'vitest';
import { childNodeOptionsVariable } from '../../../interfaces/cli/tests/child-instrumentation.ts';
import { mutantNamespace, watchChildren, type WatchedChildren } from './child-coverage.ts';

interface RunningGroup {
  readonly children: WatchedChildren;
  running: number;
}

const namespace = mutantNamespace();
const namedTests = new Set<string>();
let currentTestId = namespace.currentTestId;
let group: RunningGroup | undefined;

Object.defineProperty(namespace, 'currentTestId', {
  configurable: true,
  enumerable: true,
  get: () => currentTestId,
  set: (testId: string | undefined) => {
    currentTestId = testId;
    if (testId !== undefined) namedTests.add(testId);
  },
});

beforeEach(({ onTestFinished }) => {
  if (inject('mode') === 'dry-run' && namedTests.size === 0) {
    throw new Error(
      'the mutation run setup must load after the Stryker setup, which names each test before it starts',
    );
  }
  const joined = (group ??= { children: watchChildren(namespace.activeMutant), running: 0 });
  joined.running += 1;
  process.env[childNodeOptionsVariable] = joined.children.nodeOption;
  onTestFinished(() => {
    joined.running -= 1;
    if (joined.running > 0) return;
    group = undefined;
    delete process.env[childNodeOptionsVariable];
    const testIds = [...namedTests];
    namedTests.clear();
    joined.children.credit(testIds);
  });
});
