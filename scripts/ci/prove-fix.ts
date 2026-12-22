import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { enumerateWorkspacePackages } from '../open-source/check-readiness-classifications.ts';
import { testCandidate } from '../security/check-test-discovery.ts';
import { firstParentMessages, trailerValuesInMessage } from './change-trailers.ts';
import { frozenInstall, runLogged } from './logged-run.ts';
import { reviewGitText } from './review-git.ts';
import { withoutImplicitInstall } from './run-static-checks.ts';

export const fixProofExemptionTrailer = 'Fix-Proof-Exemption';

const baseRunsRequired = 2;

const fixSubject = /^fix(?:\([^()\s]+\))?!?: \S/u;
const sourceFile = /\.[cm]?[jt]sx?$/u;
const configFile = /(?:^|\/)[^/]+\.config\.[cm]?[jt]s$/u;
const testDirectory = /(?:^|\/)tests\//u;
const workflowRoot = '.github/';
const isolationSetup = 'tests/isolated-home.ts';

type TestOutcome = 'passed' | 'skipped' | 'assertion-failed' | 'error' | 'not-run';

export interface TestEntry {
  readonly file: string;
  readonly test: string | null;
  readonly outcome: TestOutcome;
  readonly message: string | null;
}

export interface TestRecord {
  readonly file: string;
  readonly test: string | null;
  readonly head: TestOutcome;
  readonly base: readonly TestOutcome[];
  readonly message: string | null;
}

export type FixProofVerdict =
  | 'not-applicable'
  | 'exempt'
  | 'missing-test'
  | 'proven'
  | 'not-reproduced'
  | 'base-cannot-run'
  | 'head-fails';

export interface FixProof {
  readonly verdict: FixProofVerdict;
  readonly detail: string;
  readonly base: string;
  readonly head: string;
  readonly fixCommits: readonly string[];
  readonly exemptions: readonly string[];
  readonly tests: readonly TestRecord[];
  readonly logs: readonly string[];
}

export const provedOrOutOfScope = (verdict: FixProofVerdict): boolean =>
  verdict === 'proven' || verdict === 'not-applicable' || verdict === 'exempt';

const provesFix = (entry: Pick<TestRecord, 'test' | 'base' | 'head'>) =>
  entry.test !== null &&
  entry.head === 'passed' &&
  entry.base.length === baseRunsRequired &&
  entry.base.every((outcome) => outcome === 'assertion-failed');

export function reviewFixProof(proof: FixProof | null) {
  if (!proof) return null;
  const { base, head, fixCommits, verdict, exemptions } = proof;
  if (verdict === 'exempt') return { base, head, fixCommits, verdict, exemptions, assertion: null };
  const entry = proof.tests.find(provesFix);
  if (verdict !== 'proven' || !entry) return null;
  return {
    base,
    head,
    fixCommits,
    verdict,
    exemptions,
    assertion: { file: entry.file, test: entry.test, base: entry.base, head: entry.head },
  };
}

export type FixProofScope =
  | { readonly kind: 'not-applicable'; readonly detail: string; readonly fixCommits: string[] }
  | {
      readonly kind: 'exempt';
      readonly fixCommits: string[];
      readonly exemptions: string[];
    }
  | { readonly kind: 'missing-test'; readonly fixCommits: string[]; readonly sources: string[] }
  | {
      readonly kind: 'applicable';
      readonly fixCommits: string[];
      readonly tests: string[];
      readonly testSidePaths: string[];
    };

const isTestSidePath = (path: string): boolean =>
  testCandidate.test(path) || testDirectory.test(path);

const isSourceChange = (path: string): boolean =>
  sourceFile.test(path) &&
  !configFile.test(path) &&
  !isTestSidePath(path) &&
  !path.startsWith(workflowRoot);

