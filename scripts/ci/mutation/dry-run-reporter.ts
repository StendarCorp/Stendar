import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Schema } from 'effect';
import { reportDirectory } from './stryker.config.ts';

const testStatus = { success: 0, failed: 1, skipped: 2 } as const;

const dryRunCompleted = Schema.Struct({
  result: Schema.Struct({
    tests: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        fileName: Schema.String,
        status: Schema.Literals(Object.values(testStatus)),
      }),
    ),
  }),
});

export const dryRunReport = `${reportDirectory}/dry-run.json`;

const passedTestsByFile = (completed: unknown) => {
  const { tests } = Schema.decodeUnknownSync(dryRunCompleted)(completed).result;
  const passed = tests.filter(({ status }) => status === testStatus.success);
  return Object.fromEntries(
    Object.entries(Object.groupBy(passed, ({ fileName }) => fileName)).map(
      ([file, inFile = []]) => [file, { tests: inFile.map(({ id }) => ({ id })) }],
    ),
  );
};

export const strykerPlugins = [
  {
    kind: 'Reporter',
    name: 'dry-run-files',
    value: {
      onDryRunCompleted: (completed: unknown): void => {
        const testFiles = passedTestsByFile(completed);
        mkdirSync(dirname(dryRunReport), { recursive: true });
        writeFileSync(dryRunReport, JSON.stringify({ testFiles }));
      },
    },
  },
];
