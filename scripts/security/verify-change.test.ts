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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assert, beforeAll, describe, expect, it, vi } from 'vitest';

import { recordProcess } from '../../control/src/resources/process-signal.ts';
import { isVerifyChangeEntrypoint, verifyChange } from '../ci/verify-change.ts';
import { exitedProcess } from '../../tests/processes.js';
import {
  advisedCommandsRunner,
  authoredFilesRunner,
  decodeSummary,
  divergedRepository,
  evidencePath,
  fixtureRootPackage,
  formatRunner,
  installRunner,
  lintRunner,
  logErrorNamesRunner,
  passingRunner,
  passingScan,
  readSummary,
  repository,
  repositoryImportClosure,
  scratch,
  staticChecksRunner,
  typeAwareLintRunner,
  typecheckRunner,
  typescriptRepository,
  workspacePackageManager,
  workspaceRoot,
  writeStaticChecks,
} from './verify-change-fixture.ts';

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

function recordingStep(calls: string[], name: string) {
  return () => {
    calls.push(name);
    return { status: 0 };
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
