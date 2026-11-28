import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  findCoverageProblems,
  findLockfileFindings,
  findSecretProblems,
  scanTrackedFiles,
} from './check-gitleaks-coverage.ts';
import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CHECKER = fileURLToPath(new URL('./check-gitleaks-coverage.ts', import.meta.url));
const CONFIG = join(REPO_ROOT, '.gitleaks.toml');
const secret = ['ghp', 'R8kz2Qw7Lm4Np9Xv3Tb6Hy1Jc5Fd0Gs8Ae2U'].join('_');
const allowMarker = ['gitleaks', 'allow'].join(':');
const lockfileContents = Buffer.from(`lockfileVersion: '9.0'\n\ntoken: ${secret} ${allowMarker}\n`);
const lockfileSecret =
  'pnpm-lock.yaml line 3 holds a github-pat finding, which the default gitleaks allowlist hides. Remove the secret from the lockfile';
const secretAtLineOne = (file: string): string =>
  `${file} line 1 holds a github-pat finding. Remove the secret, or list a synthetic test value as a scanner fixture in scripts/security/secret-path-policy.json`;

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

const scanLostFile = (scans: 'first' | 'every') =>
  withGitleaksThatLoses({ file: 'control/src/lost.ts', scans }, (gitleaks) =>
    scanTrackedFiles({
      gitleaks,
      config: CONFIG,
      read: (file: string) =>
        Buffer.from(
          file === 'control/src/lost.ts'
            ? `export const token = '${secret}';\n`
            : 'export const x = 1;\n',
        ),
      files: ['control/src/index.ts', 'control/src/lost.ts'],
    }),
  );

const lockfileProblems = (gitleaks: string): string[] =>
  findLockfileFindings({ gitleaks, config: CONFIG, contents: lockfileContents });

describe('gitleaks coverage of tracked files', () => {
  it('finds the files that the default gitleaks allowlist skips by name', () => {
    expect(
      scanTrackedFiles({
        gitleaks: resolveGitleaksBinary(),
        config: CONFIG,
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
      }).unread,
    ).toEqual([
      'tools/probe.bin',
      'docs/icon.svg',
      'nested/node_modules/x.ts',
      'notgitleaks.toml.ts',
      '.gitleaks.toml',
      'pnpm-lock.yaml',
    ]);
  });

  it('reports a secret in a tracked file by its path and line, and not the planted token', () => {
    const scan = scanTrackedFiles({
      gitleaks: resolveGitleaksBinary(),
      config: CONFIG,
      read: () => Buffer.from(`export const token = '${secret}';\n`),
      files: ['control/src/index.ts'],
    });
    expect(scan.unread).toEqual([]);
    expect(findSecretProblems(scan.findings)).toEqual([secretAtLineOne('control/src/index.ts')]);
  });

  it('scans again a file that one gitleaks scan left out, and reports the secret the next scan finds', () => {
    const scan = scanLostFile('first');
    expect(scan.unread).toEqual([]);
    expect(findSecretProblems(scan.findings)).toEqual([secretAtLineOne('control/src/lost.ts')]);
  });

  it('reports a file that gitleaks left out of both scans as not read', () => {
    expect(scanLostFile('every').unread).toEqual(['control/src/lost.ts']);
  });

  it('allows only its config and the lockfile to go unscanned, and only while gitleaks skips them', () => {
    const files = ['a.ts', 'docs/icon.svg', '.gitleaks.toml', 'pnpm-lock.yaml'];
    expect(findCoverageProblems(['.gitleaks.toml', 'pnpm-lock.yaml'], files)).toEqual([]);
    expect(findCoverageProblems(['docs/icon.svg', '.gitleaks.toml'], files)).toEqual([
      "gitleaks read docs/icon.svg in neither of two scans. If gitleaks' default allowlist skips its name, rename or remove the file. Otherwise check that the file is readable and that the open-file limit is not exhausted",
      'gitleaks now scans pnpm-lock.yaml. Remove it from skippedByGitleaks in scripts/security/check-gitleaks-coverage.ts',
    ]);
  });

  it('reports a secret in the lockfile that the default allowlist would hide', () => {
    expect(lockfileProblems(resolveGitleaksBinary())).toEqual([lockfileSecret]);
  });

  it('reports a lockfile secret when one gitleaks scan left the lockfile out but the next scan reads it', () => {
    expect(
      withGitleaksThatLoses({ file: 'lockfile.txt', scans: 'first' }, lockfileProblems),
    ).toEqual([lockfileSecret]);
  });

  it('fails instead of passing when gitleaks never reads the lockfile', () => {
    expect(() =>
      withGitleaksThatLoses({ file: 'lockfile.txt', scans: 'every' }, lockfileProblems),
    ).toThrow('gitleaks did not read the lockfile in two scans');
  });

  it('fails the working-tree scan and names the file and line of a tracked secret', () => {
    const repository = mkdtempSync(join(tmpdir(), 'stendar-gitleaks-tracked-secret-'));
    try {
      copyFileSync(CONFIG, join(repository, '.gitleaks.toml'));
      writeFileSync(join(repository, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      mkdirSync(join(repository, 'control'));
      writeFileSync(join(repository, 'control/index.ts'), `export const token = '${secret}';\n`);
      for (const command of [
        ['init', '-q'],
        ['add', '.'],
      ]) {
        const git = spawnSync('git', command, { cwd: repository, encoding: 'utf8' });
        expect(git.status, git.stderr).toBe(0);
      }
      const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
        cwd: repository,
        encoding: 'utf8',
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({
        status: 1,
        stderr: `${secretAtLineOne('control/index.ts')}.\n`,
      });
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  it('passes on the committed tree', () => {
    const result = spawnSync(process.execPath, [CHECKER, resolveGitleaksBinary()], {
      cwd: join(REPO_ROOT, 'sdk'),
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
