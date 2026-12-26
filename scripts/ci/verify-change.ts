import { execFileSync, spawnSync } from 'node:child_process';
import type { SpawnSyncReturns, StdioOptions } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Schema } from 'effect';

import { runFeatureVerificationCheck } from './feature-verification.ts';
import {
  fixProofScope,
  fixProofWithoutRuns,
  proveFix,
  provedOrOutOfScope,
  reviewFixProof,
  type FixProof,
  type ProveFixInput,
} from './prove-fix.ts';
import { decodeModelRegistry, touchedModels } from '../../formal/drift.ts';
import {
  downloadEnvironment,
  pnpmEnvironment,
  scriptTestEnvironment,
} from '../../formal/environment.ts';
import { failureGuidance } from './verify-change-guidance.ts';
import { selectChangeIntegration } from './exchange-integration.ts';
export { integrationSelection, selectIntegrationFiles } from './exchange-integration.ts';
import { changedFiles, packageGraph, selectCiScope, turboArguments } from './select-scope.ts';
import { ownerRecord, removeStaleCheckouts, withoutImplicitInstall } from './run-static-checks.ts';
import { fieldOf } from './unknown-fields.ts';
import { frozenInstall, runLogged } from './logged-run.ts';
import { shownRun, type ShownRun } from './model-replays.ts';
import { readTestRun, reportOf, reportTo, runTestFiles, type ReportInput } from './test-runs.ts';

export interface StepResult {
  readonly status: number | null;
  readonly error?: Error | undefined;
}

export interface LoggedStepResult extends StepResult {
  readonly log?: string | undefined;
}

export interface ReportStepResult extends StepResult {
  readonly report?: string | undefined;
}

export interface VerifierExecution extends StepResult {
  readonly stdout?: string | null | undefined;
  readonly stderr?: string | null | undefined;
}

interface StepInput {
  readonly cwd: string;
  readonly evidenceDirectory: string;
}

interface BaseStepInput extends StepInput {
  readonly base: string;
}

interface TypecheckInput extends BaseStepInput {
  readonly merged: string;
}

interface StaticChecksInput extends BaseStepInput {
  readonly head: string;
}

interface IntegrationInput extends StepInput {
  readonly files: string[];
}

interface ScriptTestsResult extends LoggedStepResult {
  readonly report?: string | undefined;
}

export interface ReplayEvidence extends ShownRun {
  readonly report: string;
}

interface ModelReplaysInput extends StepInput {
  readonly test: string;
  readonly report: string;
}

interface FeatureVerificationInput {
  readonly cwd: string;
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
  readonly changedPaths: readonly string[];
}

type Step<I, R> = (options: I) => R;

export interface ChangeEvidence {
  summary: string | null;
  verifier: string | null;
  scriptTests: string | null;
  authoredFiles: string | null;
  featureVerification: string | null;
  format: string | null;
  lint: string | null;
  typecheck: string | null;
  typeAwareLint: string | null;
  advisedCommands: string | null;
  logErrorNames: string | null;
  integration: string | null;
  modelReplays: readonly ReplayEvidence[] | null;
  staticChecks: string | null;
  fixProof: string | null;
}

export interface ChangeResult {
  base: string | null;
  head: string | null;
  comparison: string | null;
  merged: string | null;
  integrationFiles: readonly string[] | null;
  fixProof: FixProof | null;
  reviewFixProof: ReturnType<typeof reviewFixProof>;
  status: 'failed' | 'passed' | 'skipped';
  reason: string;
  evidence: ChangeEvidence;
  failure?: string;
}

