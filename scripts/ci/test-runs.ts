import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { Schema } from 'effect';

import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import { runLogged } from './logged-run.ts';

export type TestOutcome = 'passed' | 'skipped' | 'assertion-failed' | 'error' | 'not-run';

export interface TestEntry {
  readonly file: string;
  readonly test: string | null;
  readonly outcome: TestOutcome;
  readonly message: string | null;
}

const reportSchema = Schema.Struct({
  testResults: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Literals(['passed', 'failed']),
      message: Schema.String,
      assertionResults: Schema.Array(
        Schema.Struct({
          fullName: Schema.String,
          status: Schema.Literals(['passed', 'failed', 'skipped', 'pending', 'todo', 'disabled']),
          failureMessages: Schema.Array(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
});

const firstLine = (message: string): string => (message.split('\n')[0] ?? '').slice(0, 300);

const assertionFailure = /^AssertionError\b/u;

export interface TestRun {
  readonly files: readonly string[];
  readonly status: number | null;
  readonly reported: boolean;
  readonly anyFailed: boolean;
  readonly entries: readonly TestEntry[];
}

export interface ReportInput {
  readonly tree: string;
  readonly files: readonly string[];
  readonly report: string;
  readonly status: number | null;
}

type FileResult = (typeof reportSchema.Type)['testResults'][number];

const failureText = ([failure]: readonly (string | null)[]): string => {
  if (failure === undefined) return 'the test failed, but Vitest recorded no error';
  if (failure === null) return 'the test threw a value that is not an Error';
  return firstLine(failure) || 'the test failed with an error that says nothing';
};

function entryOf(file: string, assertion: FileResult['assertionResults'][number]): TestEntry {
  const { fullName, status, failureMessages } = assertion;
  const failed = status === 'failed' || (status === 'passed' && failureMessages.length > 0);
  if (!failed)
    return {
      file,
      test: fullName,
      outcome: status === 'passed' ? 'passed' : 'skipped',
      message: null,
    };
  const asserted =
    status === 'failed' &&
    failureMessages.length > 0 &&
    failureMessages.every((text) => text !== null && assertionFailure.test(text));
  return {
    file,
    test: fullName,
    outcome: asserted ? 'assertion-failed' : 'error',
    message:
      status === 'failed'
        ? failureText(failureMessages)
        : `the test passed only when it was repeated: ${failureText(failureMessages)}`,
  };
}

function entriesOf(file: string, results: readonly FileResult[]): readonly TestEntry[] {
  const [result, ...others] = results;
  if (result === undefined)
    return [{ file, test: null, outcome: 'not-run', message: 'Vitest did not collect this file' }];
  if (others.length > 0)
    return [
      { file, test: null, outcome: 'error', message: `Vitest reported it ${results.length} times` },
    ];
  const tests = result.assertionResults.map((assertion) => entryOf(file, assertion));
  const unexplained =
    result.status === 'failed' &&
    !result.assertionResults.some((assertion) => assertion.status === 'failed');
  const message =
    firstLine(result.message) ||
    (unexplained ? 'Vitest counts the file as failed, but no test in it' : '');
  return message ? [{ file, test: null, outcome: 'error', message }, ...tests] : tests;
}

export function readTestRun({ tree, files, report, status }: ReportInput): TestRun {
  if (!existsSync(report))
    return {
      files,
      status,
      reported: false,
      anyFailed: false,
      entries: files.map((file) => ({
        file,
        test: null,
        outcome: 'not-run',
        message: `Vitest wrote no report and exited ${status}`,
      })),
    };
  const root = `${realpathSync(tree)}/`;
  const { testResults } = Schema.decodeUnknownSync(reportSchema, { onExcessProperty: 'ignore' })(
    JSON.parse(readFileSync(report, 'utf8')),
  );
  const byFile = Map.groupBy(testResults, ({ name }) =>
    name.startsWith(root) ? name.slice(root.length) : name,
  );
  return {
    files,
    status,
    reported: true,
    anyFailed: testResults.some((result) => result.status === 'failed'),
    entries: files.flatMap((file) => entriesOf(file, byFile.get(file) ?? [])),
  };
}

interface TreeStepInput {
  readonly tree: string;
  readonly log: string;
}

export interface TestRunInput extends TreeStepInput {
  readonly files: readonly string[];
  readonly report: string;
}

export type TreeStep = (input: TreeStepInput) => { readonly status: number | null };

export const pnpmIn =
  (args: readonly string[], env: NodeJS.ProcessEnv) =>
  ({ tree, log }: TreeStepInput): { readonly status: number | null } =>
    runLogged({
      log,
      append: true,
      run: (descriptor) =>
        spawnSync('corepack', ['pnpm', ...args], {
          cwd: tree,
          env,
          stdio: ['ignore', descriptor, descriptor],
        }),
    });

export const reportTo = (report: string): readonly string[] => [
  '--reporter=default',
  '--reporter=json',
  `--outputFile.json=${report}`,
];

const owningWorkspace = (workspaces: readonly string[], file: string): string =>
  workspaces
    .filter((workspace) => file.startsWith(`${workspace}/`))
    .reduce((longest, workspace) => (workspace.length > longest.length ? workspace : longest), '');

export const reportOf = (report: string, group: number): string => `${report}.${group}.json`;

export function testGroups(tree: string, files: readonly string[]) {
  const workspaces = enumerateWorkspacePackages(
    tree,
    readFileSync(join(tree, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const workspace = owningWorkspace(workspaces, file);
    groups.set(workspace, [...(groups.get(workspace) ?? []), file]);
  }
  return groups;
}

export function runTestFiles(
  { tree, files, report, log }: TestRunInput,
  env: NodeJS.ProcessEnv,
): readonly TestRun[] {
  const groups = testGroups(tree, files);
  return [...groups].map(([workspace, group], index) => {
    const groupReport = reportOf(report, index);
    const prefix = workspace ? `${workspace}/` : '';
    const { status } = pnpmIn(
      [
        'run',
        workspace ? 'test' : 'test:integration',
        ...group.map((file) => file.slice(prefix.length)),
        ...reportTo(groupReport),
      ],
      env,
    )({ tree: join(tree, workspace), log });
    return readTestRun({ tree, files: group, report: groupReport, status });
  });
}
