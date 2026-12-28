import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { reportDirectory } from './stryker.config.ts';

interface DryRunCompleted {
  readonly result: {
    readonly tests: readonly { readonly id: string; readonly fileName?: string }[];
  };
}

export const dryRunReport = `${reportDirectory}/dry-run.json`;

const testFilesOf = ({ result }: DryRunCompleted) =>
  Object.fromEntries(
    Object.entries(Object.groupBy(result.tests, ({ fileName }) => fileName ?? '')).map(
      ([file, tests = []]) => [file, { tests: tests.map(({ id }) => ({ id })) }],
    ),
  );

export const strykerPlugins = [
  {
    kind: 'Reporter',
    name: 'dry-run-files',
    value: {
      onDryRunCompleted: (completed: DryRunCompleted): void => {
        mkdirSync(dirname(dryRunReport), { recursive: true });
        writeFileSync(dryRunReport, JSON.stringify({ testFiles: testFilesOf(completed) }));
      },
    },
  },
];
