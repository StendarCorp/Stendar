import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Schema } from 'effect';
import { dump } from 'js-yaml';
import { afterEach, assert, beforeAll, describe, expect, it, vi } from 'vitest';

import { failureGuidance } from '../ci/verify-change-guidance.ts';
import { planChange } from '../ci/review-plan.ts';
import { recordProcess } from '../../control/src/resources/process-signal.ts';
import { readStaticChecks } from '../ci/run-static-checks.ts';
import { resolveTypeScriptImports } from '../ci/typescript-import-resolver.ts';
import type { FixProof, ProveFixInput } from '../ci/prove-fix.ts';
import {
  integrationSelection,
  isVerifyChangeEntrypoint,
  runFormat,
  runTypecheck,
  selectIntegrationFiles,
  verifyChange,
} from '../ci/verify-change.ts';
import { matching } from '../../tests/matchers.js';
import { exitedProcess } from '../../tests/processes.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';

const scratch: string[] = [];

describe('change verification entry point', () => {
  function entrypointFixture() {
    const root = mkdtempSync(join(tmpdir(), 'entrypoint-identity-'));
    scratch.push(root);
    const file = join(root, 'entry');
    writeFileSync(file, 'entry fixture\n');
    return { root, file, module: { main: true, url: pathToFileURL(file).href } };
  }

  it('recognizes the same entry file through a filesystem alias', () => {
    const { root, file, module } = entrypointFixture();
    const alias = join(root, 'alias');
    symlinkSync(file, alias);

    expect(isVerifyChangeEntrypoint({ invokedPath: file, module })).toBe(true);
    expect(isVerifyChangeEntrypoint({ invokedPath: alias, module })).toBe(true);
  });

  it('ignores the invoked path when loaded as an import', () => {
    const { root, file, module } = entrypointFixture();
    const missing = join(root, 'missing');
    const imported = { ...module, main: false };

    expect(isVerifyChangeEntrypoint({ invokedPath: file, module: imported })).toBe(false);
    expect(isVerifyChangeEntrypoint({ invokedPath: missing, module: imported })).toBe(false);
  });

  it('rejects a different file when invoked as main', () => {
    const { root, module } = entrypointFixture();
    const unrelated = join(root, 'unrelated');
    writeFileSync(unrelated, 'unrelated fixture\n');

    expect(() => isVerifyChangeEntrypoint({ invokedPath: unrelated, module })).toThrow(
      'verify:change: could not confirm the CLI entry point',
    );
  });

  it('rejects a missing file when invoked as main', () => {
    const { root, module } = entrypointFixture();
    const missing = join(root, 'missing');

    expect(() => isVerifyChangeEntrypoint({ invokedPath: missing, module })).toThrow('ENOENT');
  });
}, 30_000);

const evidencePath = (path: string | null): string => {
  assert(path !== null, 'expected an evidence path');
  return path;
};

const summarySchema = Schema.Struct({
  merged: Schema.NullOr(Schema.String),
  evidence: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
const decodeSummary = (value: unknown) =>
  Schema.decodeUnknownSync(summarySchema, { onExcessProperty: 'preserve' })(value);
const readSummary = (path: string | null) =>
  decodeSummary(JSON.parse(readFileSync(evidencePath(path), 'utf8')));
const scanSchema = Schema.Struct({
  failures: Schema.Array(Schema.Unknown),
  scanned: Schema.optionalKey(Schema.Number),
});
const readScan = (path: string | null) =>
  Schema.decodeUnknownSync(scanSchema, { onExcessProperty: 'preserve' })(
    JSON.parse(readFileSync(evidencePath(path), 'utf8')),
  );

function repository() {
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
    staticChecksRunner: staticChecksRunner(),
    formatRunner: formatRunner(),
    lintRunner: lintRunner(),
    typecheckRunner: typecheckRunner(),
    typeAwareLintRunner: typeAwareLintRunner(),
    advisedCommandsRunner: advisedCommandsRunner(),
    logErrorNamesRunner: logErrorNamesRunner(),
  };
}

function stepRunner({ status = 0, onRun = () => {}, log }: StepOptions & { log?: string }) {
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

function installRunner(options: StepOptions = {}) {
  return stepRunner(options);
}

function typecheckRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'typecheck.log' });
}

function scriptTestsRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'script-tests.log' });
}

function staticChecksRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'static-checks.log' });
}

function writeStaticChecks(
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
      ...(name === 'pull-request-static'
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
        'pull-request-model': job('pull-request-model'),
      },
    }),
  );
}

function formatRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'format.log' });
}

function lintRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'lint.log' });
}

function typeAwareLintRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'type-aware-lint.log' });
}

function advisedCommandsRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'advised-commands.log' });
}

function logErrorNamesRunner(options: StepOptions = {}) {
  return stepRunner({ ...options, log: 'log-error-names.log' });
}

function recordingStep(calls: string[], name: string) {
  return () => {
    calls.push(name);
    return { status: 0 };
  };
}

type StepInvocation = {
  cwd: string;
  evidenceDirectory: string;
  base?: string;
  head?: string;
  merged?: string;
  files?: string[];
};
type StepOptions = { status?: number | null; onRun?: (options: StepInvocation) => void };

const { packageManager: workspacePackageManager } = Schema.decodeUnknownSync(
  Schema.Struct({ packageManager: Schema.String }),
)(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));

