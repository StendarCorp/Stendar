import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Schema } from 'effect';
import { dump } from 'js-yaml';
import { afterEach, assert, vi } from 'vitest';

import { readStaticChecks } from '../ci/run-static-checks.ts';
import { resolveTypeScriptImports } from '../ci/typescript-import-resolver.ts';

export const scratch: string[] = [];

export const evidencePath = (path: string | null): string => {
  assert(path !== null, 'expected an evidence path');
  return path;
};

const summarySchema = Schema.Struct({
  merged: Schema.NullOr(Schema.String),
  evidence: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
export const decodeSummary = (value: unknown) =>
  Schema.decodeUnknownSync(summarySchema, { onExcessProperty: 'preserve' })(value);
export const readSummary = (path: string | null) =>
  decodeSummary(JSON.parse(readFileSync(evidencePath(path), 'utf8')));

export function repository() {
  const root = mkdtempSync(join(tmpdir(), 'verify-change-test-'));
  scratch.push(root);
  const cwd = join(root, 'repository');
  const evidenceParent = join(root, 'evidence');
  mkdirSync(cwd);
  mkdirSync(evidenceParent);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (path: string, value = 'fixture\n') => {
    mkdirSync(join(cwd, path, '..'), { recursive: true });
    writeFileSync(join(cwd, path), value);
  };
  const commit = () => {
    git('add', '-A');
    git(
      '-c',
      'user.name=Stendar',
      '-c',
      'user.email=216351538+StendarCorp@users.noreply.github.com',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      'fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  write('runtime.ts', 'export const version = 1;\n');
  write('formal/models.json', '[]\n');
  write(
    'scripts/security/check-authored-files.ts',
    'export const checkRepositoryAuthoredFiles = () => ({ failures: [], categories: {}, scanned: 0, unsupportedFormats: {} });\n',
  );
  const base = commit();
  return {
    cwd,
    evidenceParent,
    git,
    write,
    commit,
    base,
    installRunner: installRunner(),
    scriptTestsRunner: scriptTestsRunner(),
    modelReplaysRunner: modelReplaysRunner(),
    staticChecksRunner: staticChecksRunner(),
    formatRunner: formatRunner(),
    lintRunner: lintRunner(),
    typecheckRunner: typecheckRunner(),
    typeAwareLintRunner: typeAwareLintRunner(),
    advisedCommandsRunner: advisedCommandsRunner(),
    logErrorNamesRunner: logErrorNamesRunner(),
  };
}

export function stepRunner({ status = 0, onRun = () => {}, log }: StepOptions & { log?: string }) {
  const calls: StepInvocation[] = [];
  const run = (options: StepInvocation) => {
    calls.push(options);
    onRun(options);
    if (!log) return { status };
    const path = join(options.evidenceDirectory, log);
    writeFileSync(path, `${log} fixture\n`);
    return { status, log: path };
  };
  return Object.assign(run, { calls });
}

export function installRunner(options: StepOptions = {}) {
  return stepRunner(options);
}

export function typecheckRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'typecheck.log' });
}

export function scriptTestsRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'script-tests.log' });
}

export function modelReplaysRunner() {
  const calls: string[] = [];
  const run = ({ test, report }: { readonly test: string; readonly report: string }) => {
    calls.push(test);
    return { test, passed: 1, problem: null, report };
  };
  return Object.assign(run, { calls });
}

export function staticChecksRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'static-checks.log' });
}

export function writeStaticChecks(
  repo: Pick<ReturnType<typeof repository>, 'cwd' | 'write'>,
  names: readonly string[],
  trigger = 'pull_request',
) {
  repo.write(
    'scripts/ci/run-static-checks.ts',
    readFileSync(new URL('../ci/run-static-checks.ts', import.meta.url), 'utf8'),
  );
  repo.write(
    'control/src/resources/process-signal.ts',
    readFileSync(join(workspaceRoot, 'control/src/resources/process-signal.ts'), 'utf8'),
  );
  const checks = readStaticChecks(workspaceRoot);
  const chosen = checks.filter((check) => names.includes(check.name));
  const rootScripts = (
    JSON.parse(readFileSync(join(workspaceRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    }
  ).scripts;
  const packagePath = join(repo.cwd, 'package.json');
  const fixturePackage = (
    existsSync(packagePath)
      ? JSON.parse(readFileSync(packagePath, 'utf8'))
      : { name: 'fixture', private: true }
  ) as { scripts?: Record<string, string> };
  const scripts = { ...fixturePackage.scripts };
  for (const check of chosen)
    for (const [, script] of check.run.matchAll(/corepack pnpm (?<script>[\w:-]+)/gu))
      if (script && Object.hasOwn(rootScripts, script)) scripts[script] = rootScripts[script]!;
  repo.write('package.json', `${JSON.stringify({ ...fixturePackage, scripts })}\n`);
  const job = (name: string) => ({
    'runs-on': 'ubuntu-latest',
    'timeout-minutes': 5,
    permissions: {},
    steps: [
      { run: 'true' },
      ...(name === 'pull-request-static' || name === 'pull-request-types'
        ? [{ name: 'Install dependencies', run: 'corepack pnpm install --frozen-lockfile' }]
        : []),
      ...chosen
        .filter((check) => check.job === name)
        .map((check) => ({ name: check.name, run: check.run })),
    ],
  });
  repo.write(
    '.github/workflows/ci.yml',
    dump({
      on: trigger,
      permissions: {},
      jobs: {
        'secret-scan': job('secret-scan'),
        'pull-request-static': job('pull-request-static'),
        'pull-request-types': job('pull-request-types'),
        'pull-request-model': job('pull-request-model'),
      },
    }),
  );
}

export function formatRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'format.log' });
}

