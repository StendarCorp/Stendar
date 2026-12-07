import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { releaseInstallScript } from '../../scripts/ci/release-install-script.ts';
import { isolatedChildEnvironment } from '../isolated-home.js';

const beta = '7';
const version = '0.1.0-beta.7';
const tarball = `stendar-${version}-linux-x64.tar.gz`;
const repository = 'StendarCorp/Stendar';
const expectedUrl = `https://github.com/${repository}/releases/download/nightly-${version}/${tarball}`;

const scratchRoots: string[] = [];

const scratch = (prefix: string): string => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  scratchRoots.push(directory);
  return directory;
};

afterEach(() => {
  for (const directory of scratchRoots.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const executable = (file: string, body: string): void => {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
};

const realTools = ['sh', 'uname', 'mktemp', 'rm', 'tar', 'gzip', 'sha256sum'] as const;

const toolPath = (tool: string): string =>
  execFileSync('/bin/sh', ['-c', `command -v ${tool}`], {
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: '/usr/bin:/bin' },
  }).trim();

interface Fixture {
  readonly root: string;
  readonly script: string;
  readonly served: string;
  readonly bin: string;
  readonly installRecord: string;
  readonly downloadRecord: string;
  readonly temporary: string;
}

type Downloader = 'curl' | 'wget' | 'failing curl';

const packRelease = (input: {
  readonly root: string;
  readonly served: string;
  readonly installRecord: string;
  readonly marker: string;
}): void => {
  const release = path.join(input.root, 'release', `stendar-${version}`, 'bin');
  mkdirSync(release, { recursive: true });
  executable(
    path.join(release, 'stendar'),
    `#!/bin/sh\n: ${input.marker}\nprintf '%s\\n' "$@" > '${input.installRecord}'\n`,
  );
  execFileSync('tar', [
    '-czf',
    input.served,
    '-C',
    path.join(input.root, 'release'),
    `stendar-${version}`,
  ]);
};

const fixture = (input: {
  readonly downloader: Downloader;
  readonly tampered?: boolean;
}): Fixture => {
  const root = scratch('stendar-install-script-');
  const installRecord = path.join(root, 'install-record');
  const served = path.join(root, tarball);
  packRelease({ root, served, installRecord, marker: 'published' });
  const digest = createHash('sha256').update(readFileSync(served)).digest('hex');
  if (input.tampered === true) packRelease({ root, served, installRecord, marker: 'tampered' });
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const tool of realTools) symlinkSync(toolPath(tool), path.join(bin, tool));
  const downloadRecord = path.join(root, 'download-record');
  const outputFlag = input.downloader === 'wget' ? '-O' : '-o';
  const fetch = `while [ "$#" -gt 1 ]; do if [ "$1" = ${outputFlag} ]; then out=$2; shift; fi; shift; done\nprintf '%s\\n' "$1" > '${downloadRecord}'\n`;
  const serve =
    input.downloader === 'failing curl'
      ? `printf 'curl: (22) The requested URL returned error: 404\\n' >&2\nexit 22\n`
      : `exec ${toolPath('cat')} '${served}' > "$out"\n`;
  executable(
    path.join(bin, input.downloader === 'wget' ? 'wget' : 'curl'),
    `#!/bin/sh\n${fetch}${serve}`,
  );
  const temporary = path.join(root, 'tmp');
  mkdirSync(temporary);
  const script = path.join(root, 'install.sh');
  writeFileSync(
    script,
    releaseInstallScript({ repository, channel: 'nightly', beta, sha256: digest }),
  );
  return { root, script, served, bin, installRecord, downloadRecord, temporary };
};

const run = (input: {
  readonly fixture: Fixture;
  readonly args?: readonly string[];
  readonly script?: string;
}) =>
  spawnSync(path.join(input.fixture.bin, 'sh'), ['-s', '--', ...(input.args ?? [])], {
    input: input.script ?? readFileSync(input.fixture.script, 'utf8'),
    encoding: 'utf8',
    env: {
      ...isolatedChildEnvironment(),
      PATH: input.fixture.bin,
      TMPDIR: input.fixture.temporary,
    },
  });

describe('integration: release install script', () => {
  it('downloads its own release from GitHub and runs that release with stendar install and the arguments the script received', () => {
    const installing = fixture({ downloader: 'curl' });

    const result = run({ fixture: installing, args: ['--system'] });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(installing.downloadRecord, 'utf8')).toBe(`${expectedUrl}\n`);
    expect(readFileSync(installing.installRecord, 'utf8')).toBe('install\n--system\n');
  });

  it('deletes the download after the install finishes', () => {
    const installing = fixture({ downloader: 'curl' });

    const result = run({ fixture: installing });

    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(installing.temporary)).toEqual([]);
  });

  it('downloads with wget when curl is not installed', () => {
    const installing = fixture({ downloader: 'wget' });

    const result = run({ fixture: installing });

    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(installing.downloadRecord, 'utf8')).toBe(`${expectedUrl}\n`);
    expect(readFileSync(installing.installRecord, 'utf8')).toBe('install\n');
  });

  it('stops with the download error and installs nothing when the download fails', () => {
    const installing = fixture({ downloader: 'failing curl' });

    const result = run({ fixture: installing });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('404');
    expect(existsSync(installing.installRecord)).toBe(false);
    expect(readdirSync(installing.temporary)).toEqual([]);
  });

  it('refuses a release with the same layout whose SHA-256 differs from the pinned digest, runs nothing from it and deletes it', () => {
    const installing = fixture({ downloader: 'curl', tampered: true });

    const result = run({ fixture: installing });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('SHA-256');
    expect(existsSync(installing.installRecord)).toBe(false);
    expect(readdirSync(installing.temporary)).toEqual([]);
  });

  it('downloads nothing when the connection drops before the whole script arrives', () => {
    const installing = fixture({ downloader: 'curl' });
    const lines = readFileSync(installing.script, 'utf8').split('\n');
    const lastCall = lines.lastIndexOf('main "$@"');

    const downloadedAfter = Array.from({ length: lastCall }, (_, end) => end + 1).filter((kept) => {
      run({ fixture: installing, script: `${lines.slice(0, kept).join('\n')}\n` });
      return existsSync(installing.downloadRecord);
    });

    expect(downloadedAfter).toEqual([]);
  });

  it('refuses to download on a machine that is not linux x86_64', () => {
    const installing = fixture({ downloader: 'curl' });
    rmSync(path.join(installing.bin, 'uname'));
    executable(
      path.join(installing.bin, 'uname'),
      `#!/bin/sh\n[ "$1" = -s ] && echo Darwin || echo arm64\n`,
    );

    const result = run({ fixture: installing });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('linux-x64');
    expect(existsSync(installing.downloadRecord)).toBe(false);
  });

  it('refuses a repository that is not a GitHub owner and name', () => {
    expect(() =>
      releaseInstallScript({
        repository: "StendarCorp/Stendar'; rm -rf ~; '",
        channel: 'nightly',
        beta,
        sha256: '0'.repeat(64),
      }),
    ).toThrow(/owner\/name/u);
  });

  it('refuses a pinned digest that is not 64 lowercase hex digits', () => {
    expect(() =>
      releaseInstallScript({ repository, channel: 'nightly', beta, sha256: 'A'.repeat(64) }),
    ).toThrow(/64 lowercase hex/u);
  });
});