function divergedRepository({ headPath = 'runtime.ts', mainPath = 'main.ts' } = {}) {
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

const fixtureRootPackage = (fields: Record<string, unknown> = {}) =>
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

function typescriptRepository(packages = ['lib']) {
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

const workspaceRoot = new URL('../../', import.meta.url).pathname;

function repositoryImportClosure(entry: string): string[] {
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

const authoredFilesCheckSources = repositoryImportClosure(
  'scripts/security/check-authored-files.ts',
);

function scannerRepository() {
  const repo = repository();
  repo.write('orders.ts', 'export {};\n');
  for (const path of [
    ...authoredFilesCheckSources,
    'scripts/security/authored-files.json',
    '.agents/pstack.json',
  ]) {
    repo.write(path, readFileSync(join(workspaceRoot, path), 'utf8'));
  }
  repo.write('.gitignore', '/node_modules\n');
  symlinkSync(join(workspaceRoot, 'node_modules'), join(repo.cwd, 'node_modules'));
  const commitWithoutOwner = repo.commit;
  const commit = () => {
    repo.git('add', '-A');
    const roots = repo
      .git('ls-files', '-z')
      .split('\0')
      .filter((file) => file && file !== 'orders.ts')
      .map((file) => file.split('/')[0]);
    repo.write(
      'scripts/ci/modules.json',
      JSON.stringify({
        modules: [
          { id: 'orders', roots: ['orders.ts'], moneyPath: true },
          { id: 'fixture', roots: [...new Set(roots)] },
        ],
      }),
    );
    return commitWithoutOwner();
  };
  return { ...repo, commit, commitWithoutOwner, base: commit() };
}

function authoredFilesRunner(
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

const passingScan = {
  failures: [],
  categories: { authored: 3 },
  scanned: 2,
  unsupportedFormats: {},
};

function passingRunner(repo: { evidenceParent: string }) {
  return () => {
    const verifier = mkdtempSync(join(repo.evidenceParent, 'verifier-'));
    writeFileSync(join(verifier, 'manifest.json'), JSON.stringify({ result: 'passed' }));
    return { status: 0, stdout: `VERIFY_STENDAR_EVIDENCE=${verifier}\n` };
  };
}

describe('real verifier setup failure cleanup', () => {
  it('selects the verifier entrypoints and their cold-checkout prerequisites', () => {
    const execution = spawnSync(
      'corepack',
      [
        'pnpm',
        'exec',
        'turbo',
        'run',
        'build',
        '--filter=local-runtime',
        '--filter=@stendar/cli',
        '--filter=@stendar/mcp',
        '--filter=@stendar/verification-venue',
        '--dry=json',
      ],
      {
        cwd: new URL('../../', import.meta.url).pathname,
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    expect(execution.error).toBeUndefined();
    expect(execution.status, execution.stderr).toBe(0);
    const plan = JSON.parse(execution.stdout) as {
      tasks: { taskId: string; dependencies: string[] }[];
    };
    const tasks = new Map(plan.tasks.map((task) => [task.taskId, task.dependencies]));
    for (const task of [
      '@stendar/core#build',
      'local-runtime#build',
      '@stendar/cli#build',
      '@stendar/mcp#build',
      '@stendar/verification-venue#build',
    ]) {
      expect(tasks.has(task), task).toBe(true);
    }
    expect(tasks.get('local-runtime#build')).toContain('@stendar/core#build');
  });

  it('builds verifier entrypoints through the workspace dependency graph', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-stendar build graph '));
    scratch.push(root);
    const temp = join(root, 'private temp');
    const evidenceParent = join(root, 'private evidence');
    const bin = join(root, 'boundary commands');
    const invocations = join(root, 'pnpm-invocations');
    for (const path of [temp, evidenceParent, bin]) mkdirSync(path, { mode: 0o700 });
    writeFileSync(
      join(bin, 'node'),
      '#!/usr/bin/env bash\nprintf "v26.14.0 /fixture/node modules=147\\n"\n',
      { mode: 0o700 },
    );
    writeFileSync(
      join(bin, 'corepack'),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$PNPM_INVOCATIONS"\nexit 72\n',
      { mode: 0o700 },
    );
    const execution = spawnSync(
      'bash',
      ['.agents/skills/verify-stendar/helpers/verify-stendar.sh'],
      {
        cwd: new URL('../../', import.meta.url).pathname,
        encoding: 'utf8',
        timeout: 10000,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          TMPDIR: temp,
          XDG_STATE_HOME: evidenceParent,
          PNPM_INVOCATIONS: invocations,
          CDPATH: new URL('../../', import.meta.url).pathname,
        },
      },
    );
    expect(execution.error).toBeUndefined();
    expect(execution.status).toBe(72);
    expect(readdirSync(evidenceParent)).toEqual(['stendar-verifier']);
    expect(readFileSync(invocations, 'utf8')).toBe(
      'pnpm exec turbo run build --filter=local-runtime --filter=@stendar/cli --filter=@stendar/mcp --filter=@stendar/verification-venue\n',
    );
  });

  it('preserves evidence chmod failure, removes only its scratch, and never builds or starts a daemon', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-stendar setup failure '));
    scratch.push(root);
    const temp = join(root, 'private temp');
    const evidenceParent = join(root, 'private evidence');
    const bin = join(root, 'boundary commands');
    for (const path of [temp, evidenceParent, bin]) mkdirSync(path, { mode: 0o700 });
    const unrelated = join(temp, 'verify-stendar.unrelated');
    mkdirSync(unrelated, { mode: 0o700 });
    writeFileSync(join(unrelated, 'sentinel'), 'preserve other runs\n');
    const commands = join(root, 'unexpected-runtime-command');
    const chmod = execFileSync('bash', ['-c', 'command -v chmod'], { encoding: 'utf8' }).trim();
    writeFileSync(
      join(bin, 'chmod'),
      [
        '#!/usr/bin/env bash',
        'for path in "$@"; do',
        '  if [[ "$path" == "$STENDAR_VERIFY_EVIDENCE_DIR/"* ]]; then',
        '    printf "evidence chmod denied: %s\\n" "$1" >&2',
        '    exit 73',
        '  fi',
        'done',
        'exec "$REAL_CHMOD" "$@"',
      ].join('\n'),
      { mode: 0o700 },
    );
    for (const command of ['node', 'pnpm']) {
      writeFileSync(
        join(bin, command),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$0" >> "$UNEXPECTED_COMMANDS"\nexit 99\n',
        { mode: 0o700 },
      );
    }
    const execution = spawnSync(
      'bash',
      [
        new URL('../../.agents/skills/verify-stendar/helpers/verify-stendar.sh', import.meta.url)
          .pathname,
      ],
      {
        cwd: new URL('../../', import.meta.url).pathname,
        encoding: 'utf8',
        timeout: 10000,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          TMPDIR: temp,
          STENDAR_VERIFY_EVIDENCE_DIR: evidenceParent,
          REAL_CHMOD: chmod,
          UNEXPECTED_COMMANDS: commands,
        },
      },
    );
    expect(execution.error).toBeUndefined();
    expect(execution.status, execution.stderr).toBe(73);
    expect(execution.stderr).toContain('evidence chmod denied: 700');
    expect(existsSync(commands)).toBe(false);
    expect(readdirSync(temp)).toEqual(['verify-stendar.unrelated']);
    expect(readFileSync(join(unrelated, 'sentinel'), 'utf8')).toBe('preserve other runs\n');
    const evidence = readdirSync(evidenceParent);
    expect(evidence).toHaveLength(1);
    const [evidenceName] = evidence;
    assert(evidenceName !== undefined);
    const evidenceRoot = join(evidenceParent, evidenceName);
    expect(execution.stdout).toBe(`VERIFY_STENDAR_EVIDENCE=${evidenceRoot}\n`);
    expect(readdirSync(evidenceRoot)).toEqual([]);
  });
});

describe('change verification binds decisions to a clean committed comparison', () => {
  let pinnedPnpm: SpawnSyncReturns<string>;
  beforeAll(() => {
    pinnedPnpm = spawnSync('corepack', ['install'], { cwd: workspaceRoot, encoding: 'utf8' });
  });

  it('skips only a plain documentation change after its advised commands parse, and retains the resolved comparison', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide/start.md');
    const head = repo.commit();
    let runs = 0;
    const advised = advisedCommandsRunner();
    const result = verifyChange({
      ...repo,
      head,
      advisedCommandsRunner: advised,
      runner: () => {
        runs += 1;
        return { status: 0 };
      },
    });
    expect(result).toMatchObject({
      base: repo.base,
      head,
      comparison: `${repo.base}..${head}`,
      status: 'skipped',
      reason: 'plain-documentation-only',
    });
    expect(runs).toBe(0);
    expect(advised.calls.map(({ cwd }) => cwd)).toEqual([repo.cwd]);
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(result);
  });

  it('fails a change whose generated daemon log error names drifted from their producers', () => {
    const repo = repository();
    repo.write('control/src/resources/log-error-tags.generated.ts');
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      logErrorNamesRunner: logErrorNamesRunner({ status: 1 }),
    });

    expect(result).toMatchObject({ status: 'failed', reason: 'log-error-names-failed' });
    expect(result.evidence.logErrorNames).toMatch(/log-error-names\.log$/u);
  });

  it('fails a plain documentation change whose advised commands do not parse', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide/start.md');
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      advisedCommandsRunner: advisedCommandsRunner({ status: 1 }),
    });

    expect(result).toMatchObject({ status: 'failed', reason: 'advised-commands-failed' });
    expect(result.evidence.advisedCommands).toMatch(/advised-commands\.log$/u);
  });

  it('reports a checkout that changed while a plain documentation change ran its advised commands as not clean', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide/start.md');
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      advisedCommandsRunner: advisedCommandsRunner({
        onRun: ({ cwd }) => writeFileSync(join(cwd, 'docs/src/content/docs/guide/start.md'), 'x\n'),
      }),
    });

    expect(result).toMatchObject({ status: 'failed', reason: 'checkout-not-clean' });
  });

  it('runs the full verifier for every path outside the narrow Markdown allowance', () => {
    for (const path of [
      'docs/src/content/docs/guide.mdx',
      'AGENTS.md',
      '.cursor/rules/check.mdc',
      'package.json',
      'unknown',
      'runtime.ts',
    ]) {
      const repo = repository();
      repo.write(path, path === 'package.json' ? '{ "name": "changed" }\n' : 'changed\n');
      const head = repo.commit();
      let invocation: unknown;
      const result = verifyChange({
        ...repo,
        head,
        runner: (options: unknown) => {
          invocation = options;
          return passingRunner(repo)();
        },
      });
      expect(result.status, path).toBe('passed');
      expect(invocation).toMatchObject({ cwd: repo.cwd });
      expect(result.evidence.verifier).not.toBeNull();
    }
  });

  it('counts a source deletion even when Git would identify a rename into allowed docs', () => {
    const repo = repository();
    repo.write(
      'docs/src/content/docs/renamed.md',
      readFileSync(join(repo.cwd, 'runtime.ts'), 'utf8'),
    );
    repo.git('rm', 'runtime.ts');
    const result = verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) });
    expect(result.status).toBe('passed');
  });

  it('runs the verifier when the only changed path is a deleted source', () => {
    const repo = repository();
    repo.git('rm', 'runtime.ts');
    expect(verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) }).status).toBe(
      'passed',
    );
  });

  it('does not split unusual Git filenames into misleading documentation paths', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide.md\nsource.ts');
    expect(verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) }).status).toBe(
      'passed',
    );
  });

  it('skips deletion of a plain documentation file without dropping the deleted path', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/removed.md');
    const base = repo.commit();
    repo.git('rm', 'docs/src/content/docs/removed.md');
    expect(verifyChange({ ...repo, base, head: repo.commit() }).status).toBe('skipped');
  });

  it('uses the common ancestor instead of changes exclusive to the base branch', () => {
    const repo = repository();
    repo.git('checkout', '-qb', 'base-branch');
    repo.write('runtime.ts', 'base branch only\n');
    const base = repo.commit();
    repo.git('checkout', '-q', 'main');
    repo.write('docs/src/content/docs/head.md');
    const head = repo.commit();
    expect(verifyChange({ ...repo, base, head })).toMatchObject({
      base,
      comparison: `${repo.base}..${head}`,
      status: 'skipped',
    });
  });

  it('rejects invalid refs without running a verifier and retains failure evidence', () => {
    const repo = repository();
    for (const base of ['missing-ref', '--help', '', undefined]) {
      let runs = 0;
      const result = verifyChange({
        ...repo,
        base,
        head: repo.base,
        runner: () => {
          runs += 1;
          return { status: 0 };
        },
      });
      expect(result).toMatchObject({ status: 'failed', reason: 'invalid-comparison' });
      expect(runs).toBe(0);
      expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(
        result,
      );
    }
  });

  it('rejects histories without a common ancestor', () => {
    const repo = repository();
    repo.git('checkout', '--orphan', 'unrelated');
    repo.write('runtime.ts', 'unrelated history\n');
    expect(verifyChange({ ...repo, head: repo.commit() })).toMatchObject({
      status: 'failed',
      reason: 'invalid-comparison',
    });
  });

  it('rejects empty comparisons rather than reporting a runtime pass', () => {
    const repo = repository();
    expect(verifyChange({ ...repo, head: repo.base })).toMatchObject({
      status: 'failed',
      reason: 'invalid-comparison',
    });
  });

  it('rejects a clean checkout of a different commit than head', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/head.md');
    const head = repo.commit();
    repo.git('checkout', '-q', repo.base);
    expect(verifyChange({ ...repo, head })).toMatchObject({
      status: 'failed',
      reason: 'checkout-not-clean',
    });
  });

  it('rejects staged and unstaged tracked edits before a documentation skip', () => {
    for (const staged of [false, true]) {
      const repo = repository();
      repo.write('docs/src/content/docs/head.md');
      const head = repo.commit();
      repo.write('runtime.ts', 'mutable checkout\n');
      if (staged) repo.git('add', 'runtime.ts');
      expect(verifyChange({ ...repo, head })).toMatchObject({
        status: 'failed',
        reason: 'checkout-not-clean',
      });
    }
  });

  it('rejects untracked authored sources before a documentation skip', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/head.md');
    const head = repo.commit();
    repo.write('new-source.ts');
    expect(verifyChange({ ...repo, head })).toMatchObject({
      status: 'failed',
      reason: 'checkout-not-clean',
    });
  });

  it('preserves preexisting generated output covered by the authoritative inventory', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/head.md');
    const head = repo.commit();
    const generated = 'apps/local-runtime/.generated/sentinel.ts';
    repo.write(generated, 'preserve me\n');
    expect(verifyChange({ ...repo, head }).status).toBe('skipped');
    expect(readFileSync(join(repo.cwd, generated), 'utf8')).toBe('preserve me\n');
  });

  it('rejects tracked edits, authored additions, or HEAD changes during verification', () => {
    for (const mutation of ['tracked', 'untracked', 'head']) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      const head = repo.commit();
      const runner = () => {
        if (mutation === 'head') repo.git('checkout', '-q', repo.base);
        else repo.write(mutation === 'tracked' ? 'runtime.ts' : 'new-source.ts', 'mutated\n');
        return passingRunner(repo)();
      };
      expect(verifyChange({ ...repo, head, runner })).toMatchObject({
        status: 'failed',
        reason: 'checkout-changed',
      });
    }
  });

  it('never accepts a passing manifest when the verifier process fails', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const runner = () => ({ ...passingRunner(repo)(), status: 1 });
    const result = verifyChange({ ...repo, head: repo.commit(), runner });
    expect(result).toMatchObject({ status: 'failed', reason: 'verifier-failed' });
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(result);
  });

  it('rejects absent, malformed, or nonpassing verifier manifests', () => {
    for (const manifest of [undefined, '{', '{"result":"failed"}']) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      const runner = () => {
        const path = mkdtempSync(join(repo.evidenceParent, 'verifier-'));
        if (manifest !== undefined) writeFileSync(join(path, 'manifest.json'), manifest);
        return { status: 0, stdout: `VERIFY_STENDAR_EVIDENCE=${path}\n` };
      };
      expect(verifyChange({ ...repo, head: repo.commit(), runner })).toMatchObject({
        status: 'failed',
        reason: 'verifier-evidence-invalid',
      });
    }
  });

  it('rejects a zero exit without exactly one evidence marker', () => {
    for (const stdout of ['', 'VERIFY_STENDAR_EVIDENCE=/tmp/a\nVERIFY_STENDAR_EVIDENCE=/tmp/b\n']) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      expect(
        verifyChange({ ...repo, head: repo.commit(), runner: () => ({ status: 0, stdout }) }),
      ).toMatchObject({ status: 'failed', reason: 'verifier-evidence-invalid' });
    }
  });

  it('does not skip Markdown symlinks that can reference runtime sources', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide.md');
    rmSync(join(repo.cwd, 'docs/src/content/docs/guide.md'));
    symlinkSync('../../../../runtime.ts', join(repo.cwd, 'docs/src/content/docs/guide.md'));
    expect(verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) }).status).toBe(
      'passed',
    );
  });

  it('does not skip instruction files even inside the documentation directory', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/AGENTS.md');
    expect(verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) }).status).toBe(
      'passed',
    );
  });

  it('rejects reused evidence from an earlier verifier run', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const earlier = passingRunner(repo)();
    expect(verifyChange({ ...repo, head: repo.commit(), runner: () => earlier })).toMatchObject({
      status: 'failed',
      reason: 'verifier-evidence-invalid',
    });
  });

  it('forwards an explicit evidence parent to the real helper adapter', () => {
    const repo = repository();
    repo.write(
      '.agents/skills/verify-stendar/helpers/verify-stendar.sh',
      [
        'set -eu',
        'EVIDENCE="$(mktemp -d "$STENDAR_VERIFY_EVIDENCE_DIR/helper-XXXXXXXX")"',
        'printf \'{"result":"passed"}\\n\' > "$EVIDENCE/manifest.json"',
        'printf "VERIFY_STENDAR_EVIDENCE=%s\\n" "$EVIDENCE"',
      ].join('\n'),
    );
    const result = verifyChange({ ...repo, head: repo.commit() });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(result.evidence.verifier).toContain(`${repo.evidenceParent}/helper-`);
  });

  it('runs the real helper adapter in gate mode on the workspace build even when the caller selected the installed build', () => {
    vi.stubEnv('STENDAR_VERIFY_BUILD', 'installed');
    const repo = repository();
    repo.write(
      '.agents/skills/verify-stendar/helpers/verify-stendar.sh',
      [
        'set -eu',
        'EVIDENCE="$(mktemp -d "$STENDAR_VERIFY_EVIDENCE_DIR/helper-XXXXXXXX")"',
        'if [ "$#" -eq 1 ] && [ "$1" = --gate ] && [ "$STENDAR_VERIFY_BUILD" = workspace ]; then RESULT=passed; else RESULT=failed; fi',
        'printf \'{"result":"%s"}\\n\' "$RESULT" > "$EVIDENCE/manifest.json"',
        'printf "VERIFY_STENDAR_EVIDENCE=%s\\n" "$EVIDENCE"',
      ].join('\n'),
    );
    expect(verifyChange({ ...repo, head: repo.commit() })).toMatchObject({
      status: 'passed',
      reason: 'full-verifier-passed',
    });
  });

  it('runs the CLI helper adapter and keeps stdout as one machine JSON result', () => {
    expect(
      pinnedPnpm.status,
      `${pinnedPnpm.error ?? ''}\n${pinnedPnpm.stdout}\n${pinnedPnpm.stderr}`,
    ).toBe(0);
    const repo = typescriptRepository();
    for (const file of [
      'scripts/security/check-workflow-hardening.ts',
      ...repositoryImportClosure('scripts/security/workflow-script-inventory.ts'),
      'scripts/security/policy-root.json',
    ]) {
      repo.write(file, readFileSync(join(workspaceRoot, file), 'utf8'));
    }
    writeStaticChecks(repo, ['Check workflow hardening']);
    const base = repo.commit();
    repo.write(
      '.agents/skills/verify-stendar/helpers/verify-stendar.sh',
      [
        'set -eu',
        'EVIDENCE="$(mktemp -d "$STENDAR_VERIFY_EVIDENCE_DIR/helper-XXXXXXXX")"',
        'printf \'{"result":"passed"}\\n\' > "$EVIDENCE/manifest.json"',
        'printf "helper output\\nVERIFY_STENDAR_EVIDENCE=%s\\n" "$EVIDENCE"',
      ].join('\n'),
    );
    repo.write(
      'lib/package.json',
      `${JSON.stringify({ name: 'lib', private: true, scripts: { typecheck: "printf 'typecheck %s\\n' ran" } })}\n`,
    );
    const head = repo.commit();
    const execution = spawnSync(
      process.execPath,
      [new URL('../ci/verify-change.ts', import.meta.url).pathname, base, head],
      {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          COREPACK_HOME: process.env.COREPACK_HOME,
          XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
          XDG_STATE_HOME: process.env.XDG_STATE_HOME,
          XDG_DATA_HOME: process.env.XDG_DATA_HOME,
          TURBO_TELEMETRY_DISABLED: '1',
          STENDAR_VERIFY_EVIDENCE_DIR: repo.evidenceParent,
        },
      },
    );
    expect(execution.status, `${execution.stdout}\n${execution.stderr}`).toBe(0);
    const result = decodeSummary(JSON.parse(execution.stdout));
    expect(result).toMatchObject({
      base: base,
      head,
      status: 'passed',
      reason: 'full-verifier-passed',
    });
    expect(readFileSync(evidencePath(result.evidence.typecheck ?? null), 'utf8')).toContain(
      'typecheck ran',
    );
  });
}, 30_000);

