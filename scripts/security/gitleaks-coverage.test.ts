import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
const lockfileToken = ['ghp', 'R8kz2Qw7Lm4Np9Xv3Tb6Hy1Jc5Fd0Gs8Ae2U'].join('_');
const lockfileContents = Buffer.from(
  `lockfileVersion: '9.0'\n\ntoken: ${lockfileToken} ${['gitleaks', 'allow'].join(':')}\n`,
);

function withGitleaksThatLoses<T>(
  { file, scans }: { readonly file: string; readonly scans: 'first' | 'every' },
  run: (gitleaks: string) => T,
): T {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-loses-'));
  try {
    const gitleaks = join(directory, 'gitleaks');
    const lose =
      scans === 'first'
        ? `if [ ! -e '${directory}/lost' ]; then : > '${directory}/lost'; rm -f "$2/${file}"; fi`
        : `rm -f "$2/${file}"`;
    writeFileSync(gitleaks, `#!/bin/sh\n${lose}\nexec '${resolveGitleaksBinary()}' "$@"\n`, {
      mode: 0o700,
    });
    return run(gitleaks);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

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

  it('does not report a file that one gitleaks scan left out but the next scan reads', () => {
    expect(
      withGitleaksThatLoses({ file: 'control/src/lost.ts', scans: 'first' }, (gitleaks) =>
        findUnscannedFiles({
          gitleaks,
          config: join(REPO_ROOT, '.gitleaks.toml'),
          read: () => Buffer.from('export const x = 1;\n'),
          files: ['control/src/index.ts', 'control/src/lost.ts', 'docs/icon.svg'],
        }),
      ),
    ).toEqual(['docs/icon.svg']);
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
    expect(
      findLockfileFindings({
        gitleaks: resolveGitleaksBinary(),
        config: join(REPO_ROOT, '.gitleaks.toml'),
        contents: lockfileContents,
      }),
    ).toEqual([
      'pnpm-lock.yaml line 3 holds a github-pat finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile',
    ]);
  });

  it('reports a lockfile secret when one gitleaks scan left the lockfile out but the next scan reads it', () => {
    expect(
      withGitleaksThatLoses({ file: 'lockfile.txt', scans: 'first' }, (gitleaks) =>
        findLockfileFindings({
          gitleaks,
          config: join(REPO_ROOT, '.gitleaks.toml'),
          contents: lockfileContents,
        }),
      ),
    ).toEqual([
      'pnpm-lock.yaml line 3 holds a github-pat finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile',
    ]);
  });

  it('fails instead of passing when gitleaks never reads the lockfile', () => {
    expect(() =>
      withGitleaksThatLoses({ file: 'lockfile.txt', scans: 'every' }, (gitleaks) =>
        findLockfileFindings({
          gitleaks,
          config: join(REPO_ROOT, '.gitleaks.toml'),
          contents: lockfileContents,
        }),
      ),
    ).toThrow('gitleaks did not read the lockfile in two scans');
  });

  it('passes on the committed tree', () => {
    const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
      cwd: join(REPO_ROOT, 'sdk'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
