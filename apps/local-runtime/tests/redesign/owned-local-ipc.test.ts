import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Schema } from 'effect';
import { expect, it } from 'vitest';
import { matching } from '../../../../tests/matchers.js';
import { runVitest, temporaryTests } from '../../../../tests/nested-vitest.js';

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
              failureMessages: Schema.Array(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

const noError: readonly string[] = [];

it('fails with the first error, then each failed cleanup, and leaves nothing open', async () => {
  const root = temporaryTests({ 'failures.test.ts': `import ${JSON.stringify(failures)};\n` });
  const report = join(root, 'report.json');
  const { output } = await runVitest([
    '--root',
    root,
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${report}`,
  ]);
  const results = jsonReport(await readFile(report, 'utf8')).testResults.flatMap(
    ({ assertionResults }) => assertionResults,
  );
  const errors = Object.entries(
    Object.groupBy(results, ({ ancestorTitles }) => ancestorTitles.join(' ')),
  ).map(([situation, tests = []]) => [
    situation,
    Object.fromEntries(
      tests.map(({ title, failureMessages }) => [
        title,
        failureMessages.map((message) => message.split('\n')[0]),
      ]),
    ),
  ]);
  const timedOut = [matching.any(String)];
  expect(Object.fromEntries(errors), output).toEqual({
    'a listener whose shutdown fails while its replacement is still starting': {
      fails: ['Error: the shutdown failed'],
      'leaves nothing open': noError,
      'closes the listener again': noError,
    },
    'a restart whose failure the test expects': {
      'stops retrying and reports nothing more': noError,
      'leaves nothing open': noError,
      'closes the listener again': noError,
    },
    'a restart whose shutdown and replacement fail at the same time': {
      fails: ['Error: the shutdown failed', 'Error: the replacement failed'],
      'leaves nothing open': noError,
    },
    'a check that fails before anything awaits a restart': {
      fails: ['AssertionError: the check failed'],
      'leaves nothing open': noError,
    },
    'a replacement that fails while it retries, while the shutdown still runs': {
      fails: ['Error: the replacement failed', 'Error: the shutdown failed'],
      'leaves nothing open': noError,
      'closes the listener again': noError,
    },
    'a restart that still runs when its test times out': {
      fails: [...timedOut, 'Error: the shutdown failed'],
      'leaves nothing open': noError,
      'closes the listener again': noError,
    },
    'a check that fails before two closes that then fail': {
      fails: [
        'AssertionError: the check failed',
        'Error: close 1 failed',
        'Error: close 2 failed',
        'Error: close 3 failed',
      ],
      'leaves nothing open': noError,
    },
    'a check that fails before two openings that then fail alike': {
      fails: [
        'AssertionError: the check failed',
        'Error: the opening failed',
        'Error: the opening failed',
      ],
      'leaves nothing open': noError,
    },
    'a check that fails while a listener is closing': {
      fails: ['AssertionError: the check failed'],
      'leaves nothing open': noError,
    },
    'a check that fails before a cleanup that fails too': {
      fails: ['AssertionError: the check failed', 'Error: the cleanup failed'],
      'leaves nothing open': noError,
    },
    'a test that opens another listener while it is cleaned up after its timeout': {
      fails: timedOut,
      'leaves nothing open': noError,
    },
    'a test that goes on after its timeout, while the next test runs': {
      fails: timedOut,
      'changes nothing in the next test': noError,
      'leaves nothing open': noError,
    },
    'a refusal check whose listener starts': {
      fails: [matching.stringMatching(/^Error: promise resolved .* instead of rejecting$/u)],
      'leaves nothing open': noError,
    },
    'a check that fails while a listener is starting and a request is unanswered': {
      fails: ['AssertionError: the check failed'],
      'leaves nothing open': noError,
    },
    'a wait with a limit': {
      'stops its timer when the work ends first': noError,
      'stops taking turns when the work ends first': noError,
      fails: timedOut,
      'leaves no timer when its test times out': noError,
    },
  });
  expect(output).toContain('Error: Test timed out in 1000ms.');
  expect(output).not.toContain('Unhandled');
}, 30_000);