describe('change verification typechecks the merge of the base and the head', () => {
  it('fails the typecheck when main changed a signature that the branch still calls the old way, and passes against the commit the branch started from', () => {
    const repo = typescriptRepository();
    repo.git('checkout', '-qb', 'branch');
    repo.write(
      'lib/src/caller.ts',
      "import { greet } from './greet.js';\nexport const message: string = greet('agent');\n",
    );
    const head = repo.commit();
    repo.git('checkout', '-q', 'main');
    repo.write(
      'lib/src/greet.ts',
      'export function greet(name: string, greeting: string): string | null {\n  return name ? `${greeting} ${name}` : null;\n}\n',
    );
    const main = repo.commit();
    expect(
      verifyChange({ ...repo, base: repo.base, head: main, runner: passingRunner(repo) }),
    ).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    repo.git('checkout', '-q', 'branch');
    expect(
      verifyChange({ ...repo, base: repo.base, head, runner: passingRunner(repo) }),
    ).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });

    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      base: main,
      head,
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });

    expect(result).toMatchObject({
      base: main,
      head,
      status: 'failed',
      reason: 'typecheck-failed',
    });
    expect(verifierRuns).toBe(0);
    const log = readFileSync(evidencePath(result.evidence.typecheck), 'utf8');
    expect(log).toContain('src/caller.ts');
    expect(log).toContain('TS2554');
  }, 120_000);

  it('verifies the checkout in place and records the head as the merged commit when the head already contains the base', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const head = repo.commit();
    const install = installRunner();
    const typecheck = typecheckRunner();
    let verifierCwd: unknown;
    const result = verifyChange({
      ...repo,
      head,
      installRunner: install,
      typecheckRunner: typecheck,
      runner: (options: { cwd: string }) => {
        verifierCwd = options.cwd;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({
      base: repo.base,
      head,
      merged: head,
      status: 'passed',
      reason: 'full-verifier-passed',
    });
    expect(install.calls).toEqual([]);
    expect(typecheck.calls).toEqual([
      {
        cwd: repo.cwd,
        base: repo.base,
        merged: head,
        evidenceDirectory: dirname(evidencePath(result.evidence.summary)),
      },
    ]);
    expect(verifierCwd).toBe(repo.cwd);
  });

  it('fails a textual conflict between the base and the head before any check runs and still writes the summary', () => {
    const repo = divergedRepository({ mainPath: 'runtime.ts' });
    const calls: string[] = [];
    const result = verifyChange({
      ...repo,
      installRunner: recordingStep(calls, 'install'),
      authoredFilesRunner: recordingStep(calls, 'authored-files'),
      formatRunner: recordingStep(calls, 'format'),
      lintRunner: recordingStep(calls, 'lint'),
      typecheckRunner: recordingStep(calls, 'typecheck'),
      typeAwareLintRunner: recordingStep(calls, 'type-aware-lint'),
      runner: recordingStep(calls, 'full-verifier'),
    });
    expect(result).toMatchObject({
      base: repo.main,
      head: repo.head,
      merged: null,
      status: 'failed',
      reason: 'merge-conflict',
    });
    expect(calls).toEqual([]);
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.summary), 'utf8'))).toEqual(result);
  });

  it('runs every check in one checkout of the merge of the base and the head, never in the caller checkout', () => {
    const repo = divergedRepository();
    const seen: { name: string; cwd: string; commit: string; parents: string; runtime: string }[] =
      [];
    const observe = (name: string, cwd: string) => {
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      seen.push({
        name,
        cwd,
        commit: git('rev-parse', 'HEAD'),
        parents: git('rev-parse', 'HEAD^1', 'HEAD^2'),
        runtime:
          readFileSync(join(cwd, 'runtime.ts'), 'utf8') +
          readFileSync(join(cwd, 'main.ts'), 'utf8'),
      });
    };
    const staticChecks = staticChecksRunner({
      onRun: ({ cwd }) => observe('static-checks', cwd),
    });
    const result = verifyChange({
      ...repo,
      installRunner: installRunner({ onRun: ({ cwd }) => observe('install', cwd) }),
      authoredFilesRunner: authoredFilesRunner(passingScan, {
        onRun: ({ cwd }) => observe('authored-files', cwd),
      }),
      formatRunner: formatRunner({ onRun: ({ cwd }) => observe('format', cwd) }),
      lintRunner: lintRunner({ onRun: ({ cwd }) => observe('lint', cwd) }),
      typecheckRunner: typecheckRunner({ onRun: ({ cwd }) => observe('typecheck', cwd) }),
      typeAwareLintRunner: typeAwareLintRunner({
        onRun: ({ cwd }) => observe('type-aware-lint', cwd),
      }),
      advisedCommandsRunner: advisedCommandsRunner({
        onRun: ({ cwd }) => observe('advised-commands', cwd),
      }),
      logErrorNamesRunner: logErrorNamesRunner({
        onRun: ({ cwd }) => observe('log-error-names', cwd),
      }),
      staticChecksRunner: staticChecks,
      runner: ({ cwd }: { cwd: string }) => {
        observe('full-verifier', cwd);
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(seen.map(({ name }) => name)).toEqual([
      'install',
      'authored-files',
      'format',
      'lint',
      'typecheck',
      'type-aware-lint',
      'advised-commands',
      'log-error-names',
      'static-checks',
      'full-verifier',
    ]);
    const [firstCheck] = seen;
    assert(firstCheck !== undefined);
    for (const check of seen) {
      expect(check, check.name).toEqual({
        name: check.name,
        cwd: firstCheck.cwd,
        commit: result.merged,
        parents: `${repo.main}\n${repo.head}`,
        runtime: 'branch change\nmain change\n',
      });
    }
    expect(firstCheck.cwd).not.toBe(repo.cwd);
    expect(staticChecks.calls).toMatchObject([{ base: result.base, head: result.head }]);
  });
  it('skips a plain documentation change without building a merged tree even when main has moved', () => {
    const repo = divergedRepository({ headPath: 'docs/src/content/docs/guide.md' });
    const install = installRunner();
    const typecheck = typecheckRunner();
    const worktrees = repo.git('worktree', 'list', '--porcelain');
    const result = verifyChange({ ...repo, installRunner: install, typecheckRunner: typecheck });
    expect(result).toMatchObject({
      base: repo.main,
      head: repo.head,
      merged: null,
      status: 'skipped',
      reason: 'plain-documentation-only',
    });
    expect(install.calls).toEqual([]);
    expect(typecheck.calls).toEqual([]);
    expect(repo.git('worktree', 'list', '--porcelain')).toBe(worktrees);
    expect(readdirSync(dirname(evidencePath(result.evidence.summary))).sort()).toEqual([
      'advised-commands.log',
      'feature-verification-report.json',
      'fix-proof-report.json',
      'summary.json',
    ]);
  });

  it('leaves no new branch, ref, or worktree and removes the merged checkout after a pass, a failure, and a conflict', () => {
    for (const outcome of ['passed', 'typecheck-failed', 'merge-conflict']) {
      const repo = divergedRepository({
        mainPath: outcome === 'merge-conflict' ? 'runtime.ts' : 'main.ts',
      });
      const refs = repo.git('for-each-ref');
      const worktrees = repo.git('worktree', 'list', '--porcelain');
      const checkouts: string[] = [];
      const result = verifyChange({
        ...repo,
        installRunner: installRunner({
          onRun: ({ cwd }) => {
            checkouts.push(cwd);
          },
        }),
        typecheckRunner: typecheckRunner({ status: outcome === 'typecheck-failed' ? 1 : 0 }),
        runner: passingRunner(repo),
      });
      expect(result, outcome).toMatchObject({
        status: outcome === 'passed' ? 'passed' : 'failed',
        reason: outcome === 'passed' ? 'full-verifier-passed' : outcome,
      });
      expect(checkouts, outcome).toHaveLength(outcome === 'merge-conflict' ? 0 : 1);
      for (const checkout of checkouts) expect(existsSync(checkout), outcome).toBe(false);
      expect(readdirSync(dirname(evidencePath(result.evidence.summary))), outcome).not.toContain(
        'merged',
      );
      expect(repo.git('for-each-ref'), outcome).toBe(refs);
      expect(repo.git('worktree', 'list', '--porcelain'), outcome).toBe(worktrees);
    }
  });

  it('removes a merged checkout that a killed run left behind and keeps one it cannot prove is its own and dead', async () => {
    const repo = divergedRepository();
    const { pid: dead, startTime: deadStart } = await exitedProcess();
    const space = readlinkSync('/proc/self/ns/pid');
    const leftover = (owner: object, ...lock: string[]) => {
      const evidence = mkdtempSync(join(repo.evidenceParent, 'change-'));
      writeFileSync(join(evidence, 'owner'), JSON.stringify(owner));
      repo.git(
        'worktree',
        'add',
        ...lock,
        '--detach',
        '--quiet',
        join(evidence, 'merged'),
        repo.main,
      );
      return realpathSync(join(evidence, 'merged'));
    };
    const liveStart = recordProcess(process.pid)?.startTime;
    const killed = [
      leftover({ pid: dead, startTime: deadStart, host: hostname(), space }),
      leftover({ pid: dead, startTime: deadStart, host: hostname(), space }, '--lock'),
    ];
    const kept = [
      leftover({ pid: process.pid, startTime: liveStart, host: hostname(), space }),
      leftover({ pid: dead, startTime: deadStart, host: hostname(), space: 'pid:[1]' }),
    ];

    const result = verifyChange({ ...repo, runner: passingRunner(repo) });

    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    const listed = repo.git('worktree', 'list', '--porcelain');
    for (const checkout of killed) {
      expect(existsSync(checkout)).toBe(false);
      expect(listed).not.toContain(checkout);
    }
    for (const checkout of kept) expect(listed).toContain(checkout);
  });

  it('never modifies the caller checkout while verifying a merged checkout', () => {
    const repo = divergedRepository();
    const result = verifyChange({ ...repo, runner: passingRunner(repo) });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(repo.git('rev-parse', 'HEAD')).toBe(repo.head);
    expect(repo.git('status', '--porcelain=v1', '--untracked-files=all', '--ignored')).toBe('');
    expect(readFileSync(join(repo.cwd, 'runtime.ts'), 'utf8')).toBe('branch change\n');
    expect(existsSync(join(repo.cwd, 'main.ts'))).toBe(false);
  });

  it('fails when the caller checkout changes while a merged checkout is verified', () => {
    for (const mutation of ['tracked', 'untracked', 'head']) {
      const repo = divergedRepository();
      const runner = () => {
        if (mutation === 'head') repo.git('checkout', '-q', repo.main);
        else repo.write(mutation === 'tracked' ? 'runtime.ts' : 'new-source.ts', 'mutated\n');
        return passingRunner(repo)();
      };
      expect(verifyChange({ ...repo, runner }), mutation).toMatchObject({
        status: 'failed',
        reason: 'checkout-changed',
      });
    }
  });

  it('fails when the merged checkout changes during verification', () => {
    for (const mutation of ['tracked', 'untracked', 'head']) {
      const repo = divergedRepository();
      const runner = ({ cwd }: { cwd: string }) => {
        if (mutation === 'head') execFileSync('git', ['checkout', '-q', repo.head], { cwd });
        else
          writeFileSync(join(cwd, mutation === 'tracked' ? 'runtime.ts' : 'new-source.ts'), 'x\n');
        return passingRunner(repo)();
      };
      expect(verifyChange({ ...repo, runner }), mutation).toMatchObject({
        status: 'failed',
        reason: 'checkout-changed',
      });
    }
  });

  it('records the base, the head, the comparison, the merge commit of both, and the typecheck log in the summary', () => {
    const repo = divergedRepository();
    const result = verifyChange({ ...repo, runner: passingRunner(repo) });
    const summary = readSummary(result.evidence.summary);
    expect(summary).toEqual(result);
    expect(summary).toMatchObject({
      base: repo.main,
      head: repo.head,
      comparison: `${repo.start}..${repo.head}`,
      status: 'passed',
      evidence: {
        typecheck: join(dirname(evidencePath(result.evidence.summary)), 'typecheck.log'),
      },
    });
    expect(repo.git('rev-parse', `${summary.merged}^1`, `${summary.merged}^2`)).toBe(
      `${repo.main}\n${repo.head}`,
    );
    expect(repo.git('show', `${summary.merged}:main.ts`)).toBe('main change');
    expect(repo.git('show', `${summary.merged}:runtime.ts`)).toBe('branch change');
  });

  it('fails with the install reason before any check when the merged lockfile is out of date', () => {
    const repo = divergedRepository();
    repo.git('checkout', '-q', 'main');
    repo.write(
      'package.json',
      `${JSON.stringify({ name: 'fixture', private: true, packageManager: workspacePackageManager, dependencies: { 'left-pad': '1.3.0' } })}\n`,
    );
    repo.write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n");
    const main = repo.commit();
    repo.git('checkout', '-q', 'branch');
    const checks: string[] = [];
    const result = verifyChange({
      ...repo,
      base: main,
      installRunner: undefined,
      authoredFilesRunner: recordingStep(checks, 'authored-files'),
      formatRunner: recordingStep(checks, 'format'),
      lintRunner: recordingStep(checks, 'lint'),
      typecheckRunner: recordingStep(checks, 'typecheck'),
      typeAwareLintRunner: recordingStep(checks, 'type-aware-lint'),
      runner: recordingStep(checks, 'full-verifier'),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'merged-install-failed' });
    expect(checks).toEqual([]);
    expect(
      readFileSync(join(dirname(evidencePath(result.evidence.summary)), 'install.log'), 'utf8'),
    ).toContain('ERR_PNPM_OUTDATED_LOCKFILE');
  }, 60_000);

  it('fails with the install reason when the install cannot start or ends without an exit code', () => {
    const outcomes = [
      () => {
        throw new Error('spawnSync pnpm ENOENT');
      },
      () => ({ status: null, error: new Error('spawnSync pnpm ENOENT') }),
      () => ({ status: null, signal: 'SIGKILL' }),
    ];
    for (const [index, install] of outcomes.entries()) {
      const repo = divergedRepository();
      const typecheck = typecheckRunner();
      expect(
        verifyChange({ ...repo, installRunner: install, typecheckRunner: typecheck }),
        `case ${index}`,
      ).toMatchObject({ status: 'failed', reason: 'merged-install-failed' });
      expect(typecheck.calls).toEqual([]);
    }
  });

  it('fails with the typecheck reason without starting the full verifier when the typecheck fails, cannot start, or is killed', () => {
    const outcomes = [
      typecheckRunner({ status: 2 }),
      typecheckRunner({ status: null }),
      () => {
        throw new Error('spawnSync pnpm ENOENT');
      },
      () => ({ status: null, error: new Error('spawnSync pnpm ENOBUFS') }),
    ];
    for (const [index, typecheck] of outcomes.entries()) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      let verifierRuns = 0;
      expect(
        verifyChange({
          ...repo,
          head: repo.commit(),
          typecheckRunner: typecheck,
          runner: () => {
            verifierRuns += 1;
            return passingRunner(repo)();
          },
        }),
        `case ${index}`,
      ).toMatchObject({ status: 'failed', reason: 'typecheck-failed' });
      expect(verifierRuns).toBe(0);
    }
  });

  it('typechecks every package when the change touches a path outside every package', () => {
    const repo = typescriptRepository(['lib', 'other']);
    repo.write('other/src/broken.ts', "export const count: number = 'many';\n");
    const base = repo.commit();
    repo.write('package.json', fixtureRootPackage({ description: 'changed' }));
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'typecheck-failed' });
    expect(readFileSync(evidencePath(result.evidence.typecheck), 'utf8')).toContain(
      'src/broken.ts',
    );
  }, 60_000);

  it('typechecks only the affected packages when the change stays inside a package', () => {
    const repo = typescriptRepository(['lib', 'other']);
    repo.write('other/src/broken.ts', "export const count: number = 'many';\n");
    const base = repo.commit();
    repo.write('lib/src/extra.ts', 'export const extra = 1;\n');
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(readFileSync(evidencePath(result.evidence.typecheck), 'utf8')).toContain(
      `pnpm turbo typecheck typecheck:repository --filter=...[${result.base}...${result.merged}]\n`,
    );
  }, 60_000);

  it('fails the typecheck when a change adds a type error to a repository test file outside every package', () => {
    const repo = typescriptRepository(['lib']);
    repo.write('tests/fixture.ts', "export const fixture: boolean = 'yes';\n");
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'typecheck-failed' });
    expect(readFileSync(evidencePath(result.evidence.typecheck), 'utf8')).toContain(
      'tests/fixture.ts',
    );
  }, 60_000);

  it('refuses to build the merged checkout inside the repository when the evidence directory is inside it', () => {
    const repo = divergedRepository();
    repo.write('.gitignore', '/evidence/\n');
    const head = repo.commit();
    const evidenceParent = join(repo.cwd, 'evidence');
    const install = installRunner();
    const worktrees = repo.git('worktree', 'list', '--porcelain');
    const result = verifyChange({
      ...repo,
      head,
      evidenceParent,
      installRunner: install,
      runner: passingRunner({ evidenceParent }),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'merged-tree-unavailable' });
    expect(install.calls).toEqual([]);
    expect(repo.git('worktree', 'list', '--porcelain')).toBe(worktrees);
  });

  it('keeps the earlier failure reason when the merged checkout also cannot be removed', () => {
    const repo = divergedRepository();
    const result = verifyChange({
      ...repo,
      typecheckRunner: typecheckRunner({
        status: 1,
        onRun: ({ cwd }) => {
          execFileSync('git', ['worktree', 'lock', cwd], { cwd });
        },
      }),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'typecheck-failed' });
  });

  it('fails when the merged checkout cannot be removed after the run', () => {
    const repo = divergedRepository();
    const runner = ({ cwd }: { cwd: string }) => {
      execFileSync('git', ['worktree', 'lock', cwd], { cwd });
      return passingRunner(repo)();
    };
    expect(verifyChange({ ...repo, runner })).toMatchObject({
      status: 'failed',
      reason: 'merged-cleanup-failed',
    });
  });
}, 30_000);

