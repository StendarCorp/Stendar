import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  findCoverageProblems,
  findLockfileFindings,
  findUnscannedFiles,
} from './check-gitleaks-coverage.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHECKER = fileURLToPath(new URL('./check-gitleaks-coverage.ts', import.meta.url));
describe('gitleaks coverage of tracked files', () => {
  it('finds the files that the default gitleaks allowlist skips by name', () => {
    expect(
      findUnscannedFiles({
        gitleaks: resolveGitleaksBinary(),
        config: join(REPO_ROOT, '.gitleaks.toml'),
        read: (file: string) =>
          file === 'tools/probe.bin'
            ? Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])
            : Buffer.from('export const x = 1;\n'),
        files: [
          'control/src/index.ts',
          'tools/probe.bin',
          'docs/icon.svg',
          'nested/node_modules/x.ts',
          'notgitleaks.toml.ts',
          '.gitleaks.toml',
          'pnpm-lock.yaml',
        ],
      }),
    ).toEqual([
      'tools/probe.bin',
      'docs/icon.svg',
      'nested/node_modules/x.ts',
      'notgitleaks.toml.ts',
      '.gitleaks.toml',
      'pnpm-lock.yaml',
    ]);
  });

  it('allows only its config and the lockfile to go unscanned, and only while gitleaks skips them', () => {
    const files = ['a.ts', 'docs/icon.svg', '.gitleaks.toml', 'pnpm-lock.yaml'];
    expect(findCoverageProblems(['.gitleaks.toml', 'pnpm-lock.yaml'], files)).toEqual([]);
    expect(findCoverageProblems(['docs/icon.svg', '.gitleaks.toml'], files)).toEqual([
      'gitleaks skips docs/icon.svg. Its default allowlist skips files by name, so rename or remove the file',
      'gitleaks now scans pnpm-lock.yaml. Remove it from skippedByGitleaks in scripts/security/check-gitleaks-coverage.ts',
    ]);
  });

  it('reports a secret in the lockfile that the default allowlist would hide', () => {
    const token = ['ghp', 'R8kz2Qw7Lm4Np9Xv3Tb6Hy1Jc5Fd0Gs8Ae2U'].join('_');
    expect(
      findLockfileFindings({
        gitleaks: resolveGitleaksBinary(),
        config: join(REPO_ROOT, '.gitleaks.toml'),
        contents: Buffer.from(
          `lockfileVersion: '9.0'\n\ntoken: ${token} ${['gitleaks', 'allow'].join(':')}\n`,
        ),
      }),
    ).toEqual([
      'pnpm-lock.yaml line 3 holds a github-pat finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile',
    ]);
  });

  it('passes on the committed tree', () => {
    const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
      cwd: join(REPO_ROOT, 'sdk'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
