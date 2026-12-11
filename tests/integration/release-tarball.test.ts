import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  acquireNode,
  buildReleaseProgram,
  confirmInstallationCandidate,
  confirmReleaseCommit,
  publishPhonePageHash,
  releaseAssetFiles,
} from '../../scripts/ci/release-tarball.ts';
import type { NodeArtifact } from '../../scripts/ci/release-tarball.ts';
import {
  packagedText,
  packagedTextKeys,
  packagedTexts,
  type PackagedTextKey,
} from '../../control/src/resources/packaged.ts';
import { releaseVersion } from '../../scripts/ci/release-plan.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));

const scratchRoots: string[] = [];
const programRoots: string[] = [];

const temporaryDirectory = (prefix: string, roots: string[]): string => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(directory);
  return directory;
};

const scratch = (prefix: string): string => temporaryDirectory(prefix, scratchRoots);

const removeDirectories = (roots: string[]): void => {
  for (const directory of roots.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

afterEach(() => {
  removeDirectories(scratchRoots);
});

afterAll(() => {
  removeDirectories(programRoots);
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

  it('checks the exact clean installation candidate while refusing it for publication', () => {
    const { root, onMain } = fixtureRepository();
    writeFileSync(path.join(root, 'tracked.txt'), 'candidate\n');
    git(root, ['commit', '--quiet', '-am', 'candidate']);
    const commit = git(root, ['rev-parse', 'HEAD']);
    const candidate = { repositoryRoot: root, commit };
    expect(() => confirmInstallationCandidate(candidate, commit)).not.toThrow();
    expect(() => confirmReleaseCommit(candidate)).toThrow('is not on origin/main');
    expect(() => confirmInstallationCandidate(candidate, onMain)).toThrow('event commit');
    expect(() => confirmInstallationCandidate(candidate, undefined)).toThrow('event commit');
    expect(() => confirmInstallationCandidate({ ...candidate, commit: onMain }, onMain)).toThrow(
      'checkout is at',
    );
    writeFileSync(path.join(root, 'tracked.txt'), 'dirty\n');
    expect(() => confirmInstallationCandidate(candidate, commit)).toThrow('uncommitted changes');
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

const assetKeys: readonly PackagedTextKey[] = packagedTextKeys;

const moduleTextKeys = assetKeys.filter((key) => packagedTexts[key].kind === 'module');

const assetBody = (key: PackagedTextKey): string => `the ${key} this release carries`;

const writeAsset = (directory: string, key: PackagedTextKey): string => {
  const file = path.join(directory, `${key}.txt`);
  writeFileSync(file, assetBody(key));
  return file;
};

const assetFixtures = (directory: string): Readonly<Record<PackagedTextKey, string>> => ({
  'registration-inventory': writeAsset(directory, 'registration-inventory'),
  'release-stamp': writeAsset(directory, 'release-stamp'),
  'phone-page-digest': writeAsset(directory, 'phone-page-digest'),
});

const launcherFixture = `import { getAsset, isSea } from 'node:sea';

const keys = ${JSON.stringify([...assetKeys])};

process.stdout.write(
  \`\${JSON.stringify({
    sea: isSea(),
    execPath: process.execPath,
    argv: process.argv,
    assets: Object.fromEntries(keys.map((key) => [key, getAsset(key, 'utf8')])),
  })}\n\`,
);
`;

const ProgramReportSchema = Schema.Struct({
  sea: Schema.Boolean,
  execPath: Schema.String,
  argv: Schema.Array(Schema.String),
  assets: Schema.Record(Schema.String, Schema.String),
});

const programReport = Schema.decodeUnknownSync(ProgramReportSchema);

type ProgramReport = typeof ProgramReportSchema.Type;

const builtProgram = (): { readonly release: string; readonly program: string } => {
  const staging = temporaryDirectory('stendar-program-', programRoots);
  const release = path.join(staging, 'stendar-0.1.0-beta.1');
  const mainFile = path.join(staging, 'stendar.mjs');
  writeFileSync(mainFile, launcherFixture);

  buildReleaseProgram({
    releaseRoot: release,
    mainFile,
    assets: assetFixtures(staging),
    nodeExecutable: process.execPath,
    workingDirectory: staging,
  });

  return { release, program: path.join(release, 'bin', 'stendar') };
};

const launched = (
  command: string,
  args: readonly string[],
): { status: number | null; stdout: string; stderr: string } => {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: '/usr/bin:/bin' },
  });
  return {
    status: result.status,
    stdout: result.stdout.trim().split('\n').at(-1) ?? '',
    stderr: result.stderr,
  };
};

const reported = (command: string, args: readonly string[]): ProgramReport => {
  const run = launched(command, args);
  expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
  return programReport(JSON.parse(run.stdout));
};

describe('the release program', () => {
  let release = '';
  let program = '';

  beforeAll(() => {
    const built = builtProgram();
    release = built.release;
    program = built.program;
  });

  it('is one executable that every other shipped command links to', () => {
    expect({
      mode: statSync(program).mode & 0o777,
      links: ['stendar-mcp-http', 'stendar-mcp-stdio'].map((name) =>
        readlinkSync(path.join(release, 'bin', name)),
      ),
    }).toEqual({ mode: 0o755, links: ['stendar', 'stendar'] });
  });

  it.each(['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio'])(
    'runs as one executable whose own path is the program and whose second argument names %s',
    (name) => {
      const command = path.join(release, 'bin', name);
      const report = reported(command, ['--flag']);

      expect({
        sea: report.sea,
        execPath: report.execPath,
        invoked: path.basename(report.argv[1] ?? ''),
        rest: report.argv.slice(2),
      }).toEqual({ sea: true, execPath: program, invoked: name, rest: ['--flag'] });
    },
  );

  it('carries every packaged text the shipped code reads as an asset of the executable', () => {
    const report = reported(program, []);

    expect(report.assets).toEqual(
      Object.fromEntries(assetKeys.map((key) => [key, assetBody(key)])),
    );
  });

  it('refuses to build a program that would carry no asset for a packaged text', () => {
    const staging = scratch('stendar-missing-asset-');
    const mainFile = path.join(staging, 'stendar.mjs');
    writeFileSync(mainFile, launcherFixture);
    const assets = assetFixtures(staging);
    rmSync(assets['release-stamp']);

    expect(() =>
      buildReleaseProgram({
        releaseRoot: path.join(staging, 'stendar-0.1.0-beta.1'),
        mainFile,
        assets,
        nodeExecutable: process.execPath,
        workingDirectory: staging,
      }),
    ).toThrow('would hold no release-stamp asset');
  });
});

describe('the release assets', () => {
  it('names a file for every packaged text, generating the two that only a release carries', () => {
    const files = releaseAssetFiles({
      repositoryRoot,
      releaseStamp: '/staging/release.json',
      phonePageDigest: '/staging/phone-page.sha256',
    });

    expect({
      keys: Object.keys(files).toSorted(),
      present: moduleTextKeys.every((key) => existsSync(files[key])),
      generated: [files['release-stamp'], files['phone-page-digest']],
    }).toEqual({
      keys: [...assetKeys].toSorted(),
      present: true,
      generated: ['/staging/release.json', '/staging/phone-page.sha256'],
    });
  });

  it('names, for every text that ships beside a module, the file whose bytes that module reads in a checkout', () => {
    const files = releaseAssetFiles({
      repositoryRoot,
      releaseStamp: '/staging/release.json',
      phonePageDigest: '/staging/phone-page.sha256',
    });

    expect(moduleTextKeys.length).toBeGreaterThan(0);
    expect(moduleTextKeys.map((key) => readFileSync(files[key] ?? '', 'utf8'))).toEqual(
      moduleTextKeys.map((key) => packagedText(key)),
    );
  });
});

const pageBuild = (text?: string) => {
  const repositoryRoot = scratch('stendar-page-build-');
  if (text !== undefined) {
    mkdirSync(path.join(repositoryRoot, 'apps', 'phone-page', 'dist'), { recursive: true });
    writeFileSync(path.join(repositoryRoot, 'apps', 'phone-page', 'dist', 'page.sha256'), text);
  }
  return {
    repositoryRoot,
    stagingDirectory: scratch('stendar-page-staging-'),
    outputDirectory: scratch('stendar-page-output-'),
  };
};

describe('phone page SHA-256 in the release', () => {
  it('writes the page SHA-256 that the phone page build wrote for the program asset and beside the tarball, byte for byte', () => {
    const pageSha256 = createHash('sha256').update('the phone page').digest('hex');
    const build = pageBuild(`${pageSha256}\n`);

    const published = publishPhonePageHash({ ...build, topLevel: 'stendar-0.1.0-beta.1' });

    expect({
      pageSha256: published.pageSha256,
      file: published.file,
      asset: readFileSync(published.digestFile, 'utf8'),
      beside: readFileSync(path.join(build.outputDirectory, published.file), 'utf8'),
    }).toEqual({
      pageSha256,
      file: 'stendar-0.1.0-beta.1-phone-page.sha256',
      asset: `${pageSha256}\n`,
      beside: `${pageSha256}\n`,
    });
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
      expect(existsSync(path.join(build.stagingDirectory, 'phone-page.sha256'))).toBe(false);
    }
  });
});
