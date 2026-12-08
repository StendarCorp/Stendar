import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  acquireNode,
  confirmReleaseCommit,
  publishPhonePageHash,
  writeLaunchers,
} from '../../scripts/ci/release-tarball.ts';
import type { NodeArtifact } from '../../scripts/ci/release-tarball.ts';
import { releaseVersion } from '../../scripts/ci/release-plan.ts';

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

const git = (repository: string, args: readonly string[]): string =>
  execFileSync('git', args, {
    cwd: repository,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: repository,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  }).trim();

const fixtureRepository = (): { readonly root: string; readonly onMain: string } => {
  const root = scratch('stendar-release-commit-');
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(path.join(root, 'tracked.txt'), 'main\n');
  git(root, ['add', 'tracked.txt']);
  git(root, ['commit', '--quiet', '-m', 'main commit']);
  const onMain = git(root, ['rev-parse', 'HEAD']);
  git(root, ['update-ref', 'refs/remotes/origin/main', onMain]);
  return { root, onMain };
};

describe('release version stamp', () => {
  it('stamps a positive beta number as 0.1.0-beta.<n>', () => {
    expect(releaseVersion('1')).toBe('0.1.0-beta.1');
    expect(releaseVersion('27')).toBe('0.1.0-beta.27');
  });

  it('refuses a beta number that is not a positive integer without leading zeros', () => {
    for (const beta of ['', '0', '01', '-1', '1.5', '1e2', ' 1', '1\n', 'one', '1/../2']) {
      expect(() => releaseVersion(beta), JSON.stringify(beta)).toThrow(
        'the beta number must be a positive integer without leading zeros',
      );
    }
  });
});

