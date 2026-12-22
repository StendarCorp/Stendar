import { Schema } from 'effect';

import type { MistakeCase } from './cases.ts';

export const testReportSchema = Schema.Struct({
  tests: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      test: Schema.String,
      state: Schema.Literals(['passed', 'failed', 'skipped', 'pending']),
      failures: Schema.Array(
        Schema.Struct({
          name: Schema.NullOr(Schema.String),
          message: Schema.String,
          expected: Schema.NullOr(Schema.String),
          actual: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
  errors: Schema.Array(Schema.String),
});

export type TestReport = typeof testReportSchema.Type;
type ObservedTest = TestReport['tests'][number];

export type Observation =
  | { readonly kind: 'reported'; readonly exitCode: number | null; readonly report: TestReport }
  | { readonly kind: 'timed-out'; readonly seconds: number }
  | { readonly kind: 'no-report'; readonly exitCode: number | null };

export type Phase = 'clean' | 'edited' | 'restored';

export interface Judgment {
  readonly outcome: 'caught' | 'survived' | 'inconclusive';
  readonly detail: string;
}

export const inconclusive = (detail: string): Judgment => ({ outcome: 'inconclusive', detail });

const label = ({ file, test }: Pick<ObservedTest, 'file' | 'test'>): string => `${file} > ${test}`;

const named = ({ file, test }: MistakeCase['assertion']) => {
  const wanted = label({ file, test });
  return (entry: ObservedTest): boolean => label(entry) === wanted;
};

export function testOutcome(
  observation: Observation,
  assertion: MistakeCase['assertion'],
): {
  readonly outcome: 'passed' | 'assertion-failed' | 'error' | 'skipped' | 'not-run' | 'timed-out';
  readonly failures: ObservedTest['failures'];
} {
  if (observation.kind === 'timed-out') return { outcome: 'timed-out', failures: [] };
  if (observation.kind === 'no-report') return { outcome: 'not-run', failures: [] };
  const matches = observation.report.tests.filter(named(assertion));
  const entry = matches.length === 1 ? matches[0] : undefined;
  if (!entry) return { outcome: 'not-run', failures: [] };
  if (entry.state === 'passed') return { outcome: 'passed', failures: [] };
  if (entry.state !== 'failed') return { outcome: 'skipped', failures: [] };
  return {
    outcome: entry.failures.every(({ name }) => name === 'AssertionError')
      ? 'assertion-failed'
      : 'error',
    failures: entry.failures,
  };
}

const interrupted = (phase: Phase, observation: Observation): string | undefined => {
  if (observation.kind === 'timed-out')
    return `the ${phase} run passed its ${observation.seconds} second budget`;
  if (observation.kind === 'no-report')
    return `the ${phase} run exited ${observation.exitCode} without a test report`;
  const [error] = observation.report.errors;
  return error === undefined ? undefined : `the ${phase} run failed outside a test: ${error}`;
};

export function controlProblem(
  phase: Exclude<Phase, 'edited'>,
  observation: Observation,
  { assertion, unaffected }: Pick<MistakeCase, 'assertion' | 'unaffected'>,
): string | undefined {
  const interruption = interrupted(phase, observation);
  if (interruption !== undefined || observation.kind !== 'reported') return interruption;
  for (const test of [assertion.test, ...unaffected]) {
    const { outcome } = testOutcome(observation, { file: assertion.file, test });
    if (outcome !== 'passed') return `${test} is ${outcome} in the ${phase} run`;
  }
  const failed = observation.report.tests.find(({ state }) => state === 'failed');
  if (failed) return `an unrelated test fails in the ${phase} run: ${label(failed)}`;
  if (observation.exitCode !== 0)
    return `the ${phase} run exited ${observation.exitCode} with every test passing`;
  return undefined;
}

const statesBesides = (observation: Observation, assertion: MistakeCase['assertion']) =>
  new Map(
    observation.kind === 'reported'
      ? observation.report.tests
          .filter((entry) => !named(assertion)(entry))
          .map((entry) => [label(entry), entry.state])
      : [],
  );

const otherTestThatDiffers = (
  left: Observation,
  right: Observation,
  assertion: MistakeCase['assertion'],
): string | undefined => {
  const before = statesBesides(left, assertion);
  const after = statesBesides(right, assertion);
  return [...new Set([...before.keys(), ...after.keys()])].find(
    (key) => before.get(key) !== after.get(key),
  );
};

const showsDifference = (
  { expected, actual }: ObservedTest['failures'][number],
  difference: MistakeCase['difference'],
): boolean => {
  if (expected === null || actual === null) return false;
  const [before, after, ...more] = actual.split(difference.actual);
  return (
    before !== undefined &&
    after !== undefined &&
    more.length === 0 &&
    `${before}${difference.expected}${after}` === expected
  );
};

export function judgeEdited(
  { assertion, difference }: Pick<MistakeCase, 'assertion' | 'difference'>,
  { clean, edited }: { readonly clean: Observation; readonly edited: Observation },
): Judgment {
  const interruption = interrupted('edited', edited);
  if (interruption !== undefined) return inconclusive(interruption);
  const other = otherTestThatDiffers(clean, edited, assertion);
  if (other !== undefined)
    return inconclusive(`the edit also changes the outcome of another test: ${other}`);
  const { outcome, failures } = testOutcome(edited, assertion);
  if (outcome === 'passed')
    return edited.kind === 'reported' && edited.exitCode === 0
      ? { outcome: 'survived', detail: 'the named test passes with the mistake in place' }
      : inconclusive('the edited run failed with every test passing');
  const [failure, ...more] = failures;
  if (outcome !== 'assertion-failed' || !failure || more.length > 0)
    return inconclusive(`the named test is ${outcome} in the edited run`);
  if (!showsDifference(failure, difference))
    return inconclusive('the named test fails on a different assertion than the registered one');
  return {
    outcome: 'caught',
    detail: 'the named test fails with exactly the registered difference',
  };
}

export function judgeRestored(
  mistake: Pick<MistakeCase, 'assertion' | 'unaffected'>,
  { clean, restored }: { readonly clean: Observation; readonly restored: Observation },
  judged: Judgment,
): Judgment {
  const problem = controlProblem('restored', restored, mistake);
  if (problem !== undefined) return inconclusive(problem);
  const other = otherTestThatDiffers(clean, restored, mistake.assertion);
  return other === undefined
    ? judged
    : inconclusive(`the clean and restored runs disagree about ${other}`);
}