export interface VerifyChangeOptions {
  readonly cwd?: string | undefined;
  readonly base?: string | undefined;
  readonly head?: string | undefined;
  readonly runner?:
    | Step<{ readonly cwd: string; readonly evidenceParent: string }, VerifierExecution>
    | undefined;
  readonly scriptTestsRunner?: Step<StepInput, ScriptTestsResult> | undefined;
  readonly authoredFilesRunner?: Step<StepInput, ReportStepResult> | undefined;
  readonly featureVerificationRunner?:
    | Step<FeatureVerificationInput, { readonly failures: readonly unknown[] }>
    | undefined;
  readonly installRunner?: Step<StepInput, StepResult> | undefined;
  readonly modelReplaysRunner?: Step<ModelReplaysInput, ReplayEvidence> | undefined;
  readonly staticChecksRunner?: Step<StaticChecksInput, LoggedStepResult> | undefined;
  readonly formatRunner?: Step<StepInput, LoggedStepResult> | undefined;
  readonly lintRunner?: Step<StepInput, LoggedStepResult> | undefined;
  readonly typecheckRunner?: Step<TypecheckInput, LoggedStepResult> | undefined;
  readonly typeAwareLintRunner?: Step<StepInput, LoggedStepResult> | undefined;
  readonly advisedCommandsRunner?: Step<StepInput, LoggedStepResult> | undefined;
  readonly logErrorNamesRunner?: Step<StepInput, LoggedStepResult> | undefined;
  readonly integrationRunner?: Step<IntegrationInput, LoggedStepResult> | undefined;
  readonly fixProofRunner?: Step<ProveFixInput, FixProof> | undefined;
  readonly evidenceParent?: string | undefined;
}

type MergeOutcome =
  | { readonly kind: 'contained'; readonly commit: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'merged'; readonly commit: string };

const { generatedRoots } = Schema.decodeUnknownSync(
  Schema.Struct({ generatedRoots: Schema.Array(Schema.String) }),
)(JSON.parse(readFileSync(new URL('../security/authored-files.json', import.meta.url), 'utf8')));

