import { Schema } from 'effect';

import type { MistakeCase } from './cases.ts';

const failureSchema = Schema.Struct({
  name: Schema.NullOr(Schema.String),
  message: Schema.String,
  expected: Schema.NullOr(Schema.String),
  actual: Schema.NullOr(Schema.String),
});

export const testReportSchema = Schema.Struct({
  reason: Schema.Literals(['passed', 'failed', 'interrupted']),
  tests: Schema.Array(
    Schema.Struct({
      file: Schema.String,
      test: Schema.String,
      state: Schema.Literals(['passed', 'failed', 'skipped', 'pending']),
      failures: Schema.Array(failureSchema),
    }),
  ),
  errors: Schema.Array(Schema.String),
});

export type TestReport = typeof testReportSchema.Type;

export type Observation =
  | { readonly kind: 'reported'; readonly exitCode: number | null; readonly report: TestReport }
  | { readonly kind: 'timed-out'; readonly seconds: number }
  | { readonly kind: 'no-report'; readonly exitCode: number | null };

export type Phase = 'clean' | 'edited' | 'restored';

type Named = Pick<MistakeCase, 'assertion' | 'difference' | 'unaffected'>;

const runOf = <const Outcome extends string>(outcomes: readonly [Outcome, ...Outcome[]]) =>
  Schema.Struct({
    commit: Schema.String,
    implementation: Schema.String,
    outcome: Schema.Literals(outcomes),
    failures: Schema.Array(failureSchema),
    milliseconds: Schema.Number,
    report: Schema.String,
  });
const passedRun = runOf(['passed']);
const anyRun = Schema.optionalKey(
  runOf(['passed', 'assertion-failed', 'error', 'skipped', 'not-run', 'timed-out']),
);

export const judgmentSchema = Schema.Union([
  Schema.Struct({
    outcome: Schema.Literal('caught'),
    detail: Schema.String,
    runs: Schema.Struct({
      clean: passedRun,
      edited: runOf(['assertion-failed']),
      restored: passedRun,
    }),
  }),
  Schema.Struct({
    outcome: Schema.Literal('survived'),
    detail: Schema.String,
    runs: Schema.Struct({ clean: passedRun, edited: passedRun, restored: passedRun }),
  }),
  Schema.Struct({
    outcome: Schema.Literal('inconclusive'),
    detail: Schema.String,
    runs: Schema.Struct({ clean: anyRun, edited: anyRun, restored: anyRun }),
  }),
]);

export type RunRecord = NonNullable<
  Extract<typeof judgmentSchema.Type, { outcome: 'inconclusive' }>['runs']['clean']
>;

const entriesOf = (report: TestReport, { file }: MistakeCase['assertion'], test: string) =>
  report.tests.filter((entry) => entry.file === file && entry.test === test);

export function testOutcome(
  observation: Observation,
  assertion: MistakeCase['assertion'],
  test = assertion.test,
): Pick<RunRecord, 'outcome' | 'failures'> {
  if (observation.kind === 'timed-out') return { outcome: 'timed-out', failures: [] };
  if (observation.kind === 'no-report') return { outcome: 'not-run', failures: [] };
  const entries = entriesOf(observation.report, assertion, test);
  const entry = entries.length === 1 ? entries[0] : undefined;
  if (!entry || entry.state === 'pending') return { outcome: 'not-run', failures: [] };
  if (entry.state !== 'failed') return { outcome: entry.state, failures: [] };
  return {
    outcome: entry.failures.every(({ name }) => name === 'AssertionError')
      ? 'assertion-failed'
      : 'error',
    failures: entry.failures,
  };
}

const showsDifference = (
  failures: RunRecord['failures'],
  difference: MistakeCase['difference'],
): boolean => {
  const [failure, ...moreFailures] = failures;
  if (!failure || moreFailures.length > 0) return false;
  const { expected, actual } = failure;
  if (expected === null || actual === null) return false;
  const [before, after, ...more] = actual.split(difference.actual);
  return (
    before !== undefined &&
    after !== undefined &&
    more.length === 0 &&
    `${before}${difference.expected}${after}` === expected
  );
};

export function phaseProblem(
  phase: Phase,
  observation: Observation,
  { assertion, difference, unaffected }: Named,
): string | undefined {
  if (observation.kind === 'timed-out')
    return `the ${phase} run passed its ${observation.seconds} second budget`;
  if (observation.kind === 'no-report')
    return `the ${phase} run exited ${observation.exitCode} without a test report`;
  const { exitCode, report } = observation;
  const [error] = report.errors;
  if (error !== undefined) return `the ${phase} run failed outside a test: ${error}`;
  const failed = report.tests.filter(({ state }) => state === 'failed');
  const finished = failed.length > 0 ? ['failed', 1] : ['passed', 0];
  if (report.reason !== finished[0] || exitCode !== finished[1])
    return `the ${phase} run did not finish: Vitest reported ${report.reason} and exited ${exitCode}`;
  for (const test of unaffected) {
    const { outcome } = testOutcome(observation, assertion, test);
    if (outcome !== 'passed') return `${test} is ${outcome} in the ${phase} run`;
  }
  const { outcome, failures } = testOutcome(observation, assertion);
  if (outcome === 'passed') return undefined;
  if (phase !== 'edited' || outcome !== 'assertion-failed')
    return `${assertion.test} is ${outcome} in the ${phase} run`;
  return showsDifference(failures, difference)
    ? undefined
    : `${assertion.test} fails on a different assertion than the registered one`;
}
