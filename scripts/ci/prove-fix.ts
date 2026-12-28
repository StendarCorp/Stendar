import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { testCandidate } from '../security/check-test-discovery.ts';
import { firstParentMessages, trailerValuesInMessage } from './change-trailers.ts';
import { shownRun } from './model-replays.ts';
import { frozenInstall, runLogged } from './logged-run.ts';
import { reviewReader, type ReviewReader } from './review-git.ts';
import { mergedCheckoutInUse, withoutImplicitInstall } from './run-static-checks.ts';
import {
  checkedAssertions,
  pnpmIn,
  readTestRun,
  runTestFiles,
  testGroups,
  type ReportInput,
  type TestEntry,
  type TestOutcome,
  type TestRun,
  type TestRunInput,
  type TreeStep,
} from './test-runs.ts';

export type { TestEntry } from './test-runs.ts';

export const fixProofExemptionTrailer = 'Fix-Proof-Exemption';

const baseRunsRequired = 2;

const fixSubject = /^fix(?:\([^()\s]+\))?!?: \S/u;
const sourceFile = /\.[cm]?[jt]sx?$/u;
const configFile = /(?:^|\/)[^/]+\.config\.[cm]?[jt]s$/u;
const testDirectory = /(?:^|\/)tests\//u;
const workflowRoot = '.github/';
const isolationSetup = 'tests/isolated-home.ts';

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
  entry.test.trim().length > 0 &&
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
  reader = reviewReader(cwd),
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly comparison: string;
  readonly reader?: ReviewReader;
}): FixProofScope {
  const commits = `${base}..${head}`;
  const fixCommits = reader
    .git('log', '--no-merges', '--format=%H %s', commits)
    .split('\n')
    .filter((line) => fixSubject.test(line.slice(line.indexOf(' ') + 1)))
    .map((line) => line.slice(0, line.indexOf(' ')));
  if (fixCommits.length === 0)
    return { kind: 'not-applicable', detail: 'no commit has the fix type', fixCommits };
  const { all: changed, after } = reader.changed(comparison);
  const sources = changed.filter(isSourceChange);
  if (sources.length === 0)
    return {
      kind: 'not-applicable',
      detail: 'the change touches no source outside tests, documentation and workflows',
      fixCommits,
    };
  const exemptions = firstParentMessages(cwd, base, head, reader).flatMap((message) =>
    trailerValuesInMessage(cwd, message, fixProofExemptionTrailer, false),
  );
  if (exemptions.length) return { kind: 'exempt', fixCommits, exemptions };
  const tests = after.filter((path) => testCandidate.test(path)).sort();
  if (tests.length === 0) return { kind: 'missing-test', fixCommits, sources };
  return {
    kind: 'applicable',
    fixCommits,
    tests,
    testSidePaths: changed.filter(isTestSidePath).sort(),
  };
}

