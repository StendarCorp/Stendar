import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Schema } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { failureGuidance } from '../ci/verify-change-guidance.ts';
import { shownRun } from '../ci/model-replays.ts';
import { planChange } from '../ci/review-plan.ts';
import type { FixProof, ProveFixInput } from '../ci/prove-fix.ts';
import type { TestRun } from '../ci/test-runs.ts';
import {
  integrationSelection,
  runFormat,
  runMergedInstall,
  runTypecheck,
  selectIntegrationFiles,
  verifyChange,
  type VerifyChangeOptions,
} from '../ci/verify-change.ts';
import { matching } from '../../tests/matchers.js';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import {
  advisedCommandsRunner,
  authoredFilesRunner,
  divergedRepository,
  evidencePath,
  fixtureRootPackage,
  formatRunner,
  installRunner,
  lintRunner,
  logErrorNamesRunner,
  modelReplaysRunner,
  passingRunner,
  passingScan,
  readSummary,
  repository,
  repositoryImportClosure,
  scriptTestsRunner,
  staticChecksRunner,
  stepRunner,
  typeAwareLintRunner,
  typecheckRunner,
  typescriptRepository,
  workspaceRoot,
  writeStaticChecks,
} from './verify-change-fixture.ts';

const scanSchema = Schema.Struct({
  failures: Schema.Array(Schema.Unknown),
  scanned: Schema.optionalKey(Schema.Number),
});
const readScan = (path: string | null) =>
  Schema.decodeUnknownSync(scanSchema, { onExcessProperty: 'preserve' })(
    JSON.parse(readFileSync(evidencePath(path), 'utf8')),
  );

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

  it('gives every program the folder that the caller named, whatever folder it starts in', () => {
    const repo = repository();
    const programs = join(repo.evidenceParent, 'programs');
    mkdirSync(programs);
    writeFileSync(
      join(programs, 'corepack'),
      `#!/bin/sh\necho "$TMPDIR|$NPM_CONFIG_CACHE|$npm_config_cache|$NPM_CONFIG_USERCONFIG|$XDG_CACHE_HOME" >> ${programs}/folders\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${programs}:${process.env.PATH}`);
    vi.stubEnv('TMPDIR', relative(process.cwd(), programs));
    vi.stubEnv('NPM_CONFIG_CACHE', relative(process.cwd(), programs));
    vi.stubEnv('npm_config_cache', '~/cache');
    vi.stubEnv('NPM_CONFIG_USERCONFIG', '${HOME}/settings');
    vi.stubEnv('XDG_CACHE_HOME', '');
    const input = { cwd: repo.cwd, evidenceDirectory: repo.evidenceParent };
    expect([runMergedInstall(input).status, runFormat(input).status]).toEqual([0, 0]);
    const folders = readFileSync(join(programs, 'folders'), 'utf8').trim().split('\n');
    expect(new Set(folders)).toEqual(
      new Set([`${programs}|${programs}|~/cache|\${HOME}/settings|`]),
    );
  });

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