function cleanTypescriptChange() {
  const repo = typescriptRepository();
  repo.write(
    'lib/src/caller.ts',
    "import { greet } from './greet.js';\n\nexport const message: string = greet('agent');\n",
  );
  return { ...repo, head: repo.commit() };
}

describe('change verification checks formatting and lint on the merged tree', () => {
  const realFormatAndLint = {
    formatRunner: undefined,
    lintRunner: undefined,
    typeAwareLintRunner: undefined,
  };

  it.each([
    ['format', runFormat],
    ['typecheck', runTypecheck],
  ])(
    'runs the %s step without letting pnpm install through a linked node_modules, whatever command started the run',
    (_step, run) => {
      vi.stubEnv('pnpm_config_verify_deps_before_run', undefined);
      const repo = repository();
      const linkedModules = mkdtempSync(join(repo.evidenceParent, 'workspace-modules-'));
      writeFileSync(join(linkedModules, 'kept'), 'workspace\n');
      symlinkSync(linkedModules, join(repo.cwd, 'node_modules'));
      repo.write('.gitignore', 'node_modules\n');
      repo.write(
        'local-dep/package.json',
        `${JSON.stringify({ name: 'local-dep', version: '1.0.0' })}\n`,
      );
      repo.write(
        'package.json',
        fixtureRootPackage({
          scripts: { format: 'node --version' },
          dependencies: { 'local-dep': 'file:./local-dep' },
        }),
      );
      const base = repo.commit();
      const evidenceDirectory = mkdtempSync(join(repo.evidenceParent, 'step-'));

      try {
        run({ cwd: repo.cwd, base, merged: base, evidenceDirectory });
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }

      expect(readdirSync(linkedModules)).toEqual(['kept']);
    },
  );

  it('runs format and lint before the typecheck, then the type-aware lint, then the static checks, then the full verifier', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const order: string[] = [];
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      formatRunner: formatRunner({
        onRun: () => {
          order.push('format');
        },
      }),
      lintRunner: lintRunner({
        onRun: () => {
          order.push('lint');
        },
      }),
      typecheckRunner: typecheckRunner({
        onRun: () => {
          order.push('typecheck');
        },
      }),
      typeAwareLintRunner: typeAwareLintRunner({
        onRun: () => {
          order.push('type-aware-lint');
        },
      }),
      advisedCommandsRunner: advisedCommandsRunner({
        onRun: () => {
          order.push('advised-commands');
        },
      }),
      logErrorNamesRunner: logErrorNamesRunner({
        onRun: () => {
          order.push('log-error-names');
        },
      }),
      staticChecksRunner: staticChecksRunner({
        onRun: () => {
          order.push('static-checks');
        },
      }),
      runner: () => {
        order.push('full-verifier');
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(order).toEqual([
      'format',
      'lint',
      'typecheck',
      'type-aware-lint',
      'advised-commands',
      'log-error-names',
      'static-checks',
      'full-verifier',
    ]);
    const evidenceDirectory = dirname(evidencePath(result.evidence.summary));
    expect(readSummary(result.evidence.summary).evidence).toMatchObject({
      format: join(evidenceDirectory, 'format.log'),
      lint: join(evidenceDirectory, 'lint.log'),
      typecheck: join(evidenceDirectory, 'typecheck.log'),
      typeAwareLint: join(evidenceDirectory, 'type-aware-lint.log'),
      advisedCommands: join(evidenceDirectory, 'advised-commands.log'),
      logErrorNames: join(evidenceDirectory, 'log-error-names.log'),
      staticChecks: join(evidenceDirectory, 'static-checks.log'),
    });
  });

  it('stops at the first failing check with its own reason and runs no later check', () => {
    const steps = [
      'format',
      'lint',
      'typecheck',
      'type-aware-lint',
      'advised-commands',
      'static-checks',
    ] as const;
    for (const failing of steps) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      const order: string[] = [];
      const step = (name: (typeof steps)[number], make: typeof formatRunner) =>
        make({
          status: name === failing ? 1 : 0,
          onRun: () => {
            order.push(name);
          },
        });
      const result = verifyChange({
        ...repo,
        head: repo.commit(),
        formatRunner: step('format', formatRunner),
        lintRunner: step('lint', lintRunner),
        typecheckRunner: step('typecheck', typecheckRunner),
        typeAwareLintRunner: step('type-aware-lint', typeAwareLintRunner),
        advisedCommandsRunner: step('advised-commands', advisedCommandsRunner),
        staticChecksRunner: step('static-checks', staticChecksRunner),
        runner: () => {
          order.push('full-verifier');
          return passingRunner(repo)();
        },
      });
      expect(result, failing).toMatchObject({ status: 'failed', reason: `${failing}-failed` });
      expect(order, failing).toEqual(steps.slice(0, steps.indexOf(failing) + 1));
    }
  });

  it('fails a change whose workflow breaks a hardening rule and names the rule and the check in the static checks log', () => {
    const repo = repository();
    repo.write('.gitignore', '/node_modules\n');
    symlinkSync(join(workspaceRoot, 'node_modules'), join(repo.cwd, 'node_modules'));
    repo.write(
      'scripts/security/check-workflow-hardening.ts',
      readFileSync(new URL('./check-workflow-hardening.ts', import.meta.url), 'utf8'),
    );
    repo.write(
      'scripts/security/yaml-config.ts',
      readFileSync(new URL('./yaml-config.ts', import.meta.url), 'utf8'),
    );
    writeStaticChecks(repo, ['Check workflow hardening'], 'pull_request_target');
    const verified: string[] = [];
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      staticChecksRunner: undefined,
      runner: () => {
        verified.push('full-verifier');
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'static-checks-failed' });
    expect(verified).toEqual([]);
    const log = readFileSync(evidencePath(result.evidence.staticChecks), 'utf8');
    expect(log).toContain('.github/workflows/ci.yml runs on pull_request_target');
    expect(log).toContain('static checks failed: Check workflow hardening');
  });

  it('fails a change that adds an unclassified top-level directory and names it in the static checks log', () => {
    const repo = repository();
    repo.write('.gitignore', '/node_modules\n');
    symlinkSync(join(workspaceRoot, 'node_modules'), join(repo.cwd, 'node_modules'));
    repo.write('pnpm-workspace.yaml', 'packages:\n');
    repo.write(
      'scripts/open-source/check-readiness-classifications.ts',
      readFileSync(
        new URL('../open-source/check-readiness-classifications.ts', import.meta.url),
        'utf8',
      ),
    );
    repo.write(
      'scripts/open-source/readiness-classifications.json',
      `${JSON.stringify(
        [
          '.github',
          '.github/workflows/ci.yml',
          '.gitignore',
          'pnpm-workspace.yaml',
          'redesign-manifest.json',
          'runtime.ts',
          'scripts',
        ].map((path) => ({
          path,
          classification: 'public',
          reason: 'fixture',
        })),
      )}\n`,
    );
    writeStaticChecks(repo, ['Check open-source readiness classifications']);
    const base = repo.commit();
    repo.write('tooling-new/run.mjs', 'export {};\n');
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      staticChecksRunner: undefined,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'static-checks-failed' });
    expect(readFileSync(evidencePath(result.evidence.staticChecks), 'utf8')).toContain(
      'Unclassified repo surface: tooling-new',
    );
  });

  it('fails a change that breaks formatting and names the misformatted file in the format log', () => {
    const repo = typescriptRepository();
    repo.write('lib/src/loose.ts', 'export const loose = {a:1};\n');
    const typecheck = typecheckRunner();
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      head: repo.commit(),
      typecheckRunner: typecheck,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'format-failed' });
    expect(typecheck.calls).toEqual([]);
    expect(readFileSync(evidencePath(result.evidence.format), 'utf8')).toContain(
      'lib/src/loose.ts',
    );
  }, 60_000);

  it('fails a change that breaks a lint rule and names the rule in the lint log', () => {
    const repo = typescriptRepository();
    repo.write('lib/src/pause.ts', 'export function pause(): void {\n  debugger;\n}\n');
    const typecheck = typecheckRunner();
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      head: repo.commit(),
      typecheckRunner: typecheck,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'lint-failed' });
    expect(typecheck.calls).toEqual([]);
    const log = readFileSync(evidencePath(result.evidence.lint), 'utf8');
    expect(log).toContain('lib/src/pause.ts');
    expect(log).toContain('no-debugger');
  }, 60_000);

  it('runs the root advised-commands script after the type-aware lint and fails the change when it fails', () => {
    const repo = typescriptRepository();
    repo.write(
      'package.json',
      fixtureRootPackage({
        scripts: {
          build: 'turbo run build',
          format: 'oxfmt --check',
          lint: 'oxlint --quiet',
          'lint:types': 'oxlint --type-aware --quiet',
          'check:advised-commands': 'echo advised-commands-ran && exit 4',
          'typecheck:repository': 'tsc --noEmit -p tsconfig.json',
        },
      }),
    );
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      advisedCommandsRunner: undefined,
      head: repo.commit(),
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'advised-commands-failed' });
    expect(verifierRuns).toBe(0);
    expect(readFileSync(evidencePath(result.evidence.advisedCommands), 'utf8')).toContain(
      'advised-commands-ran',
    );
  }, 120_000);

  it('fails a change that breaks a type-aware lint rule and names the rule in the type-aware lint log', () => {
    const repo = typescriptRepository();
    repo.write(
      'lib/src/later.ts',
      'export async function later(): Promise<void> {}\n\nexport function start(): void {\n  later();\n}\n',
    );
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      head: repo.commit(),
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'type-aware-lint-failed' });
    expect(verifierRuns).toBe(0);
    const log = readFileSync(evidencePath(result.evidence.typeAwareLint), 'utf8');
    expect(log).toContain('lib/src/later.ts');
    expect(log).toContain('no-floating-promises');
  }, 120_000);

  it('passes a clean change through format, lint, the workspace build, and the type-aware lint', () => {
    const repo = cleanTypescriptChange();
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(readFileSync(evidencePath(result.evidence.format), 'utf8')).toContain('oxfmt --check');
    expect(readFileSync(evidencePath(result.evidence.lint), 'utf8')).toContain('oxlint --quiet');
  }, 120_000);

  it('builds the workspace before it runs the type-aware lint', () => {
    const repo = cleanTypescriptChange();
    const result = verifyChange({
      ...repo,
      ...realFormatAndLint,
      runner: passingRunner(repo),
    });
    const log = readFileSync(evidencePath(result.evidence.typeAwareLint), 'utf8');
    const build = log.indexOf('turbo run build');
    expect(build).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('oxlint --type-aware --quiet')).toBeGreaterThan(build);
  }, 120_000);
}, 30_000);

