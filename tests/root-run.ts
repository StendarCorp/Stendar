import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Schema } from 'effect';
import { load } from 'js-yaml';
import type { TestProject } from 'vitest/node';
import type { LongestTest } from './test-timeouts.ts';

const repositoryRoot = path.resolve(import.meta.dirname, '..');
const minute = 60_000;
const longestRootTestMinutes = 20;

const longestRootTest: LongestTest = {
  milliseconds: longestRootTestMinutes * minute,
  reason: `a root test may take ${String(longestRootTestMinutes)} minutes`,
};

const timeLimit = Schema.optionalKey(Schema.Unknown);
const readWorkflow = Schema.decodeUnknownSync(
  Schema.Struct({
    jobs: Schema.Record(
      Schema.String,
      Schema.Struct({
        'timeout-minutes': timeLimit,
        steps: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({
              id: Schema.optionalKey(Schema.String),
              'timeout-minutes': timeLimit,
            }),
          ),
        ),
      }),
    ),
  }),
);

export const longestTestInStep = (
  workflows: readonly string[],
  { job, step }: { readonly job: string | undefined; readonly step: string | undefined },
): LongestTest => {
  const found = workflows.flatMap((source) =>
    Object.entries(readWorkflow(load(source)).jobs)
      .filter(([id]) => id === job)
      .flatMap(([, { steps = [], 'timeout-minutes': jobMinutes }]) =>
        steps
          .filter(({ id }) => id !== undefined && id === step)
          .map(({ 'timeout-minutes': stepMinutes }) => ({ jobMinutes, stepMinutes })),
      ),
  );
  const [limits] = found;
  if (limits === undefined || found.length > 1)
    throw new Error(
      `The root tests run in the GitHub step ${step ?? '(unknown)'} of the job ${job ?? '(unknown)'}, and ${String(found.length)} steps in .github/workflows have that id in a job of that name. Give the step an id that no other step has, and a timeout-minutes below its job's, so a stalled test file can't run until the job's limit.`,
    );
  const { jobMinutes, stepMinutes } = limits;
  if (
    typeof stepMinutes !== 'number' ||
    typeof jobMinutes !== 'number' ||
    !(stepMinutes > 0 && stepMinutes < jobMinutes)
  )
    throw new Error(
      `The root tests run in the GitHub step ${String(step)}, whose timeout-minutes is ${String(stepMinutes)} in a job with ${String(jobMinutes)}. Give the step a number of minutes below its job's, so a stalled test file can't run until the job's limit.`,
    );
  return stepMinutes > longestRootTestMinutes
    ? longestRootTest
    : {
        milliseconds: stepMinutes * minute - 1,
        reason: `its GitHub step ${String(step)} ends after ${String(stepMinutes)} minutes`,
      };
};

export const committedWorkflows = (): readonly string[] =>
  globSync('.github/workflows/*.{yml,yaml}', { cwd: repositoryRoot }).map((file) =>
    readFileSync(path.join(repositoryRoot, file), 'utf8'),
  );

export default function setup(project: Pick<TestProject, 'provide' | 'config'>): void {
  const longest =
    process.env.GITHUB_ACTIONS === 'true'
      ? longestTestInStep(committedWorkflows(), {
          job: process.env.GITHUB_JOB,
          step: process.env.GITHUB_ACTION,
        })
      : longestRootTest;
  for (const setting of ['testTimeout', 'hookTimeout'] as const) {
    const milliseconds = project.config[setting];
    if (!(milliseconds > 0 && milliseconds <= longest.milliseconds))
      throw new Error(
        `The root Vitest config sets ${setting} to ${String(milliseconds)} ms, and ${longest.reason}. Set a limit above 0 that fits.`,
      );
  }
  project.provide('longestTest', longest);
}
