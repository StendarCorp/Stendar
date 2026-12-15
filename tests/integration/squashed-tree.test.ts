import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { verifyChange } from '../../scripts/ci/verify-change.ts';
import { privateClassifiedPaths } from '../../scripts/open-source/check-readiness-classifications.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const checkTimeout = 1_200_000;

let copy: string;
let evidenceParent: string;
const commitIdentity = [
  '-c',
  'user.name=Stendar',
  '-c',
  'user.email=squashed-tree@example.invalid',
];

function git(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function packageDependencyDirectories() {
  return git(root, ['ls-files', '-z', '--', '*package.json'])
    .split('\0')
    .filter(Boolean)
    .map((file) => join(dirname(file), 'node_modules'))
    .filter((directory) => directory !== 'node_modules' && existsSync(join(root, directory)));
}

function runCheck(script: string) {
  const result = spawnSync(process.execPath, [script], {
    cwd: copy,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: checkTimeout,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('the squashed public tree', () => {
  beforeAll(() => {
    copy = mkdtempSync(join(tmpdir(), 'stendar-squashed-tree-'));
    evidenceParent = mkdtempSync(join(tmpdir(), 'stendar-squashed-evidence-'));
    execFileSync('tar', ['-x', '-C', copy], {
      input: execFileSync('git', ['archive', '--format=tar', 'HEAD'], {
        cwd: root,
        maxBuffer: 512 * 1024 * 1024,
      }),
      maxBuffer: 64 * 1024 * 1024,
    });
    const privatePaths = privateClassifiedPaths(copy);
    for (const path of privatePaths) {
      rmSync(join(copy, path), { recursive: true, force: true });
    }
    git(copy, ['init', '--quiet']);
    git(copy, ['add', '--all']);
    git(copy, [...commitIdentity, 'commit', '--quiet', '--no-verify', '-m', 'squashed tree']);
    if (git(copy, ['rev-list', '--count', 'HEAD']).trim() !== '1') {
      throw new Error('the squashed copy must hold exactly one commit');
    }
    const leftover = privatePaths.filter((path) => existsSync(join(copy, path)));
    if (leftover.length) {
      throw new Error(`the squashed copy still holds private paths: ${leftover.join(', ')}`);
    }
    execFileSync('cp', ['-al', join(root, 'node_modules'), join(copy, 'node_modules')]);
    for (const directory of packageDependencyDirectories()) {
      execFileSync('cp', ['-a', join(root, directory), join(copy, directory)]);
    }
    const publicBuild = privatePaths.length === 0 && privateClassifiedPaths(root).length === 0;
    vi.stubEnv('TURBO_CACHE_DIR', join(publicBuild ? root : copy, '.turbo', 'cache'));
    vi.stubEnv('TURBO_CACHE', 'local:r');
    vi.stubEnv('NODE_COMPILE_CACHE', join(evidenceParent, 'node-compile-cache'));
  }, checkTimeout);

  afterAll(() => {
    vi.unstubAllEnvs();
    if (copy) rmSync(copy, { recursive: true, force: true });
    if (evidenceParent) rmSync(evidenceParent, { recursive: true, force: true });
  });

  it(
    'passes the authored-files check without any earlier history',
    () => {
      const result = runCheck('scripts/security/check-authored-files.ts');
      expect(result.status, result.output).toBe(0);
    },
    checkTimeout,
  );

  it(
    'passes verify:change for a change made on top of the squashed commit',
    () => {
      const base = git(copy, ['rev-parse', 'HEAD']).trim();
      appendFileSync(join(copy, 'CONTRIBUTING.md'), '\nThank you for helping with Stendar.\n');
      git(copy, [...commitIdentity, 'commit', '--quiet', '--no-verify', '--all', '-m', 'change']);
      const head = git(copy, ['rev-parse', 'HEAD']).trim();
      const passing = () => ({ status: 0 });
      try {
        const result = verifyChange({
          cwd: copy,
          base,
          head,
          evidenceParent,
          runner: () => {
            const verifier = mkdtempSync(join(evidenceParent, 'verifier-'));
            writeFileSync(join(verifier, 'manifest.json'), JSON.stringify({ result: 'passed' }));
            return { status: 0, stdout: `VERIFY_STENDAR_EVIDENCE=${verifier}\n` };
          },
          formatRunner: passing,
          lintRunner: passing,
          typecheckRunner: passing,
          typeAwareLintRunner: passing,
          integrationRunner: passing,
          installRunner: passing,
        });
        expect(result).toMatchObject({ status: 'passed', reason: 'full-verifier-passed' });
      } finally {
        git(copy, ['reset', '--quiet', '--hard', base]);
      }
    },
    checkTimeout,
  );
});