describe('change verification runs the authored-files check before the full verifier', () => {
  it('runs the root script tests before the authored-files check when the change touches a script or the module data', () => {
    const inventory = 'scripts/ci/modules.json';
    const data = { modules: [{ id: 'orders', roots: ['runtime.ts'], moneyPath: true }] };
    for (const [path, content] of [
      [inventory, JSON.stringify(data, null, 2) + '\n'],
      ['scripts/security/check.mjs', 'changed\n'],
    ] as const) {
      const repo = repository();
      repo.write(inventory, JSON.stringify(data) + '\n');
      const base = repo.commit();
      repo.write(path, content);
      const order: string[] = [];
      const tests = scriptTestsRunner({
        onRun: () => {
          order.push('script-tests');
        },
      });
      const result = verifyChange({
        ...repo,
        base,
        head: repo.commit(),
        scriptTestsRunner: tests,
        authoredFilesRunner: authoredFilesRunner(passingScan, {
          onRun: () => {
            order.push('authored-files');
          },
        }),
        runner: passingRunner(repo),
      });

      expect(order, path).toEqual(['script-tests', 'authored-files']);
      expect(tests.calls, path).toEqual([
        { cwd: repo.cwd, evidenceDirectory: dirname(evidencePath(result.evidence.summary)) },
      ]);
      expect(result, path).toMatchObject({
        status: 'passed',
        reason: 'full-verifier-passed',
        integrationFiles: null,
      });
      expect(readSummary(result.evidence.summary).evidence.scriptTests).toBe(
        join(dirname(evidencePath(result.evidence.summary)), 'script-tests.log'),
      );
    }
  });

  it('skips the root script tests for a change outside scripts', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const tests = scriptTestsRunner();
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      scriptTestsRunner: tests,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });

    expect(tests.calls).toEqual([]);
    expect(result).toMatchObject({
      status: 'passed',
      evidence: { scriptTests: null },
    });
  });

  it('fails with the script tests reason before the authored-files check when the root script tests fail', () => {
    const repo = repository();
    repo.write(
      'scripts/ci/modules.json',
      '{"modules":[{"id":"orders","roots":["runtime.ts"],"moneyPath":true}]}\n',
    );
    const later: string[] = [];
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      scriptTestsRunner: scriptTestsRunner({ status: 1 }),
      authoredFilesRunner: authoredFilesRunner(passingScan, {
        onRun: () => {
          later.push('authored-files');
        },
      }),
      runner: () => {
        later.push('full-verifier');
        return passingRunner(repo)();
      },
    });

    expect(result).toMatchObject({ status: 'failed', reason: 'script-tests-failed' });
    expect(later).toEqual([]);
    expect(readFileSync(evidencePath(result.evidence.scriptTests), 'utf8')).toBe(
      'script-tests.log fixture\n',
    );
  });

  it('runs the authored-files check before the typecheck and the full verifier and records its scan result', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const order: string[] = [];
    let invocation: unknown;
    const scan = authoredFilesRunner(passingScan, {
      onRun: () => {
        order.push('authored-files');
      },
    });
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      authoredFilesRunner: (options: { cwd: string; evidenceDirectory: string }) => {
        invocation = options;
        return scan(options);
      },
      typecheckRunner: typecheckRunner({
        onRun: () => {
          order.push('typecheck');
        },
      }),
      runner: () => {
        order.push('full-verifier');
        return passingRunner(repo)();
      },
    });
    expect(order).toEqual(['authored-files', 'typecheck', 'full-verifier']);
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(invocation).toEqual({
      cwd: repo.cwd,
      evidenceDirectory: dirname(evidencePath(result.evidence.summary)),
    });
    const summary = readSummary(result.evidence.summary);
    expect(summary.evidence.authoredFiles).toBe(
      join(dirname(evidencePath(result.evidence.summary)), 'authored-files-report.json'),
    );
    expect(
      JSON.parse(readFileSync(evidencePath(summary.evidence.authoredFiles ?? null), 'utf8')),
    ).toEqual(passingScan);
  });

  it('skips the authored-files check for a plain documentation change and records no report', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide/start.md');
    const scan = authoredFilesRunner(passingScan);
    const result = verifyChange({ ...repo, head: repo.commit(), authoredFilesRunner: scan });
    expect(result).toMatchObject({ status: 'skipped', reason: 'plain-documentation-only' });
    expect(scan.runs()).toBe(0);
    expect(readSummary(result.evidence.summary).evidence.authoredFiles).toBeNull();
  });

  it('fails on authored-file findings without starting the full verifier and keeps the report path', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const failingScan = {
      ...passingScan,
      failures: ['scripts/security/added.mjs:1:1: remove the comment or suppression'],
    };
    for (const status of [1, 0]) {
      let verifierRuns = 0;
      const result = verifyChange({
        ...repo,
        head: repo.commit(),
        authoredFilesRunner: authoredFilesRunner(failingScan, { status }),
        runner: () => {
          verifierRuns += 1;
          return passingRunner(repo)();
        },
      });
      expect(result, `exit ${status}`).toMatchObject({
        status: 'failed',
        reason: 'authored-files-failed',
      });
      expect(verifierRuns).toBe(0);
      const summary = readSummary(result.evidence.summary);
      expect(summary).toEqual(result);
      expect(
        JSON.parse(readFileSync(evidencePath(summary.evidence.authoredFiles ?? null), 'utf8')),
      ).toEqual(failingScan);
      repo.write('runtime.ts', `changed again ${status}\n`);
    }
  });

  it('reports unwritable, missing, or malformed authored-files evidence separately from findings', () => {
    const cases = [
      () => {
        throw new Error('evidence directory is read-only');
      },
      () => ({ status: 0, stdout: '' }),
      (options: { cwd: string; evidenceDirectory: string }) => ({
        ...authoredFilesRunner(passingScan)(options),
        status: null,
        error: new Error('spawnSync node ENOBUFS'),
      }),
      authoredFilesRunner('not a scan result'),
      ({ evidenceDirectory }: { evidenceDirectory: string }) => {
        const report = join(evidenceDirectory, 'authored-files-report.json');
        writeFileSync(report, '{');
        return { status: 0, stdout: '', report };
      },
    ];
    for (const [index, runner] of cases.entries()) {
      const repo = repository();
      repo.write('runtime.ts', 'changed\n');
      let verifierRuns = 0;
      expect(
        verifyChange({
          ...repo,
          head: repo.commit(),
          authoredFilesRunner: runner,
          runner: () => {
            verifierRuns += 1;
            return passingRunner(repo)();
          },
        }),
        `case ${index}`,
      ).toMatchObject({ status: 'failed', reason: 'authored-files-evidence-invalid' });
      expect(verifierRuns).toBe(0);
    }
  });

  it('rejects a checkout changed during the authored-files check', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const head = repo.commit();
    expect(
      verifyChange({
        ...repo,
        head,
        authoredFilesRunner: authoredFilesRunner(passingScan, {
          onRun: () => repo.write('runtime.ts', 'mutated during scan\n'),
        }),
        runner: passingRunner(repo),
      }),
    ).toMatchObject({ status: 'failed', reason: 'checkout-changed' });
  });

  it('keeps the default scan result and its stderr beside the summary with owner-only access', () => {
    const repo = repository();
    repo.write(
      'scripts/security/check-authored-files.ts',
      [
        "process.stderr.write('scan diagnostics\\n');",
        `export const checkRepositoryAuthoredFiles = () => (${JSON.stringify(passingScan)});`,
        '',
      ].join('\n'),
    );
    const result = verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    const evidenceDirectory = dirname(evidencePath(result.evidence.summary));
    expect(result.evidence.authoredFiles).toBe(
      join(evidenceDirectory, 'authored-files-report.json'),
    );
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.authoredFiles), 'utf8'))).toEqual(
      passingScan,
    );
    const stderr = join(evidenceDirectory, 'authored-files.stderr.log');
    expect(readFileSync(stderr, 'utf8')).toBe('scan diagnostics\n');
    for (const path of [evidencePath(result.evidence.authoredFiles), stderr]) {
      expect(statSync(path).mode & 0o777, path).toBe(0o600);
    }
  });

  it('scans the head with the real check, module ownership included', () => {
    const repo = scannerRepository();
    repo.write('runtime.ts', 'changed\n');
    const result = verifyChange({ ...repo, head: repo.commit(), runner: passingRunner(repo) });
    expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    const scan = readScan(result.evidence.authoredFiles);
    expect(scan).toMatchObject({ failures: [], unsupportedFormats: {} });
    expect(scan.scanned).toBeGreaterThan(0);
  });

  it.each([
    ['sdk/core/src/added.ts', '// explain\nexport {};\n', 1],
    ['scripts/security/added.mjs', 'export {}; /* explain */\n', 1],
    ['.githooks/pre-commit', '#!/usr/bin/env bash\nexit 0 # explain\n', 2],
    ['.github/workflows/added.yml', 'name: added\n# explain\n', 2],
    ['config/settings.toml', 'a = 1 # explain\n', 1],
    ['.gitignore', '/node_modules\n# explain\n', 2],
    ['.env.example', 'A=\n# explain\n', 2],
    ['formal/Model.tla', '---- MODULE Model ----\nX == 1 \\* explain\n====\n', 2],
  ])('fails the run for a comment added to %s, whatever module owns it', (file, source, line) => {
    const repo = scannerRepository();
    repo.write(file, source);
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'authored-files-failed' });
    expect(verifierRuns).toBe(0);
    expect(readScan(result.evidence.authoredFiles).failures).toEqual([
      matching.stringContaining(`${file}:${line}:`),
    ]);
  });

  it('fails the run for a new CLI command that tells the verifier nothing, before any other step', () => {
    const repo = repository();
    const cliModule = { id: 'cli-integration', roots: ['cli'] };
    repo.write('scripts/ci/modules.json', JSON.stringify({ modules: [cliModule] }));
    repo.write('cli/register.ts', "program.command('status');\n");
    const base = repo.commit();
    repo.write('cli/register.ts', "program.command('status');\nprogram.command('demo');\n");
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      authoredFilesRunner: () => {
        throw new Error('the authored-files check must not run');
      },
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'feature-verification-failed' });
    expect(verifierRuns).toBe(0);
    expect(
      JSON.parse(readFileSync(evidencePath(result.evidence.featureVerification), 'utf8')),
    ).toMatchObject({
      changes: ['CLI command declarations in cli/register.ts'],
      failures: [matching.stringContaining('registered runtime scenario')],
    });
  });

  it('fails the run for a new markdown file at the root', () => {
    const repo = scannerRepository();
    repo.write('NOTES.md', '# Notes\n');
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'authored-files-failed' });
    expect(verifierRuns).toBe(0);
    expect(readScan(result.evidence.authoredFiles).failures).toEqual([
      matching.stringMatching(
        /^NOTES\.md: markdown outside the kept documentation files and roots; /u,
      ),
    ]);
  });

  it('fails the run for markdown the base already tracks outside the kept files and roots', () => {
    const repo = scannerRepository();
    repo.write('tools/guide.md', '# Guide\n');
    const base = repo.commit();
    repo.write('runtime.ts', 'changed\n');
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'authored-files-failed' });
    expect(readScan(result.evidence.authoredFiles).failures).toEqual([
      matching.stringMatching(/^tools\/guide\.md: markdown outside the kept /u),
    ]);
  });

  it('fails the run for a new file that no module owns', () => {
    const repo = scannerRepository();
    repo.write('orphan/added.ts', 'export {};\n');
    const result = verifyChange({
      ...repo,
      head: repo.commitWithoutOwner(),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'authored-files-failed' });
    expect(readScan(result.evidence.authoredFiles).failures).toEqual([
      'orphan/added.ts: assign this file to one module root in scripts/ci/modules.json',
    ]);
  });

  it('keeps module ownership in the standalone authored-files check', () => {
    const repo = scannerRepository();
    const run = () =>
      spawnSync(process.execPath, [join(repo.cwd, 'scripts/security/check-authored-files.ts')], {
        cwd: repo.cwd,
        encoding: 'utf8',
      });
    const passing = run();
    expect(passing.status, passing.stderr).toBe(0);
    repo.write('orphan/added.ts', 'export {};\n');
    repo.commitWithoutOwner();
    const failing = run();
    expect(failing.status).toBe(1);
    expect(
      Schema.decodeUnknownSync(scanSchema, { onExcessProperty: 'preserve' })(
        JSON.parse(failing.stdout),
      ).failures,
    ).toEqual(['orphan/added.ts: assign this file to one module root in scripts/ci/modules.json']);
  });

  it('refuses a CSS or shell file saved as UTF-16 in the standalone authored-files check, even when it holds no comment', () => {
    const repo = scannerRepository();
    const utf16 = {
      'styles/site.css': Buffer.from('\ufeffbody { color: red; }\n', 'utf16le'),
      'scripts/run.sh': Buffer.from('\ufeffecho ready\n', 'utf16le').swap16(),
    };
    for (const [path, bytes] of Object.entries(utf16)) {
      mkdirSync(join(repo.cwd, dirname(path)), { recursive: true });
      writeFileSync(join(repo.cwd, path), bytes);
    }
    repo.commit();
    const run = spawnSync(
      process.execPath,
      [join(repo.cwd, 'scripts/security/check-authored-files.ts')],
      { cwd: repo.cwd, encoding: 'utf8' },
    );
    expect(run.status, run.stderr).toBe(1);
    expect(
      Schema.decodeUnknownSync(scanSchema, { onExcessProperty: 'preserve' })(JSON.parse(run.stdout))
        .failures,
    ).toEqual(
      Object.keys(utf16)
        .toSorted()
        .map(
          (file) =>
            `${file}: cannot prove zero comments in bytes that are not UTF-8 text, such as a UTF-16 file. Fix: save the file as UTF-8 text with no NUL characters.`,
        ),
    );
  });

  it('refuses once each tracked text file saved as UTF-16 or holding a NUL character in the standalone authored-files check, so no personal address or internal reference in it goes unchecked', () => {
    const repo = scannerRepository();
    const address = ['maintainer', 'gmail.com'].join('@');
    const reference = ['https://github.com/StendarCorp', 'Marketing/issues/12'].join('/');
    const files = {
      'notes/address-nul.txt': Buffer.from(`Write to ${address}\0\n`),
      'notes/address-utf16.txt': Buffer.from(`\ufeffWrite to ${address}\n`, 'utf16le'),
      'notes/reference-nul.txt': Buffer.from(`See ${reference}\0\n`),
      'notes/reference-utf16.txt': Buffer.from(`\ufeffSee ${reference}\n`, 'utf16le').swap16(),
    };
    for (const [path, bytes] of Object.entries(files)) {
      mkdirSync(join(repo.cwd, dirname(path)), { recursive: true });
      writeFileSync(join(repo.cwd, path), bytes);
    }
    repo.commit();
    const run = spawnSync(
      process.execPath,
      [join(repo.cwd, 'scripts/security/check-authored-files.ts')],
      {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    );
    const fix =
      'Fix: save the file as UTF-8 text with no NUL characters, or commit an image as a PNG that holds only picture chunks.';
    expect(run.status, run.stderr).toBe(1);
    expect(
      Schema.decodeUnknownSync(scanSchema, { onExcessProperty: 'preserve' })(JSON.parse(run.stdout))
        .failures,
    ).toEqual([
      `notes/address-nul.txt:1: this tracked file holds a NUL character, so it was not checked. ${fix}`,
      `notes/address-utf16.txt: this tracked file is not UTF-8 text, so it was not checked. ${fix}`,
      `notes/reference-nul.txt:1: this tracked file holds a NUL character, so it was not checked. ${fix}`,
      `notes/reference-utf16.txt: this tracked file is not UTF-8 text, so it was not checked. ${fix}`,
    ]);
  });
}, 30_000);