export function lintRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'lint.log' });
}

export function typeAwareLintRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'type-aware-lint.log' });
}

export function advisedCommandsRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'advised-commands.log' });
}

export function logErrorNamesRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'log-error-names.log' });
}

type StepInvocation = {
  tests?: readonly string[];
  cwd: string;
  evidenceDirectory: string;
  base?: string;
  head?: string;
  merged?: string;
  files?: string[];
};
type StepOptions = { status?: number | null; onRun?: (options: StepInvocation) => void };

export const { packageManager: workspacePackageManager } = Schema.decodeUnknownSync(
  Schema.Struct({ packageManager: Schema.String }),
)(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));

export function divergedRepository({ headPath = 'runtime.ts', mainPath = 'main.ts' } = {}) {
  const repo = repository();
  repo.git('checkout', '-qb', 'branch');
  repo.write(headPath, 'branch change\n');
  const head = repo.commit();
  repo.git('checkout', '-q', 'main');
  repo.write(mainPath, 'main change\n');
  const main = repo.commit();
  repo.git('checkout', '-q', 'branch');
  return { ...repo, base: main, head, main, start: repo.base };
}

function linkWorkspaceModules({ cwd }: StepInvocation) {
  symlinkSync(join(workspaceRoot, 'node_modules'), join(cwd, 'node_modules'));
  return { status: 0 };
}

export const fixtureRootPackage = (fields: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    name: 'fixture',
    private: true,
    packageManager: workspacePackageManager,
    scripts: {
      build: 'turbo run build',
      format: 'oxfmt --check',
      lint: 'oxlint --quiet',
      'lint:types': 'oxlint --type-aware --quiet',
      'check:advised-commands': 'true',
      'check:log-error-names': 'true',
      'typecheck:repository': 'tsc --noEmit -p tsconfig.json',
    },
    ...fields,
  })}\n`;

export function typescriptRepository(packages = ['lib']) {
  const repo = repository();
  repo.write('package.json', fixtureRootPackage());
  repo.write(
    'tsconfig.json',
    `${JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'nodenext', target: 'es2022' }, include: ['tests'] })}\n`,
  );
  repo.write('tests/fixture.ts', 'export const fixture = true;\n');
  repo.write(
    '.oxfmtrc.json',
    `${JSON.stringify({ singleQuote: true, ignorePatterns: ['**/*.json', '**/*.yaml', 'scripts/**'] })}\n`,
  );
  repo.write(
    '.oxlintrc.json',
    `${JSON.stringify({ rules: { 'no-debugger': 'error', 'typescript/no-floating-promises': 'error' } })}\n`,
  );
  repo.write(
    'pnpm-workspace.yaml',
    `packages:\n${packages.map((name) => `  - ${name}\n`).join('')}verifyDepsBeforeRun: false\n`,
  );
  repo.write(
    'pnpm-lock.yaml',
    `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n${packages.map((name) => `\n  ${name}: {}\n`).join('')}`,
  );
  repo.write(
    'turbo.json',
    `${JSON.stringify({ tasks: { build: {}, typecheck: { cache: false }, '//#typecheck:repository': { cache: false } } })}\n`,
  );
  repo.write('.gitignore', '/node_modules\n.turbo\n');
  for (const name of packages) {
    repo.write(
      `${name}/package.json`,
      `${JSON.stringify({ name, private: true, scripts: { typecheck: 'tsc --noEmit -p .' } })}\n`,
    );
    repo.write(
      `${name}/tsconfig.json`,
      `${JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'nodenext', target: 'es2022' }, include: ['src'] })}\n`,
    );
  }
  repo.write(
    'lib/src/greet.ts',
    'export function greet(name: string): string {\n  return `hello ${name}`;\n}\n',
  );
  symlinkSync(join(workspaceRoot, 'node_modules'), join(repo.cwd, 'node_modules'));
  const base = repo.commit();
  return { ...repo, base, installRunner: linkWorkspaceModules, typecheckRunner: undefined };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

export const workspaceRoot = new URL('../../', import.meta.url).pathname;

export function repositoryImportClosure(entry: string): string[] {
  const files = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const edge of resolveTypeScriptImports({ repoRoot: workspaceRoot, file }))
      if (edge.kind === 'repository') pending.push(edge.resolvedFile);
  }
  return [...files];
}

export function authoredFilesRunner(
  report: unknown,
  {
    status = 0,
    onRun = () => {},
  }: {
    status?: number;
    onRun?: (options: { cwd: string; evidenceDirectory: string }) => void;
  } = {},
) {
  let runs = 0;
  const run = (options: { cwd: string; evidenceDirectory: string }) => {
    const { evidenceDirectory } = options;
    runs += 1;
    onRun(options);
    const path = join(evidenceDirectory, 'authored-files-report.json');
    writeFileSync(path, JSON.stringify(report));
    return { status, stdout: '', report: path };
  };
  return Object.assign(run, { runs: () => runs });
}

export const passingScan = {
  failures: [],
  categories: { authored: 3 },
  scanned: 2,
  unsupportedFormats: {},
};

export function passingRunner(repo: { evidenceParent: string }) {
  return () => {
    const verifier = mkdtempSync(join(repo.evidenceParent, 'verifier-'));
    writeFileSync(join(verifier, 'manifest.json'), JSON.stringify({ result: 'passed' }));
    return { status: 0, stdout: `VERIFY_STENDAR_EVIDENCE=${verifier}\n` };
  };
}