describe('change verification replays the cases of a touched model against its code', () => {
  const replay = (configuration: string, test: string) => ({
    configuration,
    cases: `formal/conformance/${configuration}.jsonl`,
    keep: 'every',
    test,
  });
  const model = (name: string, path: string, test: string) => ({
    model: `formal/${name}.tla`,
    paths: [path],
    configurations: [name.toLowerCase()],
    replays: [replay(name.toLowerCase(), test)],
  });

  function crossingRepository() {
    const repo = typescriptRepository();
    repo.write('.gitignore', 'node_modules\n.turbo\n');
    repo.write(
      'formal/models.json',
      JSON.stringify([model('Crossing', 'lib/src/crossing.ts', 'lib/tests/crossing.test.ts')]),
    );
    repo.write(
      'formal/conformance/crossing.jsonl',
      '{"given":{"train":"near"},"expect":{"says":"stop"}}\n{"given":{"train":"none"},"expect":{"says":"go"}}\n',
    );
    repo.write(
      'lib/package.json',
      JSON.stringify({
        name: 'lib',
        private: true,
        type: 'module',
        scripts: { test: 'node ../node_modules/vitest/vitest.mjs run' },
      }),
    );
    repo.write(
      'lib/vitest.config.ts',
      "export default { test: { env: { SETUP: 'the setup of lib' } } };\n",
    );
    repo.write(
      'lib/src/crossing.ts',
      "export const says = (train: string) => (train === 'near' ? 'stop' : 'go');\n",
    );
    repo.write(
      'lib/tests/crossing.test.ts',
      `
        import { readFileSync } from 'node:fs';
        import { expect, it } from 'vitest';
        import { says } from '../src/crossing.ts';
        const lines = readFileSync(new URL('../../formal/conformance/crossing.jsonl', import.meta.url), 'utf8').trim().split('\\n');
        it.each(lines)('replays %s', (line) => {
          expect(process.env.SETUP).toBe('the setup of lib');
          expect(process.env.ONLY_FOR_THE_CALLER).toBeUndefined();
          expect(process.env.HTTPS_PROXY).toBeUndefined();
          expect(process.env.TURBO_TELEMETRY_DISABLED).toBe('1');
          const { given, expect: { says: answer } } = JSON.parse(line);
          expect(says(given.train)).toBe(answer);
        });
      `,
    );
    return { ...repo, base: repo.commit() };
  }

  const change = (repo: ReturnType<typeof crossingRepository>) =>
    verifyChange({
      ...repo,
      typecheckRunner: typecheckRunner(),
      modelReplaysRunner: undefined,
      head: repo.commit(),
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });

  const crossingTest = 'lib/tests/crossing.test.ts';

  it('runs the replay of a made-up model with the setup of its package and nothing else from its caller, and names the case that differs', () => {
    vi.stubEnv('ONLY_FOR_THE_CALLER', 'set');
    vi.stubEnv('HTTPS_PROXY', 'http://caller:marker@proxy.invalid');
    const repo = crossingRepository();
    repo.write('lib/src/crossing.ts', "export const says = () => 'go' as const;\n");
    const broken = change(repo);
    expect(broken).toMatchObject({ status: 'failed', reason: 'model-replays-failed' });
    expect(broken.evidence.modelReplays).toEqual([
      {
        test: crossingTest,
        passed: 1,
        problem:
          'replays {"given":{"train":"near"},"expect":{"says":"stop"}}: AssertionError: expected \'go\' to be \'stop\' // Object.is equality',
        report: matching.stringMatching(/model-replay-0\.0\.json$/u),
      },
    ]);

    repo.write(
      'lib/src/crossing.ts',
      "export const says = (train: string) => (train === 'none' ? 'go' : 'stop');\n",
    );
    const fixed = change(repo);
    expect(fixed).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
    expect(fixed.evidence.modelReplays).toMatchObject([
      { test: crossingTest, passed: 2, problem: null },
    ]);
  });

  it.each([
    [
      'skips one of its tests',
      crossingTest,
      "import { it } from 'vitest';\nit('replays one', () => {});\nit.skip('replays the other', () => {});\n",
      'replays the other: skipped',
    ],
    [
      'is not collected by its package',
      'lib/vitest.config.ts',
      "export default { test: { include: ['src/**/*.test.ts'] } };\n",
      'the file: Vitest did not collect this file',
    ],
    [
      'writes the answer that it compares with',
      crossingTest,
      "import { expect, it } from 'vitest';\nit('replays one', () => expect('go').toMatchSnapshot());\n",
      matching.stringContaining('replays one: Error: Snapshot'),
    ],
  ])('fails when a replay %s, also outside CI', (_name, path, text, problem) => {
    vi.stubEnv('CI', undefined);
    const repo = crossingRepository();
    repo.write('lib/src/crossing.ts', "export const says = () => 'stop' as const;\n");
    repo.write(path, text);
    const result = change(repo);
    expect(result).toMatchObject({ status: 'failed', reason: 'model-replays-failed' });
    expect(result.evidence.modelReplays).toMatchObject([{ test: crossingTest, problem }]);
  });

  it.each([
    [
      'another file that the filter also matches fails',
      {
        'lib/src/tests/crossing.test.ts':
          "import { it } from 'vitest';\nit('is another file', () => { throw new Error('no'); });\n",
      },
      'its tests passed, but Vitest exited 1',
    ],
    [
      'the run is killed after its report',
      {
        'lib/package.json': JSON.stringify({
          name: 'lib',
          private: true,
          type: 'module',
          scripts: { test: 'node run-and-die.mjs' },
        }),
        'lib/run-and-die.mjs': `
          import { spawnSync } from 'node:child_process';
          spawnSync('node', ['../node_modules/vitest/vitest.mjs', 'run', ...process.argv.slice(2)]);
          process.kill(process.pid, 'SIGKILL');
        `,
      },
      matching.stringMatching(/^its tests passed, but Vitest exited [1-9]/u),
    ],
  ])('fails when every test of a replay passes, but %s', (_name, files, problem) => {
    const repo = crossingRepository();
    repo.write('lib/src/crossing.ts', "export const says = () => 'stop' as const;\n");
    repo.write(crossingTest, "import { it } from 'vitest';\nit('replays one', () => {});\n");
    for (const [path, text] of Object.entries(files)) repo.write(path, text);
    const result = change(repo);
    expect(result).toMatchObject({ status: 'failed', reason: 'model-replays-failed' });
    expect(result.evidence.modelReplays).toMatchObject([
      { test: crossingTest, passed: 1, problem },
    ]);
  });

  it('takes a replay under scripts/ from the real script tests, which get the resolved tool and the network, and runs it alone when they skip it', () => {
    vi.stubEnv('ONLY_FOR_THE_CALLER', 'set');
    vi.stubEnv('HTTPS_PROXY', 'http://caller:marker@proxy.invalid');
    const signalTest = 'scripts/signal.test.ts';
    const repo = typescriptRepository();
    repo.write('.gitignore', 'node_modules\n.turbo\n');
    const vitest =
      'node node_modules/vitest/vitest.mjs run --config tests/integration/vitest.config.ts';
    repo.write(
      'package.json',
      fixtureRootPackage({ type: 'module', scripts: { 'test:integration': vitest } }),
    );
    repo.write(
      'formal/models.json',
      JSON.stringify([model('Signal', 'scripts/signal.ts', signalTest)]),
    );
    repo.write(
      'formal/tools.ts',
      `
        if (process.env.ONLY_FOR_THE_CALLER !== undefined) throw new Error('inherited');
        if (process.env.HTTPS_PROXY === undefined) throw new Error('no network');
        process.stdout.write(process.cwd() + '/once.jar');
      `,
    );
    repo.write(
      'tests/integration/vitest.config.ts',
      "export default { test: { include: ['scripts/**/*.test.ts'] } };\n",
    );
    const base = repo.commit();
    repo.write('scripts/signal.ts', 'export const waits = true;\n');
    repo.write('formal/tools.ts', "throw new Error('no tool today');\n");
    const withoutTool = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      scriptTestsRunner: undefined,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });
    expect(withoutTool).toMatchObject({ status: 'failed', reason: 'script-tests-failed' });
    const log = readFileSync(evidencePath(withoutTool.evidence.scriptTests), 'utf8');
    expect(log).toContain('no tool today');
    expect(log).not.toContain('RUN');
    repo.git('checkout', '-q', base, '--', 'formal/tools.ts');
    const replayedBy = (modifier: string) => {
      repo.write('scripts/signal.ts', `export const waits = ${JSON.stringify(modifier)};\n`);
      repo.write(
        signalTest,
        `
          import { expect, it } from 'vitest';
          const { HTTPS_PROXY, ONLY_FOR_THE_CALLER, STENDAR_TLA2TOOLS_JAR: jar } = process.env;
          it('gets only what it needs', () => {
            expect(ONLY_FOR_THE_CALLER).toBeUndefined();
            expect([undefined, ${JSON.stringify(join(process.cwd(), 'once.jar'))}]).toContain(jar);
            expect(HTTPS_PROXY === undefined).toBe(jar === undefined);
          });
          it${modifier}('replays one', () => {});
        `,
      );
      const result = verifyChange({
        ...repo,
        base,
        head: repo.commit(),
        typecheckRunner: typecheckRunner(),
        scriptTestsRunner: undefined,
        modelReplaysRunner: undefined,
        authoredFilesRunner: authoredFilesRunner(passingScan),
        runner: passingRunner(repo),
      });
      expect(result).toMatchObject({ status: 'passed' });
      return result.evidence.modelReplays;
    };
    expect(replayedBy('')).toEqual([
      {
        test: signalTest,
        passed: 2,
        problem: null,
        report: matching.stringMatching(/script-tests\.json$/u),
      },
    ]);
    expect(replayedBy('.skipIf(jar !== undefined)')).toEqual([
      {
        test: signalTest,
        passed: 2,
        problem: null,
        report: matching.stringMatching(/model-replay-0\.0\.json$/u),
      },
    ]);
  });

  it.each([
    [0, null],
    [1, 'its tests passed, but Vitest exited 1'],
    [null, 'its tests passed, but Vitest was stopped before it ended'],
  ])('judges a run that ended with %s although its tests passed', (status, problem) => {
    const run: TestRun = {
      files: [crossingTest],
      status,
      reported: true,
      anyFailed: false,
      entries: [{ file: crossingTest, test: 'replays one', outcome: 'passed', message: null }],
    };
    expect(shownRun(crossingTest, run)).toEqual({ test: crossingTest, passed: 1, problem });
  });

  it('fails when the change only skips the test that replays the cases', () => {
    const repo = crossingRepository();
    repo.write(crossingTest, "import { it } from 'vitest';\nit.skip('replays one', () => {});\n");
    const result = change(repo);
    expect(result).toMatchObject({ status: 'failed', reason: 'model-replays-failed' });
    expect(result.evidence.modelReplays).toMatchObject([
      { test: crossingTest, problem: 'replays one: skipped' },
    ]);
  });

  it('fails when the registry of the models is gone, instead of finding nothing to replay', () => {
    const repo = repository();
    repo.git('rm', '-q', 'formal/models.json');
    const result = verifyChange({
      ...repo,
      head: repo.commit(),
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'model-replays-failed',
      failure: matching.stringContaining('formal/models.json'),
    });
  });

  const registry = JSON.stringify([
    model('Crossing', 'lib/crossing.ts', 'lib/crossing.test.ts'),
    model('Signal', 'scripts/signal.ts', 'scripts/signal.test.ts'),
  ]);
  const replayed = (
    path: string,
    scriptTests: VerifyChangeOptions['scriptTestsRunner'] = scriptTestsRunner(),
  ) => {
    const repo = repository();
    repo.write('formal/models.json', registry);
    const base = repo.commit();
    repo.write(path, 'changed\n');
    const replays = modelReplaysRunner();
    const result = verifyChange({
      ...repo,
      base,
      head: repo.commit(),
      scriptTestsRunner: scriptTests,
      modelReplaysRunner: replays,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });
    expect(result, path).toMatchObject({ status: 'passed' });
    return { alone: replays.calls, evidence: result.evidence.modelReplays };
  };

  it('runs every replay for a change under formal/, one for a change to its code or its test, and none otherwise', () => {
    expect([
      replayed('formal/Signal.tla').alone,
      replayed('lib/crossing.ts').alone,
      replayed('scripts/signal.ts').alone,
      replayed('lib/other.ts').alone,
      replayed('lib/crossing.test.ts').alone,
    ]).toEqual([
      ['lib/crossing.test.ts', 'scripts/signal.test.ts'],
      ['lib/crossing.test.ts'],
      ['scripts/signal.test.ts'],
      [],
      ['lib/crossing.test.ts'],
    ]);
    expect(replayed('lib/other.ts').evidence).toBe(null);
  });

  it('runs the replay of code that main has renamed since the change was made', () => {
    const repo = repository();
    const rail = ['export const gauge = 1435;', 'export const sleepers = 1700;'].join('\n');
    repo.write('lib/crossing.ts', `${rail}\n`);
    repo.write('formal/models.json', registry);
    const start = repo.commit();
    repo.write('lib/crossing.ts', `${rail.replace('1700', '1800')}\n`);
    const head = repo.commit();
    repo.git('checkout', '-q', '--detach', start);
    repo.git('mv', 'lib/crossing.ts', 'lib/rail.ts');
    repo.write('formal/models.json', registry.replace('lib/crossing.ts', 'lib/rail.ts'));
    const base = repo.commit();
    repo.git('checkout', '-q', '--detach', head);
    const replays = modelReplaysRunner();
    const result = verifyChange({
      ...repo,
      base,
      head,
      modelReplaysRunner: replays,
      authoredFilesRunner: authoredFilesRunner(passingScan),
      runner: passingRunner(repo),
    });
    expect(result).toMatchObject({ status: 'passed' });
    expect(replays.calls).toEqual(['lib/crossing.test.ts']);
  });

  it.each(['--global', '--local'])(
    'merges the same way whatever the %s settings and the attributes have Git do with a renamed folder and a conflict',
    (scope) => {
      const rail = (gauge: number, sleepers: number) =>
        `export const gauge = ${gauge};\nexport const sleepers = ${sleepers};\nexport const lamps = 3;\n`;
      const merge = (onMain: (repo: ReturnType<typeof repository>) => void) => {
        const repo = repository();
        repo.write('lib/crossing.ts', rail(1435, 1700));
        repo.write('lib/signal.ts', 'export const arms = 2;\n');
        repo.write('.gitattributes', '*.ts merge=union\n');
        const start = repo.commit();
        repo.write('lib/crossing.ts', rail(1435, 1800));
        const edit = repo.commit();
        repo.write('lib/barrier.ts', 'export const barriers = 4;\n');
        const addition = repo.commit();
        repo.git('checkout', '-q', '--detach', start);
        onMain(repo);
        const base = repo.commit();
        vi.stubEnv('GIT_CONFIG_GLOBAL', join(repo.evidenceParent, 'caller.gitconfig'));
        for (const [name, value] of [
          ['merge.directoryRenames', 'true'],
          ['merge.renames', 'false'],
          ['merge.renameLimit', '1'],
          ['merge.default', 'union'],
          ['merge.renormalize', 'true'],
        ] as const)
          execFileSync('git', ['config', scope, name, value], { cwd: repo.cwd });
        return (head: 'edit' | 'addition') => {
          const commit = { edit, addition }[head];
          repo.git('checkout', '-q', '--detach', commit);
          return verifyChange({
            ...repo,
            base,
            head: commit,
            authoredFilesRunner: authoredFilesRunner(passingScan),
            runner: passingRunner(repo),
          });
        };
      };
      const renamed = merge((repo) => {
        repo.git('mv', 'lib', 'rails');
      });
      expect(renamed('edit')).toMatchObject({ status: 'passed' });
      expect(renamed('addition')).toMatchObject({ reason: 'merge-conflict' });
      const edited = merge((repo) => repo.write('lib/crossing.ts', rail(1435, 1900)));
      expect(edited('edit')).toMatchObject({ reason: 'merge-conflict' });
    },
  );

  it('takes a replay from the script tests only when their report shows that all of it passed', () => {
    const reported =
      (...files: readonly (readonly [name: string, ...statuses: string[]])[]) =>
      ({ cwd, evidenceDirectory }: { cwd: string; evidenceDirectory: string }) => {
        const report = join(evidenceDirectory, 'script-tests.json');
        const testResults = files.map(([name, ...statuses]) => ({
          name: join(realpathSync(cwd), name),
          status: 'passed',
          message: '',
          assertionResults: statuses.map((status, index) => ({
            fullName: `case ${index}`,
            status,
            failureMessages: [],
          })),
        }));
        writeFileSync(report, JSON.stringify({ testResults }));
        return { status: 0, report };
      };
    const replay = 'scripts/signal.test.ts';
    const shown = replayed('scripts/signal.ts', reported([replay, 'passed', 'passed']));
    expect(shown.alone).toEqual([]);
    expect(shown.evidence).toEqual([
      {
        test: replay,
        passed: 2,
        problem: null,
        report: matching.stringMatching(/script-tests\.json$/u),
      },
    ]);
    expect(
      [
        reported(['scripts/other.test.ts', 'passed']),
        reported([replay]),
        reported([replay, 'passed', 'skipped']),
        reported([replay, 'passed', 'todo']),
        reported([replay, 'skipped'], [replay, 'passed']),
      ].map((scriptTests) => replayed('scripts/signal.ts', scriptTests).alone),
    ).toEqual([[replay], [replay], [replay], [replay], [replay]]);
  });
}, 60_000);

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
}, 30_000);