describe('change verification runs the exchange integration files when a money path, a custody module or their harness changes', () => {
  const exchangeTests = [
    'tests/integration/coinbase-exchange-recovery.test.ts',
    'tests/integration/connection-lifecycle-flow.test.ts',
    'tests/integration/exchange-lifecycle-flow.test.ts',
  ];
  const trackedFiles = [
    'tests/integration/coinbase-exchange-harness.ts',
    ...exchangeTests,
    'tests/integration/workflow-hardening.test.ts',
  ];
  const writeExchangeTests = (repo: ReturnType<typeof repository>) => {
    for (const file of exchangeTests) repo.write(file, 'exchange\n');
    repo.write('tests/integration/exchange-lifecycle-harness.ts', 'harness\n');
    repo.write('tests/integration/workflow-hardening.test.ts', 'workflow\n');
  };

  const selection = (name: string) =>
    JSON.stringify({
      harnessRoots: ['fixtures/' + name],
      testPrefixes: ['tests/integration/' + name + '-'],
    });
  const selectionFile = 'scripts/ci/integration-selection.json';
  function selectionRepository() {
    const repo = repository();
    repo.write('package.json', fixtureRootPackage());
    repo.write('pnpm-workspace.yaml', 'packages: []\n');
    repo.write(
      'scripts/ci/modules.json',
      JSON.stringify({
        modules: [
          { id: 'orders', roots: ['runtime.ts'], moneyPath: true },
          { id: 'additional-custody', roots: ['custody.ts'] },
          {
            id: 'tooling',
            roots: ['scripts', 'package.json', 'pnpm-workspace.yaml', 'tests', 'fixtures', 'docs'],
            tooling: true,
          },
        ],
      }),
    );
    repo.write('custody.ts');
    repo.write(selectionFile, selection('legacy'));
    repo.write('fixtures/legacy/helper.ts');
    repo.write('fixtures/target/helper.ts');
    repo.write('tests/integration/legacy-proof.test.ts');
    repo.write('docs/src/content/docs/reference/venue.md');
    return { ...repo, base: repo.commit() };
  }

  it.each(['retired', 'added'])(
    'runs the retained proofs from both policies when only the %s harness matches',
    (change) => {
      const repo = selectionRepository();
      repo.write(selectionFile, selection('modern'));
      repo.write('tests/integration/modern-proof.test.ts');
      if (change === 'retired') repo.git('rm', '-q', 'fixtures/legacy/helper.ts');
      else repo.write('fixtures/modern/helper.ts');
      const head = repo.commit();
      expect(planChange({ repo: repo.cwd, base: repo.base, head }).checks).toContain(
        'exchange-integration',
      );
      const integration = stepRunner({ log: 'integration.log' });
      const result = verifyChange({
        ...repo,
        head,
        integrationRunner: integration,
        runner: passingRunner(repo),
      });
      expect(result).toMatchObject({
        status: 'passed',
        integrationFiles: [
          'tests/integration/legacy-proof.test.ts',
          'tests/integration/modern-proof.test.ts',
        ],
      });
      expect(existsSync(evidencePath(result.evidence.integration))).toBe(true);
    },
    30_000,
  );

  it.each(['harness', 'prefix', 'ownership'])(
    'selects retained exchange proof for a change to %s coverage alone',
    (change) => {
      const repo = selectionRepository();
      if (change === 'ownership') {
        const inventory = 'scripts/ci/modules.json';
        const modules = readFileSync(join(repo.cwd, inventory), 'utf8');
        repo.write(
          inventory,
          modules.replace('"id":"additional-custody"', '"id":"additional-custody","custody":true'),
        );
      } else {
        repo.write(
          selectionFile,
          JSON.stringify({
            harnessRoots: [change === 'harness' ? 'fixtures/target' : 'fixtures/legacy'],
            testPrefixes: [
              change === 'prefix' ? 'tests/integration/target-' : 'tests/integration/legacy-',
            ],
          }),
        );
      }
      const head = repo.commit();
      expect(planChange({ repo: repo.cwd, base: repo.base, head }).checks).toContain(
        'exchange-integration',
      );
      expect(
        verifyChange({
          ...repo,
          head,
          integrationRunner: stepRunner({ log: 'integration.log' }),
          runner: passingRunner(repo),
        }),
      ).toMatchObject({
        status: 'passed',
        integrationFiles: ['tests/integration/legacy-proof.test.ts'],
      });
    },
    30_000,
  );

  it('honors target policy introduced after the PR merge base and runs its merged test file', () => {
    const repo = selectionRepository();
    repo.git('checkout', '-qb', 'branch');
    repo.write('fixtures/target/helper.ts', 'updated\n');
    const head = repo.commit();
    repo.git('checkout', '-q', 'main');
    repo.write(selectionFile, selection('target'));
    repo.write('tests/integration/target-proof.test.ts');
    const base = repo.commit();
    repo.git('checkout', '-q', 'branch');
    expect(planChange({ repo: repo.cwd, base, head }).checks).toContain('exchange-integration');
    const result = verifyChange({
      ...repo,
      base,
      head,
      integrationRunner: stepRunner({ log: 'integration.log' }),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'passed',
      integrationFiles: [
        'tests/integration/legacy-proof.test.ts',
        'tests/integration/target-proof.test.ts',
      ],
    });
  }, 30_000);

  it.each([
    ['legacy', true],
    ['ordinary', false],
  ] as const)(
    'keeps the protected target decision for an addition under %s across PR and queue comparisons',
    (root, required) => {
      const repo = selectionRepository();
      repo.git('checkout', '-qb', 'branch');
      if (required) repo.write(selectionFile, selection('modern'));
      const file = 'fixtures/' + root + '/addition.ts';
      repo.write(file);
      const head = repo.commit();
      repo.git('checkout', '-q', 'main');
      repo.write('docs/src/content/docs/reference/venue.md', 'clarified venue\n');
      const advanced = repo.commit();
      repo.git('checkout', head, '--', selectionFile, file);
      const queued = repo.commit();
      for (const [base, candidate] of [
        [repo.base, head],
        [advanced, head],
        [advanced, queued],
      ] as const) {
        repo.git('checkout', '-q', '--detach', candidate);
        const plan = planChange({ repo: repo.cwd, base, head: candidate });
        expect(plan.checks.includes('exchange-integration')).toBe(required);
        const result = verifyChange({
          ...repo,
          base,
          head: candidate,
          integrationRunner: stepRunner({ log: 'integration.log' }),
          runner: passingRunner(repo),
        });
        expect(result).toMatchObject({
          status: 'passed',
          integrationFiles: required ? ['tests/integration/legacy-proof.test.ts'] : null,
        });
      }
    },
    30_000,
  );

  it('runs the exchange proof for a reference page declared as a harness input', () => {
    const repo = selectionRepository();
    const guide = 'docs/src/content/docs/reference/venue.md';
    repo.write(
      selectionFile,
      JSON.stringify({ harnessRoots: [guide], testPrefixes: ['tests/integration/legacy-'] }),
    );
    const base = repo.commit();
    repo.write(guide, 'revised venue inputs\n');
    const head = repo.commit();
    const plan = planChange({ repo: repo.cwd, base, head });
    expect(plan.checks).toContain('exchange-integration');
    expect(plan.checks).toContain('full-source-verification');
    const result = verifyChange({
      ...repo,
      base,
      head,
      integrationRunner: stepRunner({ log: 'integration.log' }),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'passed',
      integrationFiles: ['tests/integration/legacy-proof.test.ts'],
    });
  }, 30_000);

  it('refuses a retirement that leaves no matching integration proof in the merged checkout', () => {
    const repo = selectionRepository();
    repo.write(selectionFile, selection('modern'));
    repo.git('rm', '-q', 'fixtures/legacy/helper.ts', 'tests/integration/legacy-proof.test.ts');
    const head = repo.commit();
    expect(planChange({ repo: repo.cwd, base: repo.base, head }).checks).toContain(
      'exchange-integration',
    );
    const result = verifyChange({ ...repo, head, runner: passingRunner(repo) });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'integration-failed',
      integrationFiles: [],
      evidence: { integration: null, verifier: null },
    });
  }, 30_000);

  it('refuses to replace a deleted integration policy with the tool checkout defaults', () => {
    const repo = selectionRepository();
    repo.git('rm', '-q', selectionFile);
    const head = repo.commit();
    expect(() => planChange({ repo: repo.cwd, base: repo.base, head })).toThrow(selectionFile);
    const result = verifyChange({ ...repo, head, runner: passingRunner(repo) });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'integration-failed',
      evidence: { integration: null, verifier: null },
    });
  }, 30_000);

  it('runs exchange proofs from the merged tree when the proposal retires a protected module and its last file', () => {
    const repo = repository();
    const retained = { id: 'orders', roots: ['runtime.ts'], moneyPath: true };
    const retired = { id: 'vault', roots: ['retired/vault'], custody: true };
    const tooling = {
      id: 'tooling',
      roots: ['scripts', 'package.json', 'pnpm-workspace.yaml', 'tests'],
      tooling: true,
    };
    const inventory = 'scripts/ci/modules.json';
    repo.write('package.json', fixtureRootPackage());
    repo.write('pnpm-workspace.yaml', 'packages: []\n');
    repo.write('tests/fixture.ts');
    repo.write(inventory, JSON.stringify({ modules: [retained, retired, tooling] }));
    repo.write('retired/vault/position.ts');
    repo.commit();
    repo.git('checkout', '-qb', 'branch');
    repo.git('rm', '-q', 'retired/vault/position.ts');
    repo.write(inventory, JSON.stringify({ modules: [retained, tooling] }));
    const head = repo.commit();
    repo.git('checkout', '-q', 'main');
    repo.git('checkout', head, '--', inventory);
    repo.git('rm', '-q', 'retired/vault/position.ts');
    writeExchangeTests(repo);
    const base = repo.commit();
    repo.git('checkout', '-q', 'branch');
    expect(planChange({ repo: repo.cwd, base, head }).checks).toContain('exchange-integration');
    const integration = stepRunner({ log: 'integration.log' });
    const result = verifyChange({
      ...repo,
      base,
      head,
      integrationRunner: integration,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'passed', integrationFiles: exchangeTests });
    expect(integration.calls).toEqual([matching.objectContaining({ files: exchangeTests })]);
    expect(existsSync(evidencePath(result.evidence.integration))).toBe(true);
  }, 30_000);

  it('selects every exchange integration file for a change under each money path, custody and harness root, and none for another path', () => {
    const changedFor = (root: string) =>
      root.endsWith('-') ? `${root}harness.ts` : `${root}/x.ts`;
    for (const root of integrationSelection.changedRoots) {
      const changed = root.endsWith('.ts') ? root : changedFor(root);
      expect(selectIntegrationFiles({ changedPaths: [changed], trackedFiles }), changed).toEqual({
        selected: true,
        files: exchangeTests,
      });
    }
    expect(integrationSelection.changedRoots).toEqual(
      matching.arrayContaining([
        'features/exchange/src',
        'control/src/books',
        'control/src/coordination',
        'control/src/contracts',
        'control/src/resources',
        'interfaces/cli/src/integration',
      ]),
    );
    for (const changed of ['interfaces/cli/src/index.ts', 'features/exchange-notes.md']) {
      expect(selectIntegrationFiles({ changedPaths: [changed], trackedFiles }), changed).toEqual({
        selected: false,
        files: exchangeTests,
      });
    }
  });

  it('runs the selected files in the merged checkout after the type-aware lint and before the full verifier, and records them', () => {
    const repo = divergedRepository({ headPath: 'features/exchange/src/interpretation.ts' });
    repo.git('checkout', '-q', 'main');
    writeExchangeTests(repo);
    const main = repo.commit();
    repo.git('checkout', '-q', 'branch');
    const order: string[] = [];
    let integrationTree = '';
    const integration = stepRunner({
      log: 'integration.log',
      onRun: ({ cwd }) => {
        order.push('integration');
        integrationTree = execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd,
          encoding: 'utf8',
        }).trim();
      },
    });
    const result = verifyChange({
      ...repo,
      base: main,
      typeAwareLintRunner: typeAwareLintRunner({
        onRun: () => {
          order.push('type-aware-lint');
        },
      }),
      integrationRunner: integration,
      runner: () => {
        order.push('full-verifier');
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({
      status: 'passed',
      reason: 'full-verifier-passed',
      integrationFiles: exchangeTests,
    });
    expect(order).toEqual(['type-aware-lint', 'integration', 'full-verifier']);
    expect(integrationTree).toBe(result.merged);
    expect(integration.calls).toEqual([matching.objectContaining({ files: exchangeTests })]);
    expect(result.evidence.integration).toBe(
      join(dirname(evidencePath(result.evidence.summary)), 'integration.log'),
    );
  });

  const exchangeChange = (withTests: boolean) => {
    const repo = repository();
    if (withTests) writeExchangeTests(repo);
    const base = withTests ? repo.commit() : repo.base;
    repo.write('features/exchange/src/interpretation.ts', 'changed\n');
    return { ...repo, base, head: repo.commit() };
  };

  it('fails with integration-failed and runs no full verifier when a selected file fails', () => {
    const repo = exchangeChange(true);
    let verifierRuns = 0;
    const result = verifyChange({
      ...repo,
      integrationRunner: stepRunner({ status: 1, log: 'integration.log' }),
      runner: () => {
        verifierRuns += 1;
        return passingRunner(repo)();
      },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'integration-failed' });
    expect(verifierRuns).toBe(0);
  });

  it('fails with integration-failed when a money path changed and no integration file matched', () => {
    const repo = exchangeChange(false);
    const integration = stepRunner({ log: 'integration.log' });
    const result = verifyChange({
      ...repo,
      integrationRunner: integration,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'integration-failed',
      integrationFiles: [],
    });
    expect(integration.calls).toEqual([]);
  });

  it('runs no integration file for a change outside the selected roots', () => {
    const repo = repository();
    repo.write('runtime.ts', 'changed\n');
    const integration = stepRunner({ log: 'integration.log' });
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      integrationRunner: integration,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'passed',
      reason: 'full-verifier-passed',
      integrationFiles: null,
    });
    expect(integration.calls).toEqual([]);
    expect(result.evidence.integration).toBeNull();
  });
}, 30_000);

