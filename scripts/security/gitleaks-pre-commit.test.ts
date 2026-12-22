import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { assert, describe, expect, it } from 'vitest';

import { resolveGitleaksBinary } from './pinned-gitleaks.ts';

const PRE_COMMIT_HOOK = fileURLToPath(new URL('../../.githooks/pre-commit', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const artifacts = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    checksums: Schema.Record(Schema.String, Schema.String),
  }),
)(JSON.parse(readFileSync(new URL('./gitleaks-artifacts.json', import.meta.url), 'utf8')));

function expectedArtifact(osArch: string) {
  const extension = osArch.startsWith('windows_') ? 'zip' : 'tar.gz';
  return {
    archive: `gitleaks_${artifacts.version}_${osArch}.${extension}`,
    sha256: artifacts.checksums[osArch],
  };
}

function runHookBash(
  script: string,
  ...args: readonly string[]
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    'bash',
    [
      '-c',
      ['set -euo pipefail', 'source ./.githooks/pre-commit', script].join('\n'),
      'gitleaks-hook-test',
      ...args,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    },
  );

  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('gitleaks pre-commit platform install', () => {
  it('does not hardcode a single linux_x64 download URL', () => {
    const preCommit = readFileSync(PRE_COMMIT_HOOK, 'utf8');

    expect(preCommit).not.toMatch(
      /^GITLEAKS_URL="https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\/v\$\{GITLEAKS_VERSION\}\/gitleaks_\$\{GITLEAKS_VERSION\}_linux_x64\.tar\.gz"$/m,
    );
    expect(preCommit).toContain('normalize_gitleaks_os_arch');
    expect(preCommit).toContain('gitleaks_artifact_for');
    expect(preCommit).toContain('resolve_gitleaks_install_target');
  });

  it('maps common developer uname pairs to gitleaks release assets', () => {
    const cases: Array<{ unameS: string; unameM: string; osArch: string }> = [
      { unameS: 'Linux', unameM: 'x86_64', osArch: 'linux_x64' },
      { unameS: 'Linux', unameM: 'aarch64', osArch: 'linux_arm64' },
      { unameS: 'Darwin', unameM: 'x86_64', osArch: 'darwin_x64' },
      { unameS: 'Darwin', unameM: 'arm64', osArch: 'darwin_arm64' },
      { unameS: 'MINGW64_NT-10.0-19045', unameM: 'x86_64', osArch: 'windows_x64' },
      { unameS: 'MSYS_NT-10.0', unameM: 'aarch64', osArch: 'windows_arm64' },
    ];

    for (const { unameS, unameM, osArch } of cases) {
      const pinned = expectedArtifact(osArch);
      expect(pinned).toBeDefined();

      const result = runHookBash(
        [
          'os_arch="$(normalize_gitleaks_os_arch "$1" "$2")"',
          'printf "%s\\n" "${os_arch}"',
          'gitleaks_artifact_for "${os_arch}"',
        ].join('\n'),
        unameS,
        unameM,
      );

      expect(result.status, result.stderr).toBe(0);
      const [resolvedOsArch, archive, sha256] = result.stdout.trim().split('\n');
      expect(resolvedOsArch).toBe(osArch);
      expect(archive).toBe(pinned.archive);
      expect(sha256).toBe(pinned.sha256);
    }
  });

  it('rejects unsupported platforms instead of falling back to linux_x64', () => {
    const result = runHookBash(
      [
        'if normalize_gitleaks_os_arch FreeBSD amd64; then',
        '  echo unexpectedly-supported',
        '  exit 0',
        'fi',
        'echo unsupported',
      ].join('\n'),
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('unsupported');
  });

  it('resolves the host platform to a non-empty install URL with matching checksum', () => {
    const result = runHookBash(
      [
        'resolve_gitleaks_install_target',
        'printf "%s\\n" "${GITLEAKS_OS_ARCH}"',
        'printf "%s\\n" "${GITLEAKS_ARCHIVE}"',
        'printf "%s\\n" "${GITLEAKS_SHA256}"',
        'printf "%s\\n" "${GITLEAKS_URL}"',
        'printf "%s\\n" "${GITLEAKS_BIN}"',
      ].join('\n'),
    );

    expect(result.status, result.stderr).toBe(0);
    const [osArch, archive, sha256, url, bin] = result.stdout.trim().split('\n');
    assert(osArch !== undefined && url !== undefined && bin !== undefined);
    const pinned = expectedArtifact(osArch);

    expect(pinned).toBeDefined();
    expect(archive).toBe(pinned.archive);
    expect(sha256).toBe(pinned.sha256);
    expect(url).toBe(
      `https://github.com/gitleaks/gitleaks/releases/download/v${artifacts.version}/${pinned.archive}`,
    );
    expect(url.endsWith(pinned.archive)).toBe(true);
    expect(bin.length).toBeGreaterThan(0);
    if (osArch.startsWith('windows_')) {
      expect(bin.endsWith('gitleaks.exe')).toBe(true);
    } else {
      expect(bin.endsWith('gitleaks')).toBe(true);
    }
  });
});

describe('gitleaks pre-commit fingerprint list', () => {
  it('refuses to scan while a .gitleaksignore exists in the checkout, staged or not', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar pre-commit ignore '));
    try {
      const refuse = () => runHookBash('REPO_ROOT="$1"; refuse_gitleaks_ignore', root);
      expect(refuse().status).toBe(0);
      writeFileSync(join(root, '.gitleaksignore'), 'abc:clean.ts:generic-api-key:1\n');
      const refused = refuse();
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        `gitleaks pre-commit: delete ${root}/.gitleaksignore, because gitleaks skips every finding it lists even when it is not staged.`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gitleaks pre-commit staged scan', () => {
  it('reports a staged secret that carries an inline allow marker', () => {
    const repository = mkdtempSync(join(tmpdir(), 'stendar-pre-commit-marker-'));
    try {
      const git = (args: string[]) => spawnSync('git', args, { cwd: repository }).status;
      expect(git(['init', '--quiet'])).toBe(0);
      const token = ['ghp', 'R8kz2Qw7Lm4Np9Xv3Tb6Hy1Jc5Fd0Gs8Ae2U'].join('_');
      writeFileSync(
        join(repository, 'leak.ts'),
        `export const token = '${token}'; ${['gitleaks', 'allow'].join(':')}\n`,
      );
      expect(git(['add', 'leak.ts'])).toBe(0);
      const scan = runHookBash(
        ['REPO_ROOT="$1"', 'CONFIG_PATH="$2"', 'GITLEAKS_BIN="$3"', 'scan_staged'].join('\n'),
        repository,
        join(REPO_ROOT, '.gitleaks.toml'),
        resolveGitleaksBinary(),
      );
      expect(scan.status, `${scan.stdout}\n${scan.stderr}`).toBe(1);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });
});

describe('gitleaks pre-commit first run', () => {
  it('exits 0 for a clean staged file when the pinned gitleaks binary is not cached yet and leaves no download directory behind', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-pre-commit-first-run-'));
    const repository = join(root, 'repository');
    const hookTmp = join(root, 'tmp');
    const hookEnv = {
      ...Object.fromEntries(
        [
          'PATH',
          'HOME',
          'HTTPS_PROXY',
          'https_proxy',
          'HTTP_PROXY',
          'http_proxy',
          'NO_PROXY',
          'no_proxy',
          'CURL_CA_BUNDLE',
          'SSL_CERT_FILE',
        ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
      ),
      TMPDIR: hookTmp,
    };
    const gitStatus = (args: string[]) =>
      spawnSync('git', args, { cwd: repository, encoding: 'utf8', env: hookEnv }).status;
    try {
      mkdirSync(repository);
      mkdirSync(hookTmp);
      mkdirSync(join(repository, '.githooks'));
      copyFileSync(PRE_COMMIT_HOOK, join(repository, '.githooks/pre-commit'));
      cpSync(join(REPO_ROOT, 'scripts', 'security'), join(repository, 'scripts', 'security'), {
        recursive: true,
      });
      copyFileSync(join(REPO_ROOT, '.gitleaks.toml'), join(repository, '.gitleaks.toml'));
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(repository, 'node_modules'));
      writeFileSync(join(repository, '.gitignore'), 'node_modules\nscripts/\n');
      expect(gitStatus(['init', '--quiet'])).toBe(0);
      expect(gitStatus(['config', 'user.name', 'Stendar'])).toBe(0);
      expect(
        gitStatus(['config', 'user.email', '216351538+StendarCorp@users.noreply.github.com']),
      ).toBe(0);
      expect(gitStatus(['add', '.gitignore', '.gitleaks.toml'])).toBe(0);
      expect(gitStatus(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'seed'])).toBe(0);
      writeFileSync(join(repository, 'clean.ts'), 'export const x = 1;\n');
      expect(gitStatus(['add', 'clean.ts'])).toBe(0);

      const target = spawnSync(
        'bash',
        [
          '-c',
          'source ./.githooks/pre-commit; resolve_gitleaks_install_target; printf "%s" "$GITLEAKS_BIN"',
        ],
        { cwd: repository, encoding: 'utf8', env: hookEnv },
      );
      expect(target.status, target.stderr).toBe(0);
      const gitleaksBin = target.stdout;
      expect(gitleaksBin.startsWith(repository)).toBe(true);
      expect(existsSync(gitleaksBin)).toBe(false);

      const hook = spawnSync('bash', ['./.githooks/pre-commit'], {
        cwd: repository,
        encoding: 'utf8',
        timeout: 110_000,
        env: hookEnv,
      });

      expect(hook.status, `${hook.stdout}\n${hook.stderr}`).toBe(0);
      expect(readdirSync(dirname(gitleaksBin))).toEqual([basename(gitleaksBin)]);
      expect(readdirSync(hookTmp)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('gitleaks pre-commit concurrent first installs', () => {
  const installsAtOnce = 8;
  const version = 'fixture-version';
  const installAtOnce = async (input: { readonly tamperedArchive?: boolean } = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-pre-commit-install-race-'));
    try {
      const repository = join(root, 'repository');
      const arrivals = join(root, 'arrivals');
      const hookTmp = join(root, 'tmp');
      const archive = join(root, 'archive');
      const security = join(repository, 'scripts', 'security');
      for (const directory of [security, arrivals, hookTmp])
        mkdirSync(directory, { recursive: true });
      expect(spawnSync('git', ['init', '--quiet'], { cwd: repository }).status).toBe(0);
      copyFileSync(PRE_COMMIT_HOOK, join(repository, 'pre-commit'));
      copyFileSync(
        join(REPO_ROOT, 'scripts/security/gitleaks-artifact.ts'),
        join(security, 'gitleaks-artifact.ts'),
      );

      const scanner = `#!/bin/sh\nprintf '%s\\n' '${version}'\n`;
      writeFileSync(join(root, 'gitleaks'), scanner);
      expect(spawnSync('tar', ['-czf', archive, 'gitleaks'], { cwd: root }).status).toBe(0);
      const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
      if (input.tamperedArchive) writeFileSync(archive, 'tampered', { flag: 'a' });
      writeFileSync(
        join(security, 'gitleaks-artifacts.json'),
        JSON.stringify({
          version,
          checksums: Object.fromEntries(
            ['linux_x64', 'linux_arm64', 'darwin_x64', 'darwin_arm64'].map((platform) => [
              platform,
              sha256,
            ]),
          ),
        }),
      );

      const installs = await Promise.all(
        Array.from({ length: installsAtOnce }, async () => {
          const install = spawn(
            'bash',
            [
              '-c',
              [
                'source ./pre-commit',
                'download_file() { cp "$ARCHIVE" "$2"; }',
                'mv() {',
                '  mktemp "$ARRIVALS/XXXXXX" > /dev/null',
                '  local tries=0',
                '  while [ "$(ls "$ARRIVALS" | wc -l)" -lt "$EXPECTED_ARRIVALS" ] && [ "$tries" -lt 300 ]; do',
                '    tries=$((tries + 1))',
                '    sleep 0.1',
                '  done',
                '  command mv "$@"',
                '}',
                'install_gitleaks',
                '"${GITLEAKS_BIN}" version',
              ].join('\n'),
            ],
            {
              cwd: repository,
              env: {
                PATH: process.env.PATH,
                HOME: root,
                TMPDIR: hookTmp,
                ARCHIVE: archive,
                ARRIVALS: arrivals,
                EXPECTED_ARRIVALS: String(installsAtOnce),
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          install.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
          });
          install.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          const status = await new Promise<number | null>((resolve, reject) => {
            install.once('error', reject);
            install.once('close', resolve);
          });
          return { status, reported: stdout.trim().split('\n').at(-1), stderr };
        }),
      );
      return {
        installs,
        scanner,
        leftInTemporaryDirectory: readdirSync(hookTmp),
        toolFiles: readdirSync(join(repository, '.git', 'tools'), {
          recursive: true,
          withFileTypes: true,
        })
          .filter((entry) => !entry.isDirectory())
          .map((entry) => ({
            name: entry.name,
            contents: readFileSync(join(entry.parentPath, entry.name), 'utf8'),
          })),
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('gives every install that starts on a cold cache the verified binary and leaves only that binary', async () => {
    const result = await installAtOnce();

    expect(result.installs).toEqual(
      Array.from({ length: installsAtOnce }, () => ({
        status: 0,
        reported: version,
        stderr: '',
      })),
    );
    expect(result.toolFiles).toEqual([{ name: 'gitleaks', contents: result.scanner }]);
    expect(result.leftInTemporaryDirectory).toEqual([]);
  }, 60_000);

  it('refuses an archive that does not match the pinned checksum and leaves nothing behind', async () => {
    const result = await installAtOnce({ tamperedArchive: true });

    for (const install of result.installs) {
      expect(install.status).toBe(1);
      expect(install.reported).toContain('FAILED');
    }
    expect(result.toolFiles).toEqual([]);
    expect(result.leftInTemporaryDirectory).toEqual([]);
  }, 60_000);
});

describe('gitleaks config', () => {
  it('detects a committed credential secret while retaining narrow source-fixture allowlists', () => {
    const repository = mkdtempSync(join(tmpdir(), 'stendar-credential-secret-scan-'));
    try {
      copyFileSync(join(REPO_ROOT, '.gitleaks.toml'), join(repository, '.gitleaks.toml'));
      mkdirSync(join(repository, 'fixtures'), { recursive: true });
      writeFileSync(
        join(repository, 'fixtures', 'credential-leak.txt'),
        `stendar_credential_ncr_${'a'.repeat(32)}_${'A'.repeat(43)}\n`,
      );
      expect(spawnSync('git', ['init', '--quiet'], { cwd: repository }).status).toBe(0);
      expect(spawnSync('git', ['config', 'user.name', 'Stendar'], { cwd: repository }).status).toBe(
        0,
      );
      expect(
        spawnSync(
          'git',
          ['config', 'user.email', '216351538+StendarCorp@users.noreply.github.com'],
          {
            cwd: repository,
          },
        ).status,
      ).toBe(0);
      expect(spawnSync('git', ['add', '.'], { cwd: repository }).status).toBe(0);
      expect(
        spawnSync('git', ['commit', '--quiet', '-m', 'credential fixture'], {
          cwd: repository,
        }).status,
      ).toBe(0);

      const scanned = spawnSync(
        resolveGitleaksBinary(),
        [
          'git',
          '--config',
          join(repository, '.gitleaks.toml'),
          '--redact',
          '--no-banner',
          '--exit-code',
          '17',
        ],
        { cwd: repository, encoding: 'utf8' },
      );

      expect(scanned.status, `${scanned.stdout}\n${scanned.stderr}`).toBe(17);
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  });

  const canonical = [
    'stendar_credential_',
    'ncr_c0166d1dd3c70d2a2db7e7bbb6f1f9e4_',
    'Kz-JKgq8XQBnekmYQqZmdcJ-2Y_rw02EG6uzLLJ-0zo',
  ].join('');
  const withdrawIdempotencyKey = ['withdraw', 'key', '1'].join('-');

  const scanCredentialFixture = (input: {
    readonly path: string;
    readonly contents: string;
    readonly mode?: 'git' | 'dir';
  }): number | null => {
    const repository = mkdtempSync(join(tmpdir(), 'stendar-canonical-credential-fixture-'));
    try {
      copyFileSync(join(REPO_ROOT, '.gitleaks.toml'), join(repository, '.gitleaks.toml'));
      const fixturePath = join(repository, input.path);
      const fixtureDirectory = dirname(fixturePath);
      mkdirSync(fixtureDirectory, { recursive: true });
      writeFileSync(fixturePath, `${input.contents}\n`);
      expect(spawnSync('git', ['init', '--quiet'], { cwd: repository }).status).toBe(0);
      expect(spawnSync('git', ['config', 'user.name', 'Stendar'], { cwd: repository }).status).toBe(
        0,
      );
      expect(
        spawnSync(
          'git',
          ['config', 'user.email', '216351538+StendarCorp@users.noreply.github.com'],
          {
            cwd: repository,
          },
        ).status,
      ).toBe(0);
      if (input.mode !== 'dir') {
        expect(spawnSync('git', ['add', '.'], { cwd: repository }).status).toBe(0);
        expect(
          spawnSync('git', ['commit', '--quiet', '-m', 'credential fixtures'], {
            cwd: repository,
          }).status,
        ).toBe(0);
      }

      const scanned = spawnSync(
        resolveGitleaksBinary(),
        [
          input.mode ?? 'git',
          ...(input.mode === 'dir' ? [repository] : []),
          '--config',
          join(repository, '.gitleaks.toml'),
          '--redact',
          '--no-banner',
          '--exit-code',
          '17',
        ],
        { cwd: repository, encoding: 'utf8' },
      );

      return scanned.status;
    } finally {
      rmSync(repository, { recursive: true, force: true });
    }
  };

  it('allows the canonical credential fixture only at its canonical path', () => {
    expect(
      scanCredentialFixture({
        path: 'control/tests/dispatcher-interface.test.ts',
        contents: canonical,
      }),
    ).toBe(0);
  });

  it('allows the canonical fixture at its canonical path under an absolute directory scan root', () => {
    expect(
      scanCredentialFixture({
        path: 'control/tests/dispatcher-interface.test.ts',
        contents: canonical,
        mode: 'dir',
      }),
    ).toBe(0);
  });

  it('detects a different credential at the canonical fixture path', () => {
    expect(
      scanCredentialFixture({
        path: 'control/tests/dispatcher-interface.test.ts',
        contents: `stendar_credential_ncr_${'b'.repeat(32)}_${'B'.repeat(43)}`,
      }),
    ).toBe(17);
  });

  it('detects the canonical credential at a different path', () => {
    expect(
      scanCredentialFixture({
        path: 'fixtures/canonical-credential.txt',
        contents: canonical,
      }),
    ).toBe(17);
  });

  it('detects the synthetic withdraw idempotency key in product source', () => {
    expect(
      scanCredentialFixture({
        path: 'control/src/actions/assembly.ts',
        contents: `idempotencyKey: '${withdrawIdempotencyKey}'`,
      }),
    ).toBe(17);
  });

  it('detects the synthetic withdraw idempotency key in a different internal test', () => {
    expect(
      scanCredentialFixture({
        path: 'apps/local-runtime/tests/redesign/actions-plans.test.ts',
        contents: `idempotencyKey: '${withdrawIdempotencyKey}'`,
      }),
    ).toBe(17);
  });
});