describe('release commit confirmation', () => {
  it('accepts a clean checkout of a full commit that main contains', () => {
    const { root, onMain } = fixtureRepository();

    expect(() => confirmReleaseCommit({ repositoryRoot: root, commit: onMain })).not.toThrow();
  });

  it('refuses an abbreviated commit', () => {
    const { root, onMain } = fixtureRepository();

    expect(() =>
      confirmReleaseCommit({ repositoryRoot: root, commit: onMain.slice(0, 12) }),
    ).toThrow('the release commit must be a full 40-character lowercase commit SHA');
  });

  it('refuses a commit that origin/main does not contain', () => {
    const { root } = fixtureRepository();
    git(root, ['checkout', '--quiet', '-b', 'side']);
    writeFileSync(path.join(root, 'tracked.txt'), 'side\n');
    git(root, ['commit', '--quiet', '-am', 'side commit']);
    const side = git(root, ['rev-parse', 'HEAD']);

    expect(() => confirmReleaseCommit({ repositoryRoot: root, commit: side })).toThrow(
      `release commit ${side} is not on origin/main`,
    );
  });

  it('refuses when the checkout is not the requested commit', () => {
    const { root, onMain } = fixtureRepository();
    writeFileSync(path.join(root, 'tracked.txt'), 'later\n');
    git(root, ['commit', '--quiet', '-am', 'later main commit']);
    git(root, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const head = git(root, ['rev-parse', 'HEAD']);

    expect(() => confirmReleaseCommit({ repositoryRoot: root, commit: onMain })).toThrow(
      `the checkout is at ${head}, not the release commit ${onMain}`,
    );
  });

  it('refuses a checkout with tracked or untracked changes', () => {
    const tracked = fixtureRepository();
    writeFileSync(path.join(tracked.root, 'tracked.txt'), 'edited\n');
    const untracked = fixtureRepository();
    writeFileSync(path.join(untracked.root, 'extra.txt'), 'extra\n');

    for (const { root, onMain } of [tracked, untracked]) {
      expect(() => confirmReleaseCommit({ repositoryRoot: root, commit: onMain })).toThrow(
        'the release checkout has uncommitted changes',
      );
    }
  });
});

const nodeFixtureArtifact = (
  directory: string,
): { readonly archivePath: string; readonly artifact: NodeArtifact } => {
  const root = 'node-v22.23.5-linux-x64';
  mkdirSync(path.join(directory, root, 'bin'), { recursive: true });
  writeFileSync(path.join(directory, root, 'bin', 'node'), '#!/bin/sh\nprintf "v22.23.5\\n"\n');
  chmodSync(path.join(directory, root, 'bin', 'node'), 0o755);
  writeFileSync(path.join(directory, root, 'LICENSE'), 'Node.js license text\n');
  writeFileSync(path.join(directory, root, 'README.md'), 'not shipped\n');
  const archivePath = path.join(directory, `${root}.tar.xz`);
  execFileSync('tar', ['-cJf', archivePath, '-C', directory, root]);
  return {
    archivePath,
    artifact: {
      version: '22.23.5',
      archive: `${root}.tar.xz`,
      root,
      sha256: createHash('sha256').update(readFileSync(archivePath)).digest('hex'),
      url: 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz',
    },
  };
};

describe('bundled Node acquisition', () => {
  it('extracts the Node binary and its license only after the archive matches the committed checksum', async () => {
    const fixture = nodeFixtureArtifact(scratch('stendar-node-archive-'));
    const target = path.join(scratch('stendar-node-target-'), 'node');
    const requested: string[] = [];

    await acquireNode({
      artifact: fixture.artifact,
      directory: target,
      download: (url: string, destination: string) => {
        requested.push(url);
        copyFileSync(fixture.archivePath, destination);
      },
    });

    expect(requested).toEqual([fixture.artifact.url]);
    expect(execFileSync(path.join(target, 'bin', 'node'), { encoding: 'utf8' })).toBe('v22.23.5\n');
    expect(readFileSync(path.join(target, 'LICENSE'), 'utf8')).toBe('Node.js license text\n');
    expect(existsSync(path.join(target, 'README.md'))).toBe(false);
  });

  it('refuses an archive whose SHA-256 differs from the committed checksum and extracts nothing', async () => {
    const fixture = nodeFixtureArtifact(scratch('stendar-node-archive-'));
    const target = path.join(scratch('stendar-node-target-'), 'node');

    await expect(
      acquireNode({
        artifact: { ...fixture.artifact, sha256: '0'.repeat(64) },
        directory: target,
        download: (_url: string, destination: string) => {
          copyFileSync(fixture.archivePath, destination);
        },
      }),
    ).rejects.toThrow(
      `node-v22.23.5-linux-x64.tar.xz does not match the SHA-256 in scripts/security/node-artifacts.json`,
    );
    expect(existsSync(path.join(target, 'bin', 'node'))).toBe(false);
  });

  it('propagates a failed download and extracts nothing', async () => {
    const fixture = nodeFixtureArtifact(scratch('stendar-node-archive-'));
    const target = path.join(scratch('stendar-node-target-'), 'node');

    await expect(
      acquireNode({
        artifact: fixture.artifact,
        directory: target,
        download: () => {
          throw new Error('download failed after retries');
        },
      }),
    ).rejects.toThrow('download failed after retries');
    expect(existsSync(path.join(target, 'bin', 'node'))).toBe(false);
  });
});

const recordingNode = '#!/bin/sh\nfor argument in "$0" "$@"; do printf "%s\\n" "$argument"; done\n';

const fixtureRelease = (): string => {
  const release = path.join(scratch('stendar-launcher-'), 'stendar 0.1.0-beta.1');
  mkdirSync(path.join(release, 'node', 'bin'), { recursive: true });
  writeFileSync(path.join(release, 'node', 'bin', 'node'), recordingNode);
  chmodSync(path.join(release, 'node', 'bin', 'node'), 0o755);
  writeLaunchers(release);
  return release;
};

const launchedLines = (command: string, env: NodeJS.ProcessEnv): readonly string[] => {
  const result = spawnSync(command, ['first argument', '--flag'], { encoding: 'utf8', env });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split('\n').filter((line) => line.length > 0);
};

describe('release launchers', () => {
  it('writes every launcher as an executable file with no group or other write permission', () => {
    const release = fixtureRelease();

    for (const name of ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio']) {
      expect(statSync(path.join(release, 'bin', name)).mode & 0o777, name).toBe(0o755);
    }
  });

  it('runs the bundled Node by absolute path on the CLI entry and both MCP entries with the caller arguments', () => {
    const release = fixtureRelease();
    const env = { PATH: '/usr/bin:/bin' };

    expect(launchedLines(path.join(release, 'bin', 'stendar'), env)).toEqual([
      path.join(release, 'node', 'bin', 'node'),
      path.join(release, 'lib', 'cli', 'dist', 'bin', 'stendar.js'),
      'first argument',
      '--flag',
    ]);
    expect(launchedLines(path.join(release, 'bin', 'stendar-mcp-stdio'), env)).toEqual([
      path.join(release, 'node', 'bin', 'node'),
      path.join(release, 'lib', 'mcp', 'dist', 'bin', 'stdio.js'),
      'first argument',
      '--flag',
    ]);
    expect(launchedLines(path.join(release, 'bin', 'stendar-mcp-http'), env)).toEqual([
      path.join(release, 'node', 'bin', 'node'),
      path.join(release, 'lib', 'mcp', 'dist', 'bin', 'streamable-http.js'),
      'first argument',
      '--flag',
    ]);
  });

  it('finds the bundled Node through a chain of absolute and relative symbolic links in other directories', () => {
    const release = fixtureRelease();
    const links = scratch('stendar-launcher-links-');
    mkdirSync(path.join(links, 'local', 'bin'), { recursive: true });
    symlinkSync(path.join(release, 'bin', 'stendar'), path.join(links, 'current-stendar'));
    symlinkSync('../../current-stendar', path.join(links, 'local', 'bin', 'stendar'));

    expect(
      launchedLines('stendar', { PATH: `${path.join(links, 'local', 'bin')}:/usr/bin:/bin` }),
    ).toEqual([
      path.join(release, 'node', 'bin', 'node'),
      path.join(release, 'lib', 'cli', 'dist', 'bin', 'stendar.js'),
      'first argument',
      '--flag',
    ]);
  });
});

const pageBuild = (text?: string) => {
  const repositoryRoot = scratch('stendar-page-build-');
  if (text !== undefined) {
    mkdirSync(path.join(repositoryRoot, 'apps', 'phone-page', 'dist'), { recursive: true });
    writeFileSync(path.join(repositoryRoot, 'apps', 'phone-page', 'dist', 'page.sha256'), text);
  }
  const releaseRoot = path.join(scratch('stendar-page-release-'), 'stendar-0.1.0-beta.1');
  mkdirSync(path.join(releaseRoot, 'lib', 'cli'), { recursive: true });
  return { repositoryRoot, releaseRoot, outputDirectory: scratch('stendar-page-output-') };
};

describe('phone page SHA-256 in the release', () => {
  it('puts the page SHA-256 that the phone page build wrote beside the CLI package and beside the tarball, byte for byte', () => {
    const pageSha256 = createHash('sha256').update('the phone page').digest('hex');
    const build = pageBuild(`${pageSha256}\n`);

    const published = publishPhonePageHash({ ...build, topLevel: 'stendar-0.1.0-beta.1' });

    expect(published).toEqual({
      pageSha256,
      file: 'stendar-0.1.0-beta.1-phone-page.sha256',
    });
    expect(
      readFileSync(path.join(build.releaseRoot, 'lib', 'cli', 'phone-page.sha256'), 'utf8'),
    ).toBe(`${pageSha256}\n`);
    expect(readFileSync(path.join(build.outputDirectory, published.file), 'utf8')).toBe(
      `${pageSha256}\n`,
    );
  });

  it('refuses to publish a page SHA-256 that the phone page build did not write', () => {
    const pageSha256 = createHash('sha256').update('the phone page').digest('hex');
    for (const text of [undefined, '', pageSha256, `${pageSha256}  ./page.js\n`]) {
      const build = pageBuild(text);

      expect(
        () => publishPhonePageHash({ ...build, topLevel: 'stendar-0.1.0-beta.1' }),
        String(text),
      ).toThrow(
        'apps/phone-page/dist/page.sha256 must hold the one-line page SHA-256 that the phone page build writes',
      );
      expect(existsSync(path.join(build.releaseRoot, 'lib', 'cli', 'phone-page.sha256'))).toBe(
        false,
      );
    }
  });
});
