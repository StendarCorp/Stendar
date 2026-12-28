import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Schema } from 'effect';

import { holdTermination } from '../../control/src/resources/termination.ts';
import { runWorkspace } from './proof-worker.ts';
import { ownerRecord, proofLanes, proofWorkspaceInUse } from './run-static-checks.ts';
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

export function checkedAssertions(entries: readonly TestEntry[]): TestEntry[] {
  return [...Map.groupBy(entries, (entry) => entry.file)].flatMap(([file, rows]): TestEntry[] => {
    const seen = new Set<string>();
    for (const { test } of rows) {
      if (test === null) continue;
      if (!test.trim() || seen.has(test))
        return [
          {
            file,
            test: null,
            outcome: 'not-run',
            message: 'Vitest reported a blank or duplicate assertion name',
          },
        ];
      seen.add(test);
    }
    return rows;
  });
}

function entriesOf(file: string, results: readonly FileResult[]): readonly TestEntry[] {
  const [result, ...others] = results;
  if (result === undefined)
    return [{ file, test: null, outcome: 'not-run', message: 'Vitest did not collect this file' }];
  if (others.length > 0)
    return [
      {
        file,
        test: null,
        outcome: 'not-run',
        message: `Vitest reported it ${results.length} times`,
      },
    ];
  const tests = result.assertionResults.map((assertion) => entryOf(file, assertion));
  if (!tests.length && !result.message.trim())
    return [
      {
        file,
        test: null,
        outcome: 'not-run',
        message: 'Vitest reported no assertions or diagnostic',
      },
    ];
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
    entries: checkedAssertions(files.flatMap((file) => entriesOf(file, byFile.get(file) ?? []))),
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

function testCommands(tree: string, files: readonly string[], report: string) {
  return [...testGroups(tree, files)].map(([workspace, group], index) => {
    const groupReport = reportOf(report, index);
    const prefix = workspace ? `${workspace}/` : '';
    return {
      cwd: join(tree, workspace),
      args: [
        'run',
        workspace ? 'test' : 'test:integration',
        ...group.map((file) => file.slice(prefix.length)),
        ...reportTo(groupReport),
      ],
      files: group,
      report: groupReport,
    };
  });
}

const readStatuses = Schema.decodeUnknownSync(Schema.Array(Schema.Number));

export function runTestFiles(
  { tree, files, report, log }: TestRunInput,
  env: NodeJS.ProcessEnv,
): readonly TestRun[] {
  const commands = testCommands(tree, files, report);
  if (!commands.length) return [];
  const result = runLogged({
    log,
    append: true,
    run: (descriptor) =>
      spawnSync(process.execPath, [import.meta.filename, report, ...files], {
        cwd: tree,
        env,
        stdio: ['ignore', 'pipe', descriptor],
        encoding: 'utf8',
      }),
  });
  if (result.status !== 0)
    throw new Error('Workspace test runner failed. See ' + log, { cause: result.error });
  const statuses = readStatuses(JSON.parse(result.stdout));
  if (statuses.length !== commands.length) throw new Error('Incomplete workspace test statuses');
  return commands.map((command, index) =>
    readTestRun({
      tree,
      files: command.files,
      report: command.report,
      status: statuses[index] ?? null,
    }),
  );
}

async function runWorkspaces(report: string, files: readonly string[]) {
  const directory = dirname(report);
  const owner = join(directory, 'proof-owner');
  writeFileSync(owner, ownerRecord(), { mode: 0o600, flag: 'wx' });
  const controller = new AbortController();
  const hold = holdTermination(() => controller.abort());
  try {
    if (proofWorkspaceInUse(directory))
      throw new Error('A workspace supervisor still owns this checkout');
    const commands = testCommands(process.cwd(), files, report);
    const pending = commands.entries();
    const statuses: number[] = [];
    let blocked = false;
    const workers = await Promise.allSettled(
      proofLanes.map(async (lane) => {
        for (const [index, command] of pending) {
          if (blocked) break;
          try {
            statuses[index] = await runWorkspace(
              command,
              join(directory, 'active-group-' + lane),
              controller.signal,
            );
          } catch (cause) {
            blocked = true;
            throw cause;
          }
        }
      }),
    );
    for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;
    controller.signal.throwIfAborted();
    process.stdout.write(JSON.stringify(statuses));
  } finally {
    hold.release();
    rmSync(owner);
  }
}

if (import.meta.main) {
  const [report, ...files] = process.argv.slice(2);
  if (!report || !files.length) throw new Error('Expected a report path and test files');
  await runWorkspaces(report, files);
}