export function runFullVerifier({
  cwd,
  evidenceParent,
}: {
  readonly cwd: string;
  readonly evidenceParent: string;
}): SpawnSyncReturns<string> {
  const helper = join(cwd, '.agents/skills/verify-stendar/helpers/verify-stendar.sh');
  return spawnSync('bash', [helper, '--gate'], {
    cwd,
    env: {
      ...withoutImplicitInstall(),
      STENDAR_VERIFY_BUILD: 'workspace',
      STENDAR_VERIFY_EVIDENCE_DIR: evidenceParent,
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runNodeCheck({
  cwd,
  args,
  env,
  evidenceDirectory,
  name,
}: {
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly evidenceDirectory: string;
  readonly name: string;
}): SpawnSyncReturns<string> & { readonly report: string } {
  const report = join(evidenceDirectory, `${name}-report.json`);
  const execution = spawnSync(process.execPath, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  writeFileSync(report, execution.stdout ?? '', { mode: 0o600 });
  writeFileSync(join(evidenceDirectory, `${name}.stderr.log`), execution.stderr ?? '', {
    mode: 0o600,
  });
  return { ...execution, report };
}

export function runAuthoredFilesCheck({
  cwd,
  evidenceDirectory,
}: StepInput): SpawnSyncReturns<string> & { readonly report: string } {
  const scannerUrl = pathToFileURL(join(cwd, 'scripts/security/check-authored-files.ts')).href;
  return runNodeCheck({
    cwd,
    args: [
      '--input-type=module',
      '--eval',
      [
        `import { checkRepositoryAuthoredFiles } from ${JSON.stringify(scannerUrl)};`,
        'const result = checkRepositoryAuthoredFiles();',
        'process.stdout.write(JSON.stringify(result));',
      ].join('\n'),
    ],
    env: { PATH: process.env.PATH },
    evidenceDirectory,
    name: 'authored-files',
  });
}

export function runMergedInstall({
  cwd,
  evidenceDirectory,
}: StepInput): SpawnSyncReturns<Buffer> & { readonly log: string } {
  return runLogged({
    log: join(evidenceDirectory, 'install.log'),
    run: (descriptor) => frozenInstall({ cwd, descriptor }),
  });
}

function runPackageScripts({
  cwd,
  evidenceDirectory,
  name,
  scripts,
}: StepInput & { readonly name: string; readonly scripts: readonly string[] }): StepResult & {
  readonly log: string;
} {
  return runLogged({
    log: join(evidenceDirectory, `${name}.log`),
    run: (descriptor): StepResult => {
      let execution: StepResult = { status: 0 };
      for (const script of scripts) {
        execution = spawnSync('corepack', ['pnpm', 'run', script], {
          cwd,
          env: withoutImplicitInstall(),
          stdio: ['ignore', descriptor, descriptor],
        });
        if (execution.status !== 0 || execution.error) break;
      }
      return execution;
    },
  });
}

const scriptTestTargets = ['scripts'];

const touchesRoots = (paths: readonly string[], roots: readonly string[]): boolean =>
  paths.some((path) => roots.some((root) => path === root || path.startsWith(`${root}/`)));

export function runScriptTests({
  cwd,
  evidenceDirectory,
}: StepInput): SpawnSyncReturns<Buffer> & { readonly log: string; readonly report: string } {
  const report = join(evidenceDirectory, 'script-tests.json');
  const execution = runLogged({
    log: join(evidenceDirectory, 'script-tests.log'),
    run: (descriptor) => {
      const jar = spawnSync(process.execPath, [resolve(cwd, 'formal/tools.ts')], {
        env: downloadEnvironment(),
        stdio: ['ignore', 'pipe', descriptor],
      });
      if (jar.status !== 0 || jar.error) return jar;
      return spawnSync(
        'corepack',
        [
          'pnpm',
          'exec',
          'vitest',
          'run',
          '--config',
          'tests/integration/vitest.config.ts',
          ...scriptTestTargets,
          ...reportTo(report),
        ],
        {
          cwd,
          env: scriptTestEnvironment(jar.stdout.toString('utf8')),
          stdio: ['ignore', descriptor, descriptor],
        },
      );
    },
  });
  return { ...execution, report };
}

function touchedReplayTests(tree: string, paths: readonly string[]): readonly string[] {
  const registry = decodeModelRegistry(readFileSync(join(tree, 'formal/models.json'), 'utf8'));
  const models = touchedModels(paths, registry);
  const touched = registry.flatMap((model) =>
    model.replays.flatMap(({ test }) =>
      models.includes(model) || paths.includes(test) ? [test] : [],
    ),
  );
  return [...new Set(touched)];
}

export function runModelReplay({
  cwd,
  evidenceDirectory,
  test,
  report,
}: ModelReplaysInput): ReplayEvidence {
  const log = join(evidenceDirectory, 'model-replays.log');
  const [run] = runTestFiles({ tree: cwd, files: [test], report, log }, pnpmEnvironment());
  if (run === undefined) throw new Error(`Nothing ran ${test}`);
  return { ...shownRun(test, run), report: reportOf(report, 0) };
}

export function runStaticChecks({
  cwd,
  base,
  head,
  evidenceDirectory,
}: StaticChecksInput): SpawnSyncReturns<Buffer> & { readonly log: string } {
  return runLogged({
    log: join(evidenceDirectory, 'static-checks.log'),
    run: (descriptor) =>
      spawnSync(process.execPath, [join(cwd, 'scripts/ci/run-static-checks.ts'), base, head], {
        cwd,
        env: withoutImplicitInstall(),
        stdio: ['ignore', descriptor, descriptor],
      }),
  });
}

export function runFormat({
  cwd,
  evidenceDirectory,
}: StepInput): StepResult & { readonly log: string } {
  return runPackageScripts({ cwd, evidenceDirectory, name: 'format', scripts: ['format'] });
}

export function runLint({
  cwd,
  evidenceDirectory,
}: StepInput): StepResult & { readonly log: string } {
  return runPackageScripts({ cwd, evidenceDirectory, name: 'lint', scripts: ['lint'] });
}

export function runTypeAwareLint({
  cwd,
  evidenceDirectory,
}: StepInput): StepResult & { readonly log: string } {
  return runPackageScripts({
    cwd,
    evidenceDirectory,
    name: 'type-aware-lint',
    scripts: ['build', 'lint:types'],
  });
}

export function runLogErrorNamesCheck({
  cwd,
  evidenceDirectory,
}: StepInput): StepResult & { readonly log: string } {
  return runPackageScripts({
    cwd,
    evidenceDirectory,
    name: 'log-error-names',
    scripts: ['check:log-error-names'],
  });
}

export function runAdvisedCommandsCheck({
  cwd,
  evidenceDirectory,
}: StepInput): StepResult & { readonly log: string } {
  return runPackageScripts({
    cwd,
    evidenceDirectory,
    name: 'advised-commands',
    scripts: ['check:advised-commands'],
  });
}

export function runTypecheck({
  cwd,
  base,
  merged,
  evidenceDirectory,
}: TypecheckInput): SpawnSyncReturns<Buffer> & { readonly log: string } {
  const env = { ...withoutImplicitInstall(), TURBO_SCM_BASE: base, TURBO_SCM_HEAD: merged };
  return runLogged({
    log: join(evidenceDirectory, 'typecheck.log'),
    run: (descriptor) => {
      const options: {
        readonly cwd: string;
        readonly env: NodeJS.ProcessEnv;
        readonly stdio: StdioOptions;
      } = { cwd, env, stdio: ['ignore', 'pipe', descriptor] };
      const scope = selectCiScope({
        event: 'pull_request',
        changed: changedFiles({ base, head: merged }, options),
        packages: packageGraph([], options),
        affectedPackages: packageGraph(['--affected'], options).map((pkg) => pkg.name),
      });
      const [command, ...args] = turboArguments('typecheck', [], { ...scope, base, head: merged });
      writeSync(descriptor, `${command} ${args.join(' ')}\n`);
      return spawnSync(command, args, { cwd, env, stdio: ['ignore', descriptor, descriptor] });
    },
  });
}

export const isPrivilegedOperatorGuide = (path: string): boolean =>
  path === 'README.md' ||
  /^docs\/src\/content\/docs\/(?:index|(?:getting-started|guides)\/.+)\.mdx?$/.test(path);

export const isPlainDocumentPath = (path: string): boolean =>
  !isPrivilegedOperatorGuide(path) &&
  /^docs\/src\/content\/docs\/(?:[^/]+\/)*[^/]+\.md$/.test(path) &&
  !/(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i.test(path);

export function runIntegration({
  cwd,
  evidenceDirectory,
  files,
}: IntegrationInput): SpawnSyncReturns<Buffer> & { readonly log: string } {
  return runLogged({
    log: join(evidenceDirectory, 'integration.log'),
    run: (descriptor) => {
      writeSync(descriptor, `pnpm run test:integration ${files.join(' ')}\n`);
      return spawnSync('corepack', ['pnpm', 'run', 'test:integration', ...files], {
        cwd,
        env: withoutImplicitInstall(),
        stdio: ['ignore', descriptor, descriptor],
      });
    },
  });
}

function gitIn(directory: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function mergeOf({
  cwd,
  base,
  head,
}: {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
}): MergeOutcome {
  if (spawnSync('git', ['merge-base', '--is-ancestor', base, head], { cwd }).status === 0)
    return { kind: 'contained', commit: head };
  const merge = spawnSync('git', ['merge-tree', '--write-tree', '--no-messages', base, head], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (merge.status === 1) return { kind: 'conflict' };
  if (merge.status !== 0) throw new Error('Expected a merge of base and head');
  const commit = gitIn(
    cwd,
    '-c',
    'user.name=verify-change',
    '-c',
    'user.email=verify-change@localhost',
    'commit-tree',
    '--no-gpg-sign',
    '-p',
    base,
    '-p',
    head,
    '-m',
    `Merge ${head} into ${base}`,
    merge.stdout.trim(),
  ).trim();
  return { kind: 'merged', commit };
}

const failureReport = (result: ChangeResult): string =>
  [
    `verify:change failed: ${result.reason}.`,
    ...(result.failure ? [`Cause: ${result.failure}.`] : []),
    failureGuidance[result.reason] ?? 'Read the summary in the evidence directory.',
    'Do not skip or weaken the check: a skipped check is not a pass.',
    ...(result.evidence.summary ? [`Evidence: ${result.evidence.summary}`] : []),
  ].join(' ');

export function verifyChange(options: VerifyChangeOptions): ChangeResult {
  const {
    cwd = process.cwd(),
    base,
    head,
    runner = runFullVerifier,
    scriptTestsRunner = runScriptTests,
    authoredFilesRunner = runAuthoredFilesCheck,
    featureVerificationRunner = runFeatureVerificationCheck,
    installRunner = runMergedInstall,
    modelReplaysRunner = runModelReplay,
    staticChecksRunner = runStaticChecks,
    formatRunner = runFormat,
    lintRunner = runLint,
    typecheckRunner = runTypecheck,
    typeAwareLintRunner = runTypeAwareLint,
    advisedCommandsRunner = runAdvisedCommandsCheck,
    logErrorNamesRunner = runLogErrorNamesCheck,
    integrationRunner = runIntegration,
    fixProofRunner = proveFix,
    evidenceParent: requestedEvidenceParent = process.env.STENDAR_VERIFY_EVIDENCE_DIR ??
      join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'stendar-verifier'),
  } = options;
  let evidenceParent = requestedEvidenceParent;
  const result: ChangeResult = {
    base: null,
    head: null,
    comparison: null,
    merged: null,
    integrationFiles: null,
    fixProof: null,
    reviewFixProof: null,
    status: 'failed',
    reason: 'invalid-comparison',
    evidence: {
      summary: null,
      verifier: null,
      scriptTests: null,
      authoredFiles: null,
      featureVerification: null,
      format: null,
      lint: null,
      typecheck: null,
      typeAwareLint: null,
      advisedCommands: null,
      logErrorNames: null,
      integration: null,
      modelReplays: null,
      staticChecks: null,
      fixProof: null,
    },
  };
  const git = (...args: string[]): string => gitIn(cwd, ...args);
  let scratch: string | null = null;
  try {
    result.reason = 'evidence-unavailable';
    mkdirSync(evidenceParent, { recursive: true });
    evidenceParent = realpathSync(evidenceParent);
    const summaryPath = join(mkdtempSync(join(evidenceParent, 'change-')), 'summary.json');
    result.evidence.summary = summaryPath;
    result.reason = 'invalid-comparison';
    if (typeof base !== 'string' || !base || typeof head !== 'string' || !head)
      throw new Error('Expected base and head');
    result.base = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
    result.head = git('rev-parse', '--verify', '--end-of-options', `${head}^{commit}`).trim();
    const headCommit = result.head;
    const mergeBase = git('merge-base', '--all', result.base, result.head).trim();
    if (!/^[a-f0-9]{40,64}$/.test(mergeBase)) throw new Error('Expected one merge base');
    result.comparison = `${mergeBase}..${headCommit}`;
    const paths = git('diff', '--no-renames', '--name-only', '-z', result.comparison, '--')
      .split('\0')
      .filter(Boolean);
    if (paths.length === 0) throw new Error('Comparison has no changed paths');
    const checkTree = ({
      directory,
      commit,
    }: {
      readonly directory: string;
      readonly commit: string | null;
    }): void => {
      if (gitIn(directory, 'rev-parse', 'HEAD').trim() !== commit)
        throw new Error('HEAD differs from the commit under test');
      if (
        gitIn(
          directory,
          'status',
          '--porcelain=v1',
          '--untracked-files=no',
          '--ignore-submodules=none',
        )
      )
        throw new Error('Tracked checkout is dirty');
      const untracked = gitIn(directory, 'ls-files', '--others', '--exclude-standard', '-z')
        .split('\0')
        .filter(Boolean);
      if (untracked.some((path) => !generatedRoots.some((root) => path.startsWith(root))))
        throw new Error('Untracked authored paths');
    };
    const checkCheckout = (): void => checkTree({ directory: cwd, commit: result.head });
    result.reason = 'checkout-not-clean';
    checkCheckout();
    result.reason = 'feature-verification-unavailable';
    const featureVerification = featureVerificationRunner({
      cwd,
      base: result.base,
      mergeBase,
      head: result.head,
      changedPaths: paths,
    });
    result.evidence.featureVerification = join(
      dirname(result.evidence.summary),
      'feature-verification-report.json',
    );
    writeFileSync(
      result.evidence.featureVerification,
      `${JSON.stringify(featureVerification, null, 2)}\n`,
      { mode: 0o600 },
    );
    result.reason = 'feature-verification-failed';
    if (featureVerification.failures.length)
      throw new Error('Feature change lacks verifier coverage');
    const recordFixProof = (proof: FixProof): void => {
      result.fixProof = proof;
      const report = join(dirname(summaryPath), 'fix-proof-report.json');
      result.evidence.fixProof = report;
      writeFileSync(report, `${JSON.stringify(proof, null, 2)}\n`, { mode: 0o600 });
      result.reason = 'fix-proof-failed';
      if (!provedOrOutOfScope(proof.verdict)) throw new Error(`Fix not proven: ${proof.detail}`);
    };
    result.reason = 'fix-proof-unavailable';
    const fixScope = fixProofScope({
      cwd,
      base: result.base,
      head: result.head,
      comparison: result.comparison,
    });
    if (fixScope.kind !== 'applicable')
      recordFixProof(
        fixProofWithoutRuns({ scope: fixScope, base: result.base, head: result.head }),
      );
    result.reason = 'integration-failed';
    const integration = selectChangeIntegration({
      cwd,
      base: result.base,
      mergeBase,
      head: headCommit,
    });
    const plainDocumentationOnly =
      !integration.selected &&
      paths.every((path) => {
        if (!isPlainDocumentPath(path)) return false;
        return [mergeBase, headCommit].every((commit) => {
          const entry = git('ls-tree', '-z', commit, '--', path);
          return entry === '' || entry.startsWith('100644 blob ');
        });
      });
    const checkAdvisedCommands = (tree: string, evidenceDirectory: string): void => {
      result.reason = 'advised-commands-failed';
      const advisedCommands = advisedCommandsRunner({ cwd: tree, evidenceDirectory });
      result.evidence.advisedCommands = advisedCommands.log ?? null;
      if (advisedCommands.status !== 0 || advisedCommands.error)
        throw new Error('Advised commands check failed');
    };
    if (plainDocumentationOnly) {
      checkAdvisedCommands(cwd, dirname(result.evidence.summary));
      result.reason = 'checkout-not-clean';
      checkCheckout();
      result.status = 'skipped';
      result.reason = 'plain-documentation-only';
    } else {
      const evidenceDirectory = dirname(result.evidence.summary);
      let tree = cwd;
      result.reason = 'merged-tree-unavailable';
      const merge = mergeOf({ cwd, base: result.base, head: result.head });
      if (merge.kind === 'conflict') {
        result.reason = 'merge-conflict';
        throw new Error('Base and head conflict');
      }
      result.merged = merge.commit;
      if (merge.kind === 'merged' || fixScope.kind === 'applicable') {
        const repositoryRoot = realpathSync(git('rev-parse', '--show-toplevel').trim());
        if (`${evidenceDirectory}/`.startsWith(`${repositoryRoot}/`))
          throw new Error('Expected the merged checkout outside the repository');
        removeStaleCheckouts(
          cwd,
          (directory) =>
            (basename(directory) === 'merged' || basename(directory) === 'base') &&
            dirname(dirname(directory)) === evidenceParent &&
            basename(dirname(directory)).startsWith('change-'),
        );
        writeFileSync(join(evidenceDirectory, 'owner'), ownerRecord(), { mode: 0o600 });
      }
      if (merge.kind === 'merged') {
        const checkout = join(evidenceDirectory, 'merged');
        git('worktree', 'add', '--detach', '--quiet', checkout, result.merged);
        scratch = checkout;
        tree = scratch;
        result.reason = 'merged-install-failed';
        const install = installRunner({ cwd: tree, evidenceDirectory });
        if (install.status !== 0 || install.error) throw new Error('Merged install failed');
      }
      let scriptRun: Omit<ReportInput, 'tree' | 'files'> | undefined;
      result.reason = 'script-tests-failed';
      if (touchesRoots(paths, scriptTestTargets)) {
        const scriptTests = scriptTestsRunner({ cwd: tree, evidenceDirectory });
        result.evidence.scriptTests = scriptTests.log ?? null;
        if (scriptTests.status !== 0 || scriptTests.error) throw new Error('Script tests failed');
        const { status, report } = scriptTests;
        if (report !== undefined) scriptRun = { status, report };
      }
      result.reason = 'authored-files-evidence-invalid';
      const authoredFiles = authoredFilesRunner({ cwd: tree, evidenceDirectory });
      result.evidence.authoredFiles = authoredFiles.report ?? null;
      if (authoredFiles.error) throw new Error('Authored-files check output unavailable');
      result.reason = 'authored-files-failed';
      if (authoredFiles.status !== 0) throw new Error('Authored-files check failed');
      result.reason = 'authored-files-evidence-invalid';
      if (!result.evidence.authoredFiles) throw new Error('Expected authored-files evidence path');
      const authoredFilesFailures = fieldOf(
        JSON.parse(readFileSync(result.evidence.authoredFiles, 'utf8')),
        'failures',
      );
      if (!Array.isArray(authoredFilesFailures))
        throw new Error('Expected authored-files scan result');
      result.reason = 'authored-files-failed';
      if (authoredFilesFailures.length) throw new Error('Authored-files check failed');
      result.reason = 'format-failed';
      const format = formatRunner({ cwd: tree, evidenceDirectory });
      result.evidence.format = format.log ?? null;
      if (format.status !== 0 || format.error) throw new Error('Format check failed');
      result.reason = 'lint-failed';
      const lint = lintRunner({ cwd: tree, evidenceDirectory });
      result.evidence.lint = lint.log ?? null;
      if (lint.status !== 0 || lint.error) throw new Error('Lint failed');
      result.reason = 'typecheck-failed';
      const typecheck = typecheckRunner({
        cwd: tree,
        base: result.base,
        merged: result.merged,
        evidenceDirectory,
      });
      result.evidence.typecheck = typecheck.log ?? null;
      if (typecheck.status !== 0 || typecheck.error) throw new Error('Typecheck failed');
      result.reason = 'type-aware-lint-failed';
      const typeAwareLint = typeAwareLintRunner({ cwd: tree, evidenceDirectory });
      result.evidence.typeAwareLint = typeAwareLint.log ?? null;
      if (typeAwareLint.status !== 0 || typeAwareLint.error)
        throw new Error('Type-aware lint failed');
      checkAdvisedCommands(tree, evidenceDirectory);
      result.reason = 'log-error-names-failed';
      const logErrorNames = logErrorNamesRunner({ cwd: tree, evidenceDirectory });
      result.evidence.logErrorNames = logErrorNames.log ?? null;
      if (logErrorNames.status !== 0 || logErrorNames.error)
        throw new Error('Generated daemon log error names check failed');
      result.reason = 'model-replays-failed';
      const landing = git(
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        result.base,
        merge.commit,
        '--',
      );
      const replayTests = touchedReplayTests(tree, [...paths, ...landing.split('\0')]);
      if (replayTests.length > 0) {
        const byScriptTests = (test: string, run: NonNullable<typeof scriptRun>) => ({
          ...shownRun(test, readTestRun({ tree, files: [test], ...run })),
          report: run.report,
        });
        const replays = replayTests.map((test, index) => {
          const earlier = scriptRun === undefined ? null : byScriptTests(test, scriptRun);
          if (earlier?.problem === null) return earlier;
          const report = join(evidenceDirectory, `model-replay-${index}`);
          return modelReplaysRunner({ cwd: tree, evidenceDirectory, test, report });
        });
        result.evidence.modelReplays = replays;
        const failed = replays.find(({ problem }) => problem !== null);
        if (failed) throw new Error(`The replay ${failed.test} is not shown: ${failed.problem}`);
      }
      result.reason = 'static-checks-failed';
      const staticChecks = staticChecksRunner({
        cwd: tree,
        base: result.base,
        head: result.head,
        evidenceDirectory,
      });
      result.evidence.staticChecks = staticChecks.log ?? null;
      if (staticChecks.status !== 0 || staticChecks.error) throw new Error('Static checks failed');
      result.reason = 'integration-failed';
      if (integration.selected) {
        const files = integration.filesIn(
          gitIn(tree, 'ls-files', '-z').split('\0').filter(Boolean),
        );
        result.integrationFiles = files;
        if (files.length === 0)
          throw new Error('A money or exchange path changed and no integration file matched');
        const execution = integrationRunner({
          cwd: tree,
          evidenceDirectory,
          files,
        });
        result.evidence.integration = execution.log ?? null;
        if (execution.status !== 0 || execution.error)
          throw new Error('Selected integration tests failed');
      }
      if (fixScope.kind === 'applicable') {
        result.reason = 'fix-proof-unavailable';
        recordFixProof(
          fixProofRunner({
            cwd,
            tree,
            base: result.base,
            head: result.head,
            merged: result.merged,
            scope: fixScope,
            evidenceDirectory,
          }),
        );
      }
      const existingEvidence = new Set(readdirSync(evidenceParent));
      result.reason = 'verifier-failed';
      const execution = runner({ cwd: tree, evidenceParent });
      const marker = /^VERIFY_STENDAR_EVIDENCE=(.+)$/gm;
      const matches = [...(execution.stdout ?? '').matchAll(marker)];
      const evidenceMarker = matches.length === 1 ? matches[0]?.[1] : undefined;
      if (evidenceMarker !== undefined) result.evidence.verifier = resolve(tree, evidenceMarker);
      writeFileSync(join(evidenceDirectory, 'verifier.stdout.log'), execution.stdout ?? '', {
        mode: 0o600,
      });
      writeFileSync(join(evidenceDirectory, 'verifier.stderr.log'), execution.stderr ?? '', {
        mode: 0o600,
      });
      result.reason = 'checkout-changed';
      checkCheckout();
      if (scratch) checkTree({ directory: scratch, commit: result.merged });
      result.reason = 'verifier-failed';
      if (execution.status !== 0 || execution.error) throw new Error('Full verifier failed');
      result.reason = 'verifier-evidence-invalid';
      if (!result.evidence.verifier) throw new Error('Expected verifier evidence marker');
      const verifierPath = realpathSync(result.evidence.verifier);
      if (
        dirname(verifierPath) !== evidenceParent ||
        existingEvidence.has(verifierPath.slice(evidenceParent.length + 1))
      )
        throw new Error('Expected fresh evidence under the evidence parent');
      const manifest: unknown = JSON.parse(
        readFileSync(join(verifierPath, 'manifest.json'), 'utf8'),
      );
      if (fieldOf(manifest, 'result') !== 'passed')
        throw new Error('Expected passing verifier manifest');
      result.status = 'passed';
      result.reason = 'full-verifier-passed';
    }
  } catch (cause) {
    result.status = 'failed';
    result.failure = cause instanceof Error ? cause.message : String(cause);
  }
  if (scratch) {
    try {
      git('worktree', 'remove', '--force', scratch);
    } catch {
      if (result.status !== 'failed') result.reason = 'merged-cleanup-failed';
      result.status = 'failed';
    }
  }
  if (result.status === 'passed') result.reviewFixProof = reviewFixProof(result.fixProof);
  if (result.evidence.summary) {
    try {
      writeFileSync(result.evidence.summary, `${JSON.stringify(result, null, 2)}\n`, {
        mode: 0o600,
      });
    } catch {
      result.status = 'failed';
      result.reason = 'evidence-unavailable';
      result.reviewFixProof = null;
    }
  }
  return result;
}

const corepackMissing = (): boolean =>
  spawnSync('corepack', ['--version'], { stdio: 'ignore' }).error !== undefined;

export function isVerifyChangeEntrypoint({
  invokedPath,
  module,
}: {
  readonly invokedPath: string | undefined;
  readonly module: Pick<ImportMeta, 'main' | 'url'>;
}): boolean {
  if (!module.main) return false;
  if (!invokedPath || realpathSync(invokedPath) !== realpathSync(fileURLToPath(module.url))) {
    throw new Error('verify:change: could not confirm the CLI entry point');
  }
  return true;
}

const isEntrypoint = isVerifyChangeEntrypoint({
  invokedPath: process.argv[1],
  module: { main: import.meta.main, url: import.meta.url },
});
if (isEntrypoint && corepackMissing()) {
  process.stderr.write(
    'verify:change: corepack is not on PATH. Node 25 and later do not ship it; run node scripts/ci/install-corepack.ts to install the pinned version.\n',
  );
  process.exitCode = 1;
} else if (isEntrypoint) {
  const [base, head, ...extra] = process.argv.slice(2);
  const result = verifyChange({ base: extra.length ? undefined : base, head });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (
    result.reason === 'feature-verification-failed' &&
    result.evidence.featureVerification !== null
  ) {
    const report = Schema.decodeUnknownSync(
      Schema.Struct({ failures: Schema.Array(Schema.Unknown) }),
    )(JSON.parse(readFileSync(result.evidence.featureVerification, 'utf8')));
    process.stderr.write(`${report.failures.join('\n')}\n`);
  }
  if (result.status === 'failed') process.stderr.write(`${failureReport(result)}\n`);
  process.exitCode = result.status === 'failed' ? 1 : 0;
}