const reviewProofSchema = Schema.Struct({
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

export function requireReviewFixProof(input: Parameters<typeof fixProofScope>[0], json: string) {
  let proof: typeof reviewProofSchema.Type;
  try {
    proof = Schema.decodeUnknownSync(reviewProofSchema, { onExcessProperty: 'error' })(
      JSON.parse(json),
    );
  } catch {
    throw new Error('Invalid PR fix proof JSON');
  }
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

const keyOf = (entry: Pick<TestEntry, 'file' | 'test'>): string =>
  `${entry.file}\0${entry.test ?? ''}`;

const failing = (outcome: TestOutcome): boolean => outcome !== 'passed' && outcome !== 'skipped';

const sameAssertions = (original: readonly TestEntry[], replay: readonly TestEntry[]): boolean => {
  const names = new Set(replay.flatMap((row) => (row.test === null ? [] : [row.test])));
  return (
    names.size === original.length &&
    original.every((row) => row.test !== null && names.has(row.test))
  );
};

export function judgeFixProof({
  head: candidate,
  base: replays,
  files = candidate.map(({ file }) => file),
}: {
  readonly files?: readonly string[];
  readonly head: readonly TestEntry[];
  readonly base: readonly (readonly TestEntry[])[];
}): { readonly verdict: FixProofVerdict; readonly detail: string; readonly tests: TestRecord[] } {
  const head = checkedAssertions(candidate);
  const base = replays.map(checkedAssertions);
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
  const candidateFiles = Map.groupBy(head, ({ file }) => file);
  const absent = files.find((file) => !candidateFiles.has(file));
  if (absent)
    return { verdict: 'head-fails', detail: absent + ' has no merged-tree evidence', tests };
  const incompleteFile = (expected: readonly string[], entries: readonly TestEntry[]) => {
    const byFile = Map.groupBy(entries, ({ file }) => file);
    for (const file of new Set([...expected, ...byFile.keys()])) {
      const rows = byFile.get(file);
      const original = candidateFiles.get(file);
      if (!rows || !original || rows.some((row) => row.outcome === 'not-run')) return file;
      if (rows.every((row) => row.test === null && row.outcome === 'error')) continue;
      if (!sameAssertions(original, rows)) return file;
    }
    return undefined;
  };
  const [first = [], second = []] = base;
  const repeats = first
    .filter(({ outcome }) => outcome === 'assertion-failed')
    .map(({ file }) => file);
  const incomplete = incompleteFile(files, first) ?? incompleteFile(repeats, second);
  if (incomplete)
    return {
      verdict: 'base-cannot-run',
      detail: incomplete + ' has an incomplete or inconsistent base assertion inventory',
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

const installTree: TreeStep = ({ tree, log }) =>
  runLogged({ log, append: true, run: (descriptor) => frozenInstall({ cwd: tree, descriptor }) });

const buildTree =
  (cacheTree: string): TreeStep =>
  (input) =>
    pnpmIn(['run', 'build'], {
      ...withoutImplicitInstall(),
      TURBO_CACHE_DIR: join(cacheTree, '.turbo', 'cache'),
    })(input);

type RunTests = (input: TestRunInput) => TestEntry[];

const evidenceIn = (run: TestRun): TestEntry[] => {
  const unexplained = run.reported && run.status !== 0 && !run.anyFailed;
  return [
    ...run.entries,
    ...(unexplained ? run.files : []).map(
      (file): TestEntry => ({
        file,
        test: null,
        outcome: 'error',
        message: `Vitest exited ${run.status} without a failing test`,
      }),
    ),
  ];
};

export const readTestReport = (input: ReportInput): TestEntry[] => evidenceIn(readTestRun(input));

const runChangedTests: RunTests = (input) =>
  runTestFiles(input, withoutImplicitInstall()).flatMap(evidenceIn);

export function scriptPasses(input: ReportInput) {
  const scripts = input.files.filter((file) => file.startsWith('scripts/'));
  if (!scripts.length || input.status !== 0) return undefined;
  const root = testGroups(input.tree, scripts).get('') ?? [];
  const run = readTestRun({ ...input, files: root });
  if (!run.reported || run.anyFailed) return undefined;
  const entries = Map.groupBy(run.entries, (entry) => entry.file);
  const passes = new Map<string, readonly TestEntry[]>();
  for (const [file, tests] of entries) {
    if (shownRun(file, run).problem === null) passes.set(file, tests);
  }
  return passes.size ? { report: input.report, passes } : undefined;
}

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
  readonly runTests?: RunTests | undefined;
  readonly scripts?: ReturnType<typeof scriptPasses>;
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
  scripts,
}: ProveFixInput): FixProof {
  const evidence = (name: string): string => join(evidenceDirectory, name);
  const logs = scripts ? [scripts.report] : [];
  const outcome = (judged: Pick<FixProof, 'verdict' | 'detail' | 'tests'>): FixProof => ({
    ...judged,
    base,
    head,
    fixCommits: scope.fixCommits,
    exemptions: [],
    logs,
  });
  const onHead = (files: readonly string[], name: string) => {
    if (files.length === 0) return [];
    const log = evidence(name + '.log');
    logs.push(log);
    return runTests({ tree, files, report: evidence(name), log });
  };
  const fresh = scripts?.passes ?? new Map<string, readonly TestEntry[]>();
  const pending = scope.tests.filter((file) => !fresh.has(file));
  let headRun = onHead(pending, 'fix-proof-head');
  for (const tests of fresh.values()) headRun.push(...tests);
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
    const replay = (files: readonly string[], run: number) =>
      runTests({
        tree: baseTree,
        files,
        report: evidence(`fix-proof-base-${run}`),
        log: baseLog,
      });
    const first = replay(scope.tests, 1);
    if (fresh.size) {
      const byFile = Map.groupBy(first, (entry) => entry.file);
      const confirm = [...fresh.keys()].filter(
        (file) => !isDeepStrictEqual(fresh.get(file), byFile.get(file)),
      );
      if (confirm.length) {
        const checked = checkedAssertions(onHead(confirm, 'fix-proof-confirm'));
        const confirmed = Map.groupBy(checked, ({ file }) => file);
        const changed = confirm.filter(
          (file) => !sameAssertions(fresh.get(file) ?? [], confirmed.get(file) ?? []),
        );
        if (changed.length) {
          const errors = changed.map(
            (file): TestEntry => ({
              file,
              test: null,
              outcome: 'error',
              message: 'the confirmation did not match the script suite assertion names',
            }),
          );
          return outcome(judgeFixProof({ head: [...headRun, ...errors], base: [first] }));
        }
        headRun = [...headRun.filter((entry) => !confirm.includes(entry.file)), ...checked];
        if (checked.some((entry) => failing(entry.outcome)))
          return outcome(judgeFixProof({ head: headRun, base: [first] }));
      }
    }
    const failed = new Set(
      first.filter((entry) => entry.outcome === 'assertion-failed').map((entry) => entry.file),
    );
    const repeat = scope.tests.filter((file) => failed.has(file));
    const second = repeat.length ? replay(repeat, 2) : [];
    return outcome(judgeFixProof({ head: headRun, base: [first, second], files: scope.tests }));
  };
  const removeBase = () => {
    if (mergedCheckoutInUse(baseTree))
      throw new Error('The base checkout still has active workers');
    return spawnSync('git', ['worktree', 'remove', '--force', baseTree], { cwd, encoding: 'utf8' });
  };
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