describe('change verification proves that the changed test of a fix commit fails without the fix', () => {
  const commitAs = (repo: ReturnType<typeof repository>, message: string) => {
    repo.git('add', '-A');
    repo.git(
      '-c',
      'user.name=Stendar',
      '-c',
      'user.email=216351538+StendarCorp@users.noreply.github.com',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      message,
    );
    return repo.git('rev-parse', 'HEAD');
  };
  const fixChange = (message = 'fix(runtime): count from two') => {
    const repo = repository();
    repo.write('runtime.ts', 'export const version = 2;\n');
    repo.write('tests/runtime.test.ts', 'version\n');
    return { ...repo, head: commitAs(repo, message) };
  };
  const proofRunner = (verdict: FixProof['verdict'], onRun: () => void = () => {}) => {
    const calls: ProveFixInput[] = [];
    const run = (input: ProveFixInput): FixProof => {
      calls.push(input);
      onRun();
      return {
        verdict,
        detail: `${verdict} fixture`,
        base: input.base,
        head: input.head,
        fixCommits: input.scope.fixCommits,
        exemptions: [],
        tests: [
          {
            file: 'tests/runtime.test.ts',
            test: 'counts from two',
            head: 'passed',
            base: ['assertion-failed', 'assertion-failed'],
            message: null,
          },
        ],
        logs: [],
      };
    };
    return Object.assign(run, { calls });
  };

  it('runs the proof in the merged checkout after the static checks and before the full verifier', () => {
    const repo = fixChange();
    const order: string[] = [];
    const proof = proofRunner('proven', () => {
      order.push('fix-proof');
    });
    const result = verifyChange({
      ...repo,
      staticChecksRunner: staticChecksRunner({
        onRun: () => {
          order.push('static-checks');
        },
      }),
      fixProofRunner: proof,
      runner: () => {
        order.push('full-verifier');
        return passingRunner(repo)();
      },
    });
    expect(result.status).toBe('passed');
    expect(order).toEqual(['static-checks', 'fix-proof', 'full-verifier']);
    expect(proof.calls).toEqual([
      matching.objectContaining({
        base: repo.base,
        head: repo.head,
        merged: result.merged,
        scope: matching.objectContaining({ tests: ['tests/runtime.test.ts'] }),
      }),
    ]);
  });

  it('records the proof in the structured result, the summary, and its own report', () => {
    const repo = fixChange();
    const result = verifyChange({
      ...repo,
      fixProofRunner: proofRunner('proven'),
      runner: passingRunner(repo),
    });
    expect(result.fixProof).toMatchObject({
      verdict: 'proven',
      base: repo.base,
      head: repo.head,
      fixCommits: [repo.head],
    });
    expect(result.reviewFixProof).toEqual({
      base: repo.base,
      head: repo.head,
      fixCommits: [repo.head],
      verdict: 'proven',
      exemptions: [],
      assertion: {
        file: 'tests/runtime.test.ts',
        test: 'counts from two',
        base: ['assertion-failed', 'assertion-failed'],
        head: 'passed',
      },
    });
    expect(JSON.parse(readFileSync(evidencePath(result.evidence.fixProof), 'utf8'))).toMatchObject({
      verdict: 'proven',
    });
    expect(readSummary(result.evidence.summary)).toMatchObject({
      fixProof: matching.objectContaining({ verdict: 'proven' }),
    });
  });

  it('fails with fix-proof-failed and runs no full verifier when the proof refuses the fix', () => {
    for (const verdict of ['not-reproduced', 'base-cannot-run', 'head-fails'] as const) {
      const repo = fixChange();
      let verifierRuns = 0;
      const result = verifyChange({
        ...repo,
        fixProofRunner: proofRunner(verdict),
        runner: () => {
          verifierRuns += 1;
          return passingRunner(repo)();
        },
      });
      expect(result, verdict).toMatchObject({
        status: 'failed',
        reason: 'fix-proof-failed',
        fixProof: { verdict },
        reviewFixProof: null,
      });
      expect(verifierRuns, verdict).toBe(0);
    }
  });

  it('fails a fix that changes source without a test before the merged tree is installed', () => {
    const repo = repository();
    repo.write('runtime.ts', 'export const version = 2;\n');
    const head = commitAs(repo, 'fix(runtime): count from two');
    const install = installRunner();
    const result = verifyChange({
      ...repo,
      head,
      installRunner: install,
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'fix-proof-failed',
      fixProof: { verdict: 'missing-test', tests: [] },
    });
    expect(install.calls).toEqual([]);
  });

  it('reports a documentation-only fix as not applicable and runs no proof', () => {
    const repo = repository();
    repo.write('docs/src/content/docs/guide.md', '# Guide\n');
    const head = commitAs(repo, 'fix(docs): name the right command');
    const proof = proofRunner('proven');
    const result = verifyChange({ ...repo, head, fixProofRunner: proof });
    expect(result).toMatchObject({
      status: 'skipped',
      reason: 'plain-documentation-only',
      fixProof: { verdict: 'not-applicable', fixCommits: [head] },
    });
    expect(proof.calls).toEqual([]);
  });

  it('honours the exemption trailer, reports its reason, and runs no proof', () => {
    const repo = fixChange(
      'fix(runtime): count from two\n\nFix-Proof-Exemption: the base has no counter to call\n',
    );
    const proof = proofRunner('not-reproduced');
    const result = verifyChange({ ...repo, fixProofRunner: proof, runner: passingRunner(repo) });
    expect(result.reviewFixProof).toEqual({
      base: repo.base,
      head: repo.head,
      fixCommits: [repo.head],
      verdict: 'exempt',
      exemptions: ['the base has no counter to call'],
      assertion: null,
    });
    expect(result).toMatchObject({
      status: 'passed',
      fixProof: { verdict: 'exempt', exemptions: ['the base has no counter to call'] },
    });
    expect(proof.calls).toEqual([]);
  });

  it('reports a change without a fix commit as not applicable', () => {
    const repo = fixChange('feat(runtime): count from two');
    const proof = proofRunner('proven');
    const result = verifyChange({ ...repo, fixProofRunner: proof, runner: passingRunner(repo) });
    expect(result).toMatchObject({
      status: 'passed',
      fixProof: { verdict: 'not-applicable', fixCommits: [] },
    });
    expect(proof.calls).toEqual([]);
  });

  it('fails with fix-proof-unavailable when the proof cannot run', () => {
    const repo = fixChange();
    const result = verifyChange({
      ...repo,
      fixProofRunner: () => {
        throw new Error('pnpm install --frozen-lockfile failed on the base tree');
      },
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'fix-proof-unavailable',
      failure: 'pnpm install --frozen-lockfile failed on the base tree',
    });
  });
}, 30_000);

