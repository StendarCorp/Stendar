import { Schema } from 'effect';

import type { MistakeCase } from './cases.ts';
import { phases, type MistakePlan, type Phase, type PlannedMistake } from './plan.ts';

const testReportSchema = Schema.Struct({
  reason: Schema.Literals(['passed', 'failed', 'interrupted']),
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
type TestEntry = TestReport['tests'][number];

export const runRecordSchema = Schema.Union([
  Schema.Struct({ problem: Schema.String }),
  Schema.Struct({
    commit: Schema.String,
    implementation: Schema.String,
    milliseconds: Schema.Number,
    exitCode: Schema.NullOr(Schema.Number),
    report: testReportSchema,
  }),
]);

export type RunRecord = typeof runRecordSchema.Type;
export type RunRecords = Partial<Record<Phase, RunRecord>>;

export interface Judgment {
  readonly outcome: 'caught' | 'survived' | 'inconclusive';
  readonly detail: string;
}

function outcomeOf(
  tests: readonly TestEntry[],
  test: string,
): 'passed' | 'passed-after-failing' | 'skipped' | 'not-run' | 'assertion-failed' | 'error' {
  const entries = tests.filter((each) => each.test === test);
  const entry = entries.length === 1 ? entries[0] : undefined;
  if (!entry || entry.state === 'pending') return 'not-run';
  if (entry.state === 'passed' && entry.failures.length > 0) return 'passed-after-failing';
  if (entry.state !== 'failed') return entry.state;
  return entry.failures.every(({ name }) => name === 'AssertionError')
    ? 'assertion-failed'
    : 'error';
}

const showsDifference = (
  failures: TestEntry['failures'],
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

type Proof = { readonly shows: 'passed' | 'registered-difference' } | { readonly problem: string };

export function proofOf(
  phase: Phase,
  record: RunRecord | undefined,
  { assertion, difference, unaffected }: MistakeCase,
  { runs }: MistakePlan,
): Proof {
  if (record === undefined) return { problem: `the ${phase} run left no readable record` };
  if ('problem' in record) return record;
  const { commit, implementation } = runs[phase];
  if (record.commit !== commit || record.implementation !== implementation)
    return { problem: `the ${phase} run did not test its planned commit` };
  const { exitCode, report } = record;
  const [error] = report.errors;
  if (error !== undefined) return { problem: `the ${phase} run failed outside a test: ${error}` };
  const own = report.tests.filter(({ file }) => file === assertion.file);
  const stray = report.tests.find(
    (entry) =>
      entry.state !== 'skipped' &&
      !(own.includes(entry) && [assertion.test, ...unaffected].includes(entry.test)),
  );
  if (stray) return { problem: `${stray.file} > ${stray.test} also ran in the ${phase} run` };
  for (const test of unaffected) {
    const outcome = outcomeOf(own, test);
    if (outcome !== 'passed') return { problem: `${test} is ${outcome} in the ${phase} run` };
  }
  const outcome = outcomeOf(own, assertion.test);
  if (outcome !== 'passed' && (phase !== 'edited' || outcome !== 'assertion-failed'))
    return { problem: `${assertion.test} is ${outcome} in the ${phase} run` };
  const [reason, code] = outcome === 'passed' ? ['passed', 0] : ['failed', 1];
  if (report.reason !== reason || exitCode !== code)
    return {
      problem: `the ${phase} run did not finish: Vitest reported ${report.reason} and exited ${exitCode}`,
    };
  if (outcome === 'passed') return { shows: 'passed' };
  const failures = own.find(({ test }) => test === assertion.test)?.failures ?? [];
  return showsDifference(failures, difference)
    ? { shows: 'registered-difference' }
    : { problem: `${assertion.test} fails on a different assertion than the registered one` };
}

export function judge({ mistake, plan }: PlannedMistake, records: RunRecords): Judgment {
  if ('problem' in plan) return { outcome: 'inconclusive', detail: plan.problem };
  let caught = false;
  for (const phase of phases) {
    const proof = proofOf(phase, records[phase], mistake, plan);
    if ('problem' in proof) return { outcome: 'inconclusive', detail: proof.problem };
    caught ||= proof.shows === 'registered-difference';
  }
  return caught
    ? { outcome: 'caught', detail: 'the named test fails with exactly the registered difference' }
    : { outcome: 'survived', detail: 'the named test passes with the mistake in place' };
}
