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
              fullName: Schema.String,
              failureMessages: Schema.Array(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

const nothingLeftOpen: readonly string[] = [];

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
  const errors = jsonReport(await readFile(report, 'utf8')).testResults.flatMap((file) =>
    file.assertionResults.map(({ fullName, failureMessages }) => [
      fullName,
      failureMessages.map((message) => message.split('\n')[0]),
    ]),
  );
  expect(errors, output).toEqual([
    [
      'a listener whose shutdown fails while its replacement is still starting fails',
      ['Error: the shutdown failed'],
    ],
    [
      'a listener whose shutdown fails while its replacement is still starting leaves nothing open',
      nothingLeftOpen,
    ],
    [
      'a replacement that is refused before the shutdown fails fails',
      [
        matching.stringMatching(
          /^Error: promise rejected "Error: client protocol listener limits .* instead of resolving$/u,
        ),
        'Error: the shutdown failed',
      ],
    ],
    [
      'a replacement that is refused before the shutdown fails leaves nothing open',
      nothingLeftOpen,
    ],
    ['a check that fails while a listener is closing fails', ['AssertionError: the check failed']],
    ['a check that fails while a listener is closing leaves nothing open', nothingLeftOpen],
    [
      'a check that fails before a cleanup that fails too fails',
      ['AssertionError: the check failed', 'Error: the cleanup failed'],
    ],
    ['a check that fails before a cleanup that fails too leaves nothing open', nothingLeftOpen],
    ['a test that opens another listener after its timeout fails', [matching.any(String)]],
    ['a test that opens another listener after its timeout leaves nothing open', nothingLeftOpen],
    [
      'a refusal check whose listener starts fails',
      [matching.stringMatching(/^Error: promise resolved .* instead of rejecting$/u)],
    ],
    ['a refusal check whose listener starts leaves nothing open', nothingLeftOpen],
    [
      'a check that fails while a listener is starting and a request is unanswered fails',
      ['AssertionError: the check failed'],
    ],
    [
      'a check that fails while a listener is starting and a request is unanswered leaves nothing open',
      nothingLeftOpen,
    ],
  ]);
  expect(output).toContain('Error: Test timed out in 1000ms.');
  expect(output).not.toContain('Unhandled');
}, 30_000);
