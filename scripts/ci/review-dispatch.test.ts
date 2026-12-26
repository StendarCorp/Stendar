import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { movedClock } from './moved-clock-fixture.ts';

const base = 'b'.repeat(40);
const title = `Review handoff PR 7 ${'a'.repeat(40)} decision 20`;
const repository = { full_name: 'StendarCorp/Stendar' };
const pending = {
  id: 21,
  head_branch: 'main',
  head_sha: base,
  run_attempt: 1,
  repository,
  head_repository: repository,
  actor: { login: 'operator' },
  event: 'workflow_dispatch',
  path: '.github/workflows/review-handoff.yml',
  display_title: title,
  status: 'in_progress',
  conclusion: null,
};
const succeeded = { status: 'completed', conclusion: 'success' };
const passed = { ...pending, ...succeeded };
const observed = {
  total_count: 1,
  jobs: [
    {
      id: 5,
      run_id: 21,
      name: 'check / observe',
      ...succeeded,
      steps: [{ name: 'Observe the review decision', ...succeeded }],
    },
  ],
};
const incomplete = { ...observed, total_count: 2 };
const cutOff = '{"total_count": 1, "jo';
const signedOut = Symbol('signed out');
const seconds = 1_000;
const minutes = 60 * seconds;

type Answers = readonly (readonly [at: number, answer: unknown])[];

function waiting(runs: Answers, jobs: Answers = [[0, observed]]) {
  const root = mkdtempSync(join(tmpdir(), 'review-dispatch-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const clock = join(root, 'clock');
  for (const [name, answers] of [
    ['run', runs],
    ['jobs', jobs],
  ] as const)
    for (const [at, answer] of answers)
      writeFileSync(
        join(root, `${name}-${at}`),
        answer === signedOut ? 'signed out' : answer === cutOff ? cutOff : JSON.stringify(answer),
      );
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$4" in
  */runs/21/attempts/1/jobs*) name=jobs ;;
  */runs/21) name=run ;;
  *) exit 1 ;;
esac
now=$(cat clock)
latest=
for file in "$name"-*; do
  at=\${file#*-}
  if [ "$at" -le "$now" ] && [ "$at" -ge "\${latest:-0}" ]; then latest=$at; fi
done
if [ "$(cat "$name-$latest")" = 'signed out' ]; then
  echo 'gh: Bad credentials (HTTP 401)' >&2
  exit 1
fi
cat "$name-$latest"
`,
    { mode: 0o755 },
  );
  const dispatch = pathToFileURL(resolve('scripts/ci/review-dispatch.ts')).href;
  const script = `
    const { awaitSuccessfulRun } = await import(${JSON.stringify(dispatch)});
    await awaitSuccessfulRun('review-handoff.yml', 21, ${JSON.stringify(base)}, ${JSON.stringify(title)}).then(
      () => process.stdout.write('accepted'),
      (error) => process.stdout.write(error.message),
    );`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...isolatedChildEnvironment(),
      PATH: `${root}:${process.env.PATH}`,
      GH_TOKEN: 'fixture',
      ...movedClock(clock),
    },
    timeout: 20_000,
    killSignal: 'SIGKILL',
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  return { outcome: result.stdout, after: Number(readFileSync(clock, 'utf8')) };
}

describe('the wait for a dispatched run', () => {
  it('accepts a run that passes during the last pause of the 20 minutes', () => {
    expect(
      waiting([
        [0, pending],
        [20 * minutes - 2 * seconds, passed],
      ]),
    ).toEqual({ outcome: 'accepted', after: 20 * minutes });
  });

  it('refuses a run that never ends only once the 20 minutes are over', () => {
    const { outcome, after } = waiting([[0, pending]]);
    expect(outcome).toContain('Timed out waiting for run 21. Reconcile before retrying');
    expect(after).toBe(20 * minutes);
  });

  it.each([
    ['failed', { status: 'completed', conclusion: 'failure' }, 'Run 21 did not pass'],
    ['was rerun', { run_attempt: 2 }, 'Run 21 does not match'],
    ['is another run', { id: 22 }, 'Run 21 does not match'],
    ['checked another main', { head_sha: 'c'.repeat(40) }, 'Run 21 does not match'],
    ['has another title', { display_title: 'Review handoff PR 8' }, 'Run 21 does not match'],
  ])('refuses at once a run that %s', (_case, change, refusal) => {
    const { outcome, after } = waiting([
      [0, pending],
      [60 * seconds, { ...passed, ...change }],
    ]);
    expect(outcome).toContain(refusal);
    expect(after).toBe(60 * seconds);
  });

  it('reads an incomplete job list again until it is complete', () => {
    expect(
      waiting(
        [[0, passed]],
        [
          [0, incomplete],
          [12 * seconds, observed],
        ],
      ),
    ).toEqual({ outcome: 'accepted', after: 15 * seconds });
  });

  it('names an incomplete job list once the 20 minutes are over', () => {
    const { outcome, after } = waiting([[0, passed]], [[0, incomplete]]);
    expect(outcome).toContain('Timed out waiting for run 21');
    expect(outcome).toContain('The job list of run 21 could not be confirmed');
    expect(after).toBe(20 * minutes);
  });

  it.each([
    ['the run', [cutOff, passed], [observed, observed], 'Run 21'],
    ['its job list', [passed, passed], [cutOff, observed], 'The job list of run 21'],
  ] as const)(
    'reads %s again when GitHub sends it as broken JSON, and names that once the 20 minutes are over',
    (_read, [run, laterRun], [jobs, laterJobs], name) => {
      expect(
        waiting(
          [
            [0, run],
            [12 * seconds, laterRun],
          ],
          [
            [0, jobs],
            [12 * seconds, laterJobs],
          ],
        ),
      ).toEqual({ outcome: 'accepted', after: 15 * seconds });
      const { outcome, after } = waiting([[0, run]], [[0, jobs]]);
      expect(outcome).toBe(
        `Timed out waiting for run 21. Reconcile before retrying. ${name} could not be confirmed: GitHub returned it as text that is not valid JSON`,
      );
      expect(after).toBe(20 * minutes);
    },
  );

  it.each([
    ['the run', signedOut, observed],
    ['its job list', passed, signedOut],
  ])('refuses at once when GitHub rejects the sign-in for %s', (_read, run, jobs) => {
    const { outcome, after } = waiting([[0, run]], [[0, jobs]]);
    expect(outcome).toContain('Bad credentials');
    expect(after).toBe(0);
  });

  it('refuses at once a complete job list without the successful observer step', () => {
    const [job] = observed.jobs;
    const { outcome, after } = waiting(
      [[0, passed]],
      [[0, { ...observed, jobs: [{ ...job, steps: [] }] }]],
    );
    expect(outcome).toContain('Run 21 lacks a successful observer job and step on attempt 1');
    expect(after).toBe(0);
  });
});
