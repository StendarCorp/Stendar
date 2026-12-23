import { inject, type RunnerTestCase, type RunnerTestSuite, test } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    readonly shortestTestMilliseconds: number;
  }
}

const testsIn = (suite: Readonly<RunnerTestSuite>): readonly RunnerTestCase[] =>
  suite.tasks.flatMap((task) => (task.type === 'suite' ? testsIn(task) : [task]));

const checked = test.extend('shortest', { scope: 'file' }, () =>
  inject('shortestTestMilliseconds'),
);

checked.beforeAll(({ shortest }, suite) => {
  const tooShort = testsIn(suite).filter(({ timeout }) => !(timeout >= shortest));
  if (tooShort.length > 0)
    throw new Error(
      tooShort
        .map(
          ({ name, timeout }) =>
            `"${name}" sets its timeout to ${String(timeout)} ms, instead of at least the ${String(shortest)} ms that a browser test needs for a cold start on a loaded runner.`,
        )
        .join('\n'),
    );
});
