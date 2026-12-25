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

export function readTestReport({
  tree,
  files,
  report,
  status,
}: {
  readonly tree: string;
  readonly files: readonly string[];
  readonly report: string;
  readonly status: number | null;
}): TestEntry[] {
  const absent = (file: string, message: string): TestEntry => ({
    file,
    test: null,
    outcome: 'not-run',
    message,
  });
  if (!existsSync(report))
    return files.map((file) => absent(file, `Vitest wrote no report and exited ${status}`));
  const root = `${realpathSync(tree)}/`;
  const parsed = Schema.decodeUnknownSync(reportSchema, { onExcessProperty: 'ignore' })(
    JSON.parse(readFileSync(report, 'utf8')),
  );
  const byFile = Map.groupBy(parsed.testResults, ({ name }) =>
    name.startsWith(root) ? name.slice(root.length) : name,
  );
  const entriesOf = (file: string, result: (typeof parsed.testResults)[number]): TestEntry[] => {
    const tests = result.assertionResults.map((assertion): TestEntry => {
      const [failure] = assertion.failureMessages;
      if (assertion.status === 'passed')
        return { file, test: assertion.fullName, outcome: 'passed', message: null };
      if (assertion.status !== 'failed')
        return { file, test: assertion.fullName, outcome: 'skipped', message: null };
      return {
        file,
        test: assertion.fullName,
        outcome: assertion.failureMessages.every(
          (text) => text !== null && assertionFailure.test(text),
        )
          ? 'assertion-failed'
          : 'error',
        message:
          failure === null
            ? 'the test threw a value that is not an Error'
            : firstLine(failure ?? ''),
      };
    });
    return result.message
      ? [{ file, test: null, outcome: 'error', message: firstLine(result.message) }, ...tests]
      : tests;
  };
  const entries = files.flatMap(
    (file) =>
      byFile.get(file)?.flatMap((result) => entriesOf(file, result)) ?? [
        absent(file, 'Vitest did not collect this file'),
      ],
  );
  const failed = parsed.testResults.some(
    (result) =>
      result.message !== '' ||
      result.assertionResults.some((assertion) => assertion.status === 'failed'),
  );
  if (status !== 0 && !failed)
    return [
      ...entries,
      ...files.map(
        (file): TestEntry => ({
          file,
          test: null,
          outcome: 'error',
          message: `Vitest exited ${status} without a failing test`,
        }),
      ),
    ];
  return entries;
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

export function runTestFiles(
  { tree, files, report, log }: TestRunInput,
  env: NodeJS.ProcessEnv,
): TestEntry[] {
  const workspaces = enumerateWorkspacePackages(
    tree,
    readFileSync(join(tree, 'pnpm-workspace.yaml'), 'utf8'),
  );
  const groups = new Map<string, string[]>();
  for (const file of files) {
    const workspace = owningWorkspace(workspaces, file);
    groups.set(workspace, [...(groups.get(workspace) ?? []), file]);
  }
  return [...groups].flatMap(([workspace, group], index) => {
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
    return readTestReport({ tree, files: group, report: groupReport, status });
  });
}

export interface ShownRun {
  readonly test: string;
  readonly passed: number;
  readonly problem: string | null;
}

export function shownRun(test: string, entries: readonly TestEntry[]): ShownRun {
  const own = entries.filter(({ file }) => file === test);
  const other = own.find(({ outcome }) => outcome !== 'passed');
  const passed = own.filter(({ outcome }) => outcome === 'passed').length;
  const problem =
    other === undefined
      ? 'no test in it ran'
      : `${other.test ?? 'the file'}: ${other.message ?? other.outcome}`;
  return { test, passed, problem: other === undefined && passed > 0 ? null : problem };
}