const git = (cwd: string, args: readonly string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const listed = (output: string): string[] => output.split('\0').filter(Boolean);

export function fixProofScope({
  cwd,
  base,
  head,
  comparison,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly comparison: string;
}): FixProofScope {
  const commits = `${base}..${head}`;
  const fixCommits = reviewGitText(cwd, 'log', '--no-merges', '--format=%H %s', commits)
    .split('\n')
    .filter((line) => fixSubject.test(line.slice(line.indexOf(' ') + 1)))
    .map((line) => line.slice(0, line.indexOf(' ')));
  if (fixCommits.length === 0)
    return { kind: 'not-applicable', detail: 'no commit has the fix type', fixCommits };
  const changed = listed(
    reviewGitText(cwd, 'diff', '--no-renames', '--name-only', '-z', comparison, '--'),
  );
  const sources = changed.filter(isSourceChange);
  if (sources.length === 0)
    return {
      kind: 'not-applicable',
      detail: 'the change touches no source outside tests, documentation and workflows',
      fixCommits,
    };
  const exemptions = firstParentMessages(cwd, base, head).flatMap((message) =>
    trailerValuesInMessage(cwd, message, fixProofExemptionTrailer, false),
  );
  if (exemptions.length) return { kind: 'exempt', fixCommits, exemptions };
  const tests = listed(
    reviewGitText(
      cwd,
      'diff',
      '--no-renames',
      '--name-only',
      '--diff-filter=d',
      '-z',
      comparison,
      '--',
    ),
  )
    .filter((path) => testCandidate.test(path))
    .sort();
  if (tests.length === 0) return { kind: 'missing-test', fixCommits, sources };
  return {
    kind: 'applicable',
    fixCommits,
    tests,
    testSidePaths: changed.filter(isTestSidePath).sort(),
  };
}

export const reviewProofSchema = Schema.Struct({
  base: Schema.String,
  head: Schema.String,
  fixCommits: Schema.Array(Schema.String),
  exemptions: Schema.Array(Schema.String),
  verdict: Schema.Literals(['proven', 'exempt']),
  assertion: Schema.NullOr(
    Schema.Struct({
      file: Schema.String,
      test: Schema.String,
      base: Schema.Array(Schema.Literal('assertion-failed')),
      head: Schema.Literal('passed'),
    }),
  ),
});

export function parseReviewFixProof(json: string) {
  try {
    return Schema.decodeUnknownSync(reviewProofSchema, { onExcessProperty: 'error' })(
      JSON.parse(json),
    );
  } catch {
    throw new Error('Invalid PR fix proof JSON');
  }
}

export type FixProofComparison = Parameters<typeof fixProofScope>[0];

export function requireReviewFixProof(input: FixProofComparison, json: string) {
  const proof = parseReviewFixProof(json);
  const scope = fixProofScope(input);
  if (
    proof.base !== input.base ||
    proof.head !== input.head ||
    !isDeepStrictEqual(proof.fixCommits, scope.fixCommits)
  )
    throw new Error('The fix proof covers different commits');
  const { assertion } = proof;
  if (
    scope.kind === 'exempt' &&
    proof.verdict === 'exempt' &&
    assertion === null &&
    isDeepStrictEqual(proof.exemptions, scope.exemptions)
  )
    return 'matched-exemption';
  if (
    scope.kind === 'applicable' &&
    proof.verdict === 'proven' &&
    proof.exemptions.length === 0 &&
    assertion !== null &&
    scope.tests.includes(assertion.file) &&
    assertion.test.trim() &&
    provesFix(assertion)
  )
    return 'reported-assertion';
  throw new Error('The fix proof does not satisfy the current PR obligation');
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
  const byFile = new Map(
    parsed.testResults.map((result) => [
      result.name.startsWith(root) ? result.name.slice(root.length) : result.name,
      result,
    ]),
  );
  const entries = files.flatMap((file): TestEntry[] => {
    const result = byFile.get(file);
    if (!result) return [absent(file, 'Vitest did not collect this file')];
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
  });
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

const keyOf = (entry: Pick<TestEntry, 'file' | 'test'>): string =>
  `${entry.file}\0${entry.test ?? ''}`;

const failing = (outcome: TestOutcome): boolean => outcome !== 'passed' && outcome !== 'skipped';

export function judgeFixProof({
  head,
  base,
}: {
  readonly head: readonly TestEntry[];
  readonly base: readonly (readonly TestEntry[])[];
}): { readonly verdict: FixProofVerdict; readonly detail: string; readonly tests: TestRecord[] } {
  const records = new Map<string, TestRecord>();
  const record = (entry: TestEntry): TestRecord =>
    records.get(keyOf(entry)) ?? {
      file: entry.file,
      test: entry.test,
      head: 'not-run',
      base: base.map(() => 'not-run'),
      message: null,
    };
  for (const entry of head)
    records.set(keyOf(entry), { ...record(entry), head: entry.outcome, message: entry.message });
  base.forEach((run, index) => {
    for (const entry of run) {
      const current = record(entry);
      records.set(keyOf(entry), {
        ...current,
        base: current.base.map((outcome, at) => (at === index ? entry.outcome : outcome)),
        message: current.message ?? entry.message,
      });
    }
  });
  const tests = [...records.values()];
  const headFailure = head.find((entry) => failing(entry.outcome));
  if (headFailure)
    return {
      verdict: 'head-fails',
      detail: `${headFailure.file}${headFailure.test ? ` > ${headFailure.test}` : ''} does not pass on the merged tree: ${headFailure.message ?? headFailure.outcome}`,
      tests,
    };
  const proof = tests.find(provesFix);
  if (proof)
    return {
      verdict: 'proven',
      detail: `${proof.file} > ${proof.test} fails by assertion on the base in ${baseRunsRequired} runs and passes on the merged tree`,
      tests,
    };
  const baseFailure = base
    .flat()
    .find((entry) => entry.outcome === 'error' || entry.outcome === 'not-run');
  if (baseFailure)
    return {
      verdict: 'base-cannot-run',
      detail: `${baseFailure.file}${baseFailure.test ? ` > ${baseFailure.test}` : ''} cannot run on the base, which proves no behavior: ${baseFailure.message ?? baseFailure.outcome}`,
      tests,
    };
  return {
    verdict: 'not-reproduced',
    detail: base.flat().some((entry) => entry.outcome === 'assertion-failed')
      ? `no changed test fails by assertion in all ${baseRunsRequired} base runs`
      : 'every changed test passes on the base, so it does not reproduce the bug',
    tests,
  };
}

interface TreeStepInput {
  readonly tree: string;
  readonly log: string;
}

interface TestRunInput extends TreeStepInput {
  readonly files: readonly string[];
  readonly report: string;
}

export type TreeStep = (input: TreeStepInput) => { readonly status: number | null };
type TestRun = (input: TestRunInput) => TestEntry[];

const pnpmIn =
  (args: readonly string[], env: NodeJS.ProcessEnv = withoutImplicitInstall()) =>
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

const installTree: TreeStep = ({ tree, log }) =>
  runLogged({ log, append: true, run: (descriptor) => frozenInstall({ cwd: tree, descriptor }) });

const buildTree =
  (cacheTree: string): TreeStep =>
  (input) =>
    pnpmIn(['run', 'build'], {
      ...withoutImplicitInstall(),
      TURBO_CACHE_DIR: join(cacheTree, '.turbo', 'cache'),
    })(input);

const owningWorkspace = (workspaces: readonly string[], file: string): string =>
  workspaces
    .filter((workspace) => file.startsWith(`${workspace}/`))
    .reduce((longest, workspace) => (workspace.length > longest.length ? workspace : longest), '');

const runChangedTests: TestRun = ({ tree, files, report, log }) => {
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
    const groupReport = `${report}.${index}.json`;
    const prefix = workspace ? `${workspace}/` : '';
    const { status } = pnpmIn([
      'run',
      workspace ? 'test' : 'test:integration',
      ...group.map((file) => file.slice(prefix.length)),
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${groupReport}`,
    ])({ tree: join(tree, workspace), log });
    return readTestReport({ tree, files: group, report: groupReport, status });
  });
};

export interface ProveFixInput {
  readonly cwd: string;
  readonly tree: string;
  readonly base: string;
  readonly head: string;
  readonly merged: string;
  readonly scope: Extract<FixProofScope, { readonly kind: 'applicable' }>;
  readonly evidenceDirectory: string;
  readonly install?: TreeStep | undefined;
  readonly build?: TreeStep | undefined;
  readonly runTests?: TestRun | undefined;
}

export function proveFix({
  cwd,
  tree,
  base,
  head,
  merged,
  scope,
  evidenceDirectory,
  install = installTree,
  build = buildTree(tree),
  runTests = runChangedTests,
}: ProveFixInput): FixProof {
  const evidence = (name: string): string => join(evidenceDirectory, name);
  const logs = [evidence('fix-proof-head.log')];
  const outcome = (judged: Pick<FixProof, 'verdict' | 'detail' | 'tests'>): FixProof => ({
    ...judged,
    base,
    head,
    fixCommits: scope.fixCommits,
    exemptions: [],
    logs,
  });
  const headRun = runTests({
    tree,
    files: scope.tests,
    report: evidence('fix-proof-head'),
    log: evidence('fix-proof-head.log'),
  });
  if (headRun.some((entry) => failing(entry.outcome)))
    return outcome(judgeFixProof({ head: headRun, base: [] }));
  const baseTree = evidence('base');
  const baseLog = evidence('fix-proof-base.log');
  logs.push(baseLog);
  git(cwd, [
    '-c',
    'core.hooksPath=/dev/null',
    'worktree',
    'add',
    '--detach',
    '--quiet',
    baseTree,
    base,
  ]);
  const onBase = (): FixProof => {
    if (!existsSync(join(baseTree, isolationSetup)))
      throw new Error(
        `The base lacks ${isolationSetup}, so its tests could reach the real install`,
      );
    const present = new Set(
      listed(
        git(cwd, ['ls-tree', '-r', '--name-only', '-z', merged, '--', ...scope.testSidePaths]),
      ),
    );
    const laid = scope.testSidePaths.filter((path) => present.has(path));
    const removed = scope.testSidePaths.filter((path) => !present.has(path));
    if (laid.length) git(baseTree, ['checkout', '--quiet', merged, '--', ...laid]);
    if (removed.length) git(baseTree, ['rm', '-q', '--ignore-unmatch', '--', ...removed]);
    if (install({ tree: baseTree, log: baseLog }).status !== 0)
      throw new Error('pnpm install --frozen-lockfile failed on the base tree');
    if (build({ tree: baseTree, log: baseLog }).status !== 0)
      return outcome({
        verdict: 'base-cannot-run',
        detail: 'the workspace build fails on the base with the changed test files laid over it',
        tests: judgeFixProof({ head: headRun, base: [] }).tests,
      });
    const baseRuns: TestEntry[][] = [];
    for (let run = 1; run <= baseRunsRequired; run += 1) {
      const entries = runTests({
        tree: baseTree,
        files: scope.tests,
        report: evidence(`fix-proof-base-${run}`),
        log: baseLog,
      });
      baseRuns.push(entries);
      if (!entries.some((entry) => entry.outcome === 'assertion-failed')) break;
    }
    return outcome(
      judgeFixProof({
        head: headRun,
        base: Array.from({ length: baseRunsRequired }, (_, index) => baseRuns[index] ?? []),
      }),
    );
  };
  const removeBase = () =>
    spawnSync('git', ['worktree', 'remove', '--force', baseTree], { cwd, encoding: 'utf8' });
  let proof: FixProof;
  try {
    proof = onBase();
  } catch (failure) {
    removeBase();
    throw failure;
  }
  const removal = removeBase();
  if (removal.status !== 0)
    throw new Error(
      `The fix proof verdict was ${proof.verdict}, but the base worktree at ${baseTree} could not be removed: ${removal.stderr.trim()}`,
    );
  return proof;
}

export function fixProofWithoutRuns({
  scope,
  base,
  head,
}: {
  readonly scope: Exclude<FixProofScope, { readonly kind: 'applicable' }>;
  readonly base: string;
  readonly head: string;
}): FixProof {
  const common = { base, head, fixCommits: scope.fixCommits, tests: [], logs: [] };
  if (scope.kind === 'not-applicable')
    return { ...common, verdict: 'not-applicable', detail: scope.detail, exemptions: [] };
  if (scope.kind === 'exempt')
    return {
      ...common,
      verdict: 'exempt',
      detail: `a commit gives a ${fixProofExemptionTrailer} trailer`,
      exemptions: scope.exemptions,
    };
  return {
    ...common,
    verdict: 'missing-test',
    detail: `the fix changes ${scope.sources.join(', ')} and no test file`,
    exemptions: [],
  };
}
