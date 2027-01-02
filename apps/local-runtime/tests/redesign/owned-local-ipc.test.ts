import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Schema } from 'effect';
import { expect, it } from 'vitest';
import { matching } from '../../../../tests/matchers.js';
import { runVitest, temporaryTests } from '../../../../tests/nested-vitest.js';
import * as ownedResources from '../../../../tests/owned-resources.js';
import * as ownedLocalIpc from '../fixtures/redesign/owned-local-ipc.js';

const failures = resolve(import.meta.dirname, 'failing-owned-local-ipc-child.ts');

const jsonReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      testResults: Schema.Array(
        Schema.Struct({
          assertionResults: Schema.Array(
            Schema.Struct({
              ancestorTitles: Schema.Array(Schema.String),
              title: Schema.String,
              status: Schema.String,
              failureMessages: Schema.Array(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

const passed = ['passed'];
const failedWith = (first: unknown, ...others: readonly string[]): readonly unknown[] => [
  'failed',
  first,
  ...others.toSorted(),
];
const reported = (status: string, messages: readonly string[]): readonly unknown[] => {
  const [first, ...others] = new Set(messages.map((message) => message.split('\n', 1).join()));
  return first === undefined ? [status] : [status, first, ...others.toSorted()];
};

const timedOut = 'Error: STACK_TRACE_ERROR';

const runsOnce = 'Error: Do this in a test that runs once and has to pass.';

const timeLimits = {
  'a restart that still runs when its test times out': 300,
  'a test that opens another listener while it is cleaned up after its timeout': 1000,
  'a test that goes on after its timeout, while the next test runs': 2000,
  'a wait with a limit': 100,
};

const starters = [
  ...Object.keys(ownedResources),
  ...Object.keys(ownedLocalIpc),
  ...['transport', 'connect', 'fetch', 'close'].map((method) => `listener.${method}`),
  ...['advance', 'set', 'restore'].map((method) => `clock.${method}`),
  'running.close',
  'transport.request',
];

it('fails with the first error, then each failed cleanup, and leaves nothing open', async () => {
  const root = temporaryTests({ 'failures.test.ts': `import ${JSON.stringify(failures)};\n` });
  const report = join(root, 'report.json');
  const { output } = await runVitest(
    ['--root', root, '--reporter=default', '--reporter=json', `--outputFile.json=${report}`],
    { env: { TMPDIR: root } },
  );
  const results = jsonReport(await readFile(report, 'utf8')).testResults.flatMap(
    ({ assertionResults }) => assertionResults,
  );
  const errors = Object.entries(
    Object.groupBy(results, ({ ancestorTitles }) => ancestorTitles.join(' ')),
  ).map(([situation, tests = []]) => [
    situation,
    Object.fromEntries(
      tests.map(({ title, status, failureMessages }) => [title, reported(status, failureMessages)]),
    ),
  ]);
  expect(Object.fromEntries(errors), output).toEqual({
    'a listener whose shutdown fails while its replacement is still starting': {
      fails: failedWith('AbortError: the shutdown failed'),
      'leaves nothing open': passed,
      'closes the listener again': passed,
    },
    'a restart whose failure the test expects': {
      'stops retrying and reports nothing more': passed,
      'leaves nothing open': passed,
      'closes the listener again': passed,
    },
    'a restart whose shutdown and replacement fail at the same time': {
      fails: failedWith('AbortError: the shutdown failed', 'Error: the replacement failed'),
      'leaves nothing open': passed,
    },
    'a check that fails before anything awaits a restart': {
      fails: failedWith('AssertionError: the check failed'),
      'leaves nothing open': passed,
    },
    'a replacement that fails while it retries, while the shutdown still runs': {
      fails: failedWith('Error: the replacement failed', 'AbortError: the shutdown failed'),
      'leaves nothing open': passed,
      'closes the listener again': passed,
    },
    'a replacement whose failure the test expects, before the shutdown fails too': {
      fails: failedWith('AbortError: the shutdown failed'),
      'leaves nothing open': passed,
    },
    'a restart that still runs when its test times out': {
      fails: failedWith(timedOut, 'AbortError: the shutdown failed'),
      'leaves nothing open': passed,
      'closes the listener again': passed,
    },
    'a check that fails before two closes that then fail': {
      fails: failedWith(
        'AssertionError: the check failed',
        'Error: close 2 failed',
        'Error: close 1 failed',
        'Error: close 3 failed',
      ),
      'leaves nothing open': passed,
    },
    'a check that fails in the same moment as a close': {
      fails: failedWith('AssertionError: the check failed', 'Error: the close failed'),
    },
    'a check that fails before two openings that then fail': {
      fails: failedWith(
        'AssertionError: the check failed',
        'Error: the first opening failed',
        'Error: the second opening failed',
      ),
      'leaves nothing open': passed,
    },
    'work that fails with a loop of causes after its test': {
      'is reported when the loop has 1 errors': passed,
      'is reported when the loop has 2 errors': passed,
      'is reported when the loop has 3 errors': passed,
    },
    'a check that fails while a listener is closing': {
      fails: failedWith('AssertionError: the check failed'),
      'leaves nothing open': passed,
    },
    'a check that fails before a cleanup that fails too': {
      fails: failedWith('AssertionError: the check failed', 'Error: the cleanup failed'),
      'leaves nothing open': passed,
    },
    'a test that opens another listener while it is cleaned up after its timeout': {
      fails: failedWith(timedOut),
      'leaves nothing open': passed,
    },
    'a test that goes on after its timeout, while the next test runs': {
      fails: failedWith(timedOut),
      'starts nothing in the next test': passed,
      'leaves nothing open': passed,
    },
    'a refusal check whose listener starts': {
      fails: failedWith(
        matching.stringMatching(/^Error: promise resolved .* instead of rejecting$/u),
      ),
      'leaves nothing open': passed,
    },
    ...Object.fromEntries(
      starters.map((name) => [
        `${name} under way when its test fails`,
        {
          fails: failedWith('AssertionError: the check failed'),
          'starts nothing in the next test': passed,
          'leaves nothing open': passed,
        },
      ]),
    ),
    'a check that fails while a busy listener closes on a stopped clock': {
      fails: failedWith('AssertionError: the check failed'),
      'leaves nothing open': passed,
    },
    'a listener whose close fails only during the cleanup': {
      fails: failedWith('Error: the close failed'),
    },
    'a listener whose close fails with a group of errors': {
      'fails when the group has 0 errors': failedWith('AggregateError: the close failed'),
      'fails when the group has 1 errors': failedWith('AggregateError: the close failed'),
    },
    'a listener that has closed although its close fails': {
      fails: failedWith('Error: the close failed'),
      'leaves nothing open': passed,
    },
    'a close that fails before another one that never ends': {
      'fails when the second close is the one of the cleanup': failedWith(
        timedOut,
        'Error: the close failed',
      ),
      'fails when both closes were under way': failedWith(
        'AssertionError: the check failed',
        timedOut,
        'Error: the close failed',
      ),
    },
    'a test that passes': {
      fails: failedWith('Error: the work failed late'),
      'can start nothing afterwards': passed,
    },
    'a limit that passes before its work fails': {
      fails: failedWith('Error: the work failed after its limit'),
    },
    'a check that fails before a limited wait whose work then fails': {
      fails: failedWith('AssertionError: the check failed', 'Error: the work failed late'),
    },
    'a test with retries': { fails: failedWith(runsOnce) },
    'a test with repeats': { fails: failedWith(runsOnce) },
    'a test that is meant to fail': { fails: failedWith(runsOnce) },
    'sockets and servers of a test that has ended': {
      'are opened': passed,
      'do not start again': passed,
      'leaves nothing open': passed,
    },
    'a wait with a limit': {
      'stops its timer when the work ends first': passed,
      'stops taking turns when the work ends first': passed,
      fails: failedWith(timedOut),
      'leaves no timer when its test times out': passed,
    },
  });
  for (const [situation, milliseconds] of Object.entries(timeLimits))
    expect(output).toContain(
      `${situation} > fails\nError: Test timed out in ${String(milliseconds)}ms.`,
    );
  expect(output).toContain('Hook timed out in 500ms.');
  expect(output).not.toContain('Unhandled');
}, 30_000);
