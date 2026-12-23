import { inject, type RunnerTestCase, type RunnerTestSuite, test } from 'vitest';

export interface LongestTest {
  readonly milliseconds: number;
  readonly reason: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    readonly shortestTestMilliseconds?: number;
    readonly longestTest?: LongestTest;
  }
}

const testsIn = (suite: Readonly<RunnerTestSuite>): readonly RunnerTestCase[] =>
  suite.tasks.flatMap((task) => (task.type === 'suite' ? testsIn(task) : [task]));

const allowed = (test: RunnerTestCase): number =>
  test.timeout > 0 ? test.timeout : Number.POSITIVE_INFINITY;

const allowedWithRepeats = (test: RunnerTestCase): number => {
  const { count = 0, delay = 0 } =
    typeof test.retry === 'object' ? test.retry : { count: test.retry ?? 0 };
  return (allowed(test) + delay) * (count + 1) * ((test.repeats ?? 0) + 1);
};

interface TestTimeouts {
  readonly shortest: number | undefined;
  readonly longest: LongestTest | undefined;
}

const problemsOf = (test: RunnerTestCase, { shortest, longest }: TestTimeouts): string[] => {
  const problems: string[] = [];
  if (shortest !== undefined && !(test.timeout >= shortest))
    problems.push(
      `"${test.name}" sets its timeout to ${String(test.timeout)} ms${test.timeout > 0 ? '' : ', which is no limit'}, instead of at least the ${String(shortest)} ms that a browser test needs for a cold start on a loaded runner.`,
    );
  const mayTake = allowedWithRepeats(test);
  if (longest !== undefined && mayTake > longest.milliseconds)
    problems.push(
      `"${test.name}" ${mayTake === Number.POSITIVE_INFINITY ? 'has no time limit' : `may take ${String(mayTake)} ms, retries and repeats included`}, but ${longest.reason}. Give it a timeout that fits.`,
    );
  return problems;
};

const checked = test.extend(
  'timeouts',
  { scope: 'file' },
  (): TestTimeouts => ({
    shortest: inject('shortestTestMilliseconds'),
    longest: inject('longestTest'),
  }),
);

checked.beforeAll(({ timeouts }, suite) => {
  const problems = testsIn(suite).flatMap((found) => problemsOf(found, timeouts));
  if (problems.length > 0) throw new Error(problems.join('\n'));
});