describe('change verification tells the developer what to do after each failure', () => {
  it('names a next step for every failure reason the verifier can report', () => {
    const source = readFileSync(new URL('../ci/verify-change.ts', import.meta.url), 'utf8');
    const reasons = new Set(
      [...source.matchAll(/result\.reason = '([a-z-]+)'/gu)]
        .flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
        .filter((reason) => !['full-verifier-passed', 'plain-documentation-only'].includes(reason)),
    );
    expect([...reasons].filter((reason) => !(reason in failureGuidance))).toEqual([]);
  });

  it('prints the next step and refuses a skip when the comparison is invalid', () => {
    const repo = repository();
    const execution = spawnSync(
      process.execPath,
      [new URL('../ci/verify-change.ts', import.meta.url).pathname],
      {
        cwd: repo.cwd,
        encoding: 'utf8',
        env: {
          ...isolatedChildEnvironment(),
          PATH: process.env.PATH,
          STENDAR_VERIFY_EVIDENCE_DIR: repo.evidenceParent,
        },
      },
    );
    expect(execution.status).toBe(1);
    expect(execution.stderr).toContain('verify:change failed: invalid-comparison.');
    expect(execution.stderr).toContain('node scripts/ci/verify-change.ts <base-sha> <head-sha>');
    expect(execution.stderr).toContain('a skipped check is not a pass');
  });
});
