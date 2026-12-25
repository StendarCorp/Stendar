import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import {
  installationProfileRecordPath,
  installationProfileRecordText,
  resolveInstallationLayout,
  setupReleaseRecordPath,
  setupReleaseRecordText,
} from '@stendar/control/lifecycle';
import {
  releaseLegalTexts,
  releaseNoticesFile,
  releaseReadmeFile,
  shippedAddonPaths,
  shippedReleaseEntries,
} from '@stendar/control/resources/packaged';
import { Secret } from '@stendar/control/resources';
import { stopChild } from '@stendar/control/resources/process-signal';
import {
  readDaemonRunRecord,
  readProcessStartTime,
  type DaemonRunEnd,
} from '@stendar/client-protocol/installation';
import { DaemonHold, UserInstallation } from '@stendar/client-protocol/no-daemon';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { encryptedFileProtectedSecretCustody } from 'local-runtime/composition';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SEED_SETTING,
  propertyRunParameters,
} from '../../../sdk/core/tests/support/property-runs.js';
import cliPackage from '../package.json' with { type: 'json' };
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import {
  attemptComposedDaemonStartLock,
  composedDaemonStartLockPath,
} from '../src/integration/child-env.js';
import {
  ReleaseChange,
  type DaemonScope,
  type OccupantAdvice,
} from '../src/integration/release-install.js';
import {
  makeDirectory,
  moveDataAside,
  placeRelease,
  removeInstalled,
  replaceWithLink,
  SystemComputer,
} from '../src/integration/installation-changes.js';
import { spawnEnrollmentDaemonAs } from '../src/integration/daemon-launch.js';
import { systemPaths, type SystemHost } from '../src/integration/system-install.js';
import {
  runIntegrationArgv,
  type ReleaseStamp,
  type SecretInputStream,
} from '../src/integration/index.js';
import { requireLane } from '../../../tests/applicability.js';
import { matching } from '../../../tests/matchers.js';
import { damagedLockRows } from './damaged-lock.js';
import { lockHelper, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { treeEntries, treeSnapshot } from './file-tree.js';
import {
  fixtureAddonFile,
  releaseSourceAt,
  shippedFixtureFiles,
  unpackedReleaseTree,
} from './unpacked-release.js';
import { standInDaemon } from './stand-in-daemon.js';
import { heldLock, heldStartLock } from './start-lock.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { compileDiagnostics } from './type-probe.js';

const testAdvice: OccupantAdvice = {
  stopRecorded: () => 'Stop it',
  starter: 'A start',
  afterStart: 'When it finishes, stop the daemon',
  stopAny: 'Stop any running daemon',
  startLockRefuses: 'Later commands refuse',
};

const changeErrors = compileDiagnostics(
  `import { ReleaseChange, type DaemonScope, type OccupantAdvice, type ReleaseLayout } from './release-install.js';
import { placeRelease } from './installation-changes.js';
import type { HeldProcessLock } from './process-lock.js';
declare const lock: HeldProcessLock;
declare const layout: ReleaseLayout;
declare const daemon: DaemonScope;
declare const advice: OccupantAdvice;
declare const warn: (line: string) => void;`,
  {
    guarded: `await ReleaseChange.whileDaemonQuiet({ lock, layout, daemon, advice, warn }, (change) => {
  placeRelease(change, '/unpacked', '/releases/0.1.0-beta.3');
});`,
    minted: `placeRelease(new ReleaseChange(lock, layout), '/unpacked', '/releases/0.1.0-beta.3');`,
    forged: `placeRelease({ held: { change: () => undefined } }, '/unpacked', '/releases/0.1.0-beta.3');`,
  },
);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const commit = '0123456789abcdef0123456789abcdef01234567';
const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';

const lockFileIn = (stateDirectory: string): string =>
  path.join(stateDirectory, 'occupancy.sqlite');

const lockStateOf = (stateDirectory: string): 'free' | 'held' => {
  if (!existsSync(lockFileIn(stateDirectory))) return 'free';
  const database = new DatabaseSync(lockFileIn(stateDirectory), { readOnly: true, timeout: 0 });
  try {
    database.exec('SELECT count(*) FROM sqlite_schema');
    return 'free';
  } catch {
    return 'held';
  } finally {
    database.close();
  }
};

const workspace = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-release-install-'));
  roots.push(root);
  const home = path.join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  return { root, home };
};

const unpackedRelease = (
  root: string,
  beta: number,
  shape: { readonly omit?: readonly string[]; readonly extras?: readonly string[] } = {},
) => {
  const version = `0.1.0-beta.${String(beta)}`;
  const releaseRoot = unpackedReleaseTree({
    root: path.join(root, `unpacked-${String(beta)}`),
    version,
    ...shape,
  });
  const stamp: ReleaseStamp = { kind: 'release', version, commit };
  return { version, releaseRoot, root: releaseRoot, stamp };
};

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
  processStartTime: () => undefined,
  ...overrides,
});

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly release?: { readonly root: string; readonly stamp: ReleaseStamp };
    readonly host?: HostFacts;
    readonly systemHost?: SystemHost;
    readonly onStderr?: (line: string) => void;
  },
) => {
  let stdout = '';
  let stderr = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      stdout += chunk;
    }),
    stderr: sink((chunk) => {
      stderr += chunk;
      input.onStderr?.(chunk);
    }),
    env: input.env,
    platform: 'linux',
    stdinIsTTY: false,
    host: input.host ?? host(),
    nodeEngineRange: cliPackage.engines.node,
    ...(input.release === undefined ? {} : { release: releaseSourceAt(input.release) }),
    ...(input.systemHost === undefined ? {} : { systemHost: input.systemHost }),
  });
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const parsed: unknown = line.length === 0 ? undefined : JSON.parse(line);
  const envelope =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result: envelope as Record<string, unknown> | undefined, stdout, stderr };
};

const groupOrOtherWritable = (root: string): string[] =>
  [root, ...treeEntries(root).map((entry) => path.join(root, entry))].filter((entry) => {
    const info = lstatSync(entry);
    return !info.isSymbolicLink() && (info.mode & 0o022) !== 0;
  });

const layout = (home: string, dataHome = path.join(home, '.local', 'share')) => {
  const data = path.join(dataHome, 'stendar');
  return {
    data,
    releases: path.join(data, 'releases'),
    current: path.join(data, 'current'),
    bin: path.join(home, '.local', 'bin'),
  };
};

const baseEnv = (home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  HOME: home,
  PATH: '/usr/bin:/bin',
  ...extra,
});

const hardLinkedCurrent = (root: string, paths: ReturnType<typeof layout>, version: string) => {
  const outside = path.join(root, 'outside');
  const data = path.join(outside, 'releases', version);
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(data, 'product.sqlite'), 'keep me\n');
  const retained = path.join(outside, 'retained-link');
  linkSync(paths.current, retained);
  expect(lstatSync(retained).ino).toBe(lstatSync(paths.current).ino);
  expect(realpathSync(retained)).toBe(realpathSync(data));
  return retained;
};

describe('stendar install', () => {
  it('copies the release into ~/.local/share/stendar/releases/<version> with no group or other write permission, points current at it, and links every command in ~/.local/bin to the launchers under current', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);

    const installed = await run(['install'], { env: baseEnv(home), release });

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({ kind: 'installed', version: release.version });
    const target = path.join(paths.releases, release.version);
    expect(treeEntries(target)).toEqual(treeEntries(release.releaseRoot));
    expect(readFileSync(path.join(target, fixtureAddonFile), 'utf8')).toBe(
      `${fixtureAddonFile} of ${release.version}\n`,
    );
    expect(readlinkSync(path.join(target, 'bin', 'stendar-mcp-http'))).toBe('stendar');
    expect(groupOrOtherWritable(target)).toEqual([]);
    expect(
      shippedReleaseEntries.flatMap((entry) =>
        entry.kind === 'file'
          ? [[entry.path, lstatSync(path.join(target, entry.path)).mode & 0o7777] as const]
          : [],
      ),
    ).toEqual(
      shippedReleaseEntries.flatMap((entry) =>
        entry.kind === 'file' ? [[entry.path, entry.mode] as const] : [],
      ),
    );
    expect(realpathSync(paths.current)).toBe(realpathSync(target));
    for (const name of ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio']) {
      const link = path.join(paths.bin, name);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(path.join(paths.current, 'bin', name));
      expect(realpathSync(link)).toBe(realpathSync(path.join(target, 'bin', name)));
    }
  });

  it('installs under XDG_DATA_HOME when it names an absolute directory and ignores a relative one', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const dataHome = path.join(root, 'data-home');

    const absolute = await run(['install'], {
      env: baseEnv(home, { XDG_DATA_HOME: dataHome }),
      release,
    });
    expect(absolute.code).toBe(0);
    expect(existsSync(path.join(layout(home, dataHome).releases, release.version))).toBe(true);
    expect(existsSync(layout(home).data)).toBe(false);

    const otherHome = path.join(root, 'other-home');
    mkdirSync(otherHome);
    const relative = await run(['install'], {
      env: baseEnv(otherHome, { XDG_DATA_HOME: 'relative/data' }),
      release,
    });
    expect(relative.code).toBe(0);
    expect(existsSync(path.join(layout(otherHome).releases, release.version))).toBe(true);
  });

  it('tells the user to add ~/.local/bin to PATH only when PATH lacks it', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const { bin } = layout(home);

    const missing = await run(['install'], { env: baseEnv(home), release });
    expect(missing.code).toBe(0);
    expect(missing.stderr).toContain(`Add ${bin} to PATH`);

    const present = await run(['install'], {
      env: baseEnv(home, { PATH: `/usr/bin:${bin}/:/bin` }),
      release,
    });
    expect(present.code).toBe(0);
    expect(present.stderr).not.toContain('to PATH');
  });

  it('creates nothing outside the release directories and the command links, so no state, config, or daemon record exists after install', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);

    const installed = await run(['install'], { env: baseEnv(home), release });

    expect(installed.code).toBe(0);
    expect(
      treeEntries(home).filter((entry) => !entry.startsWith('.local/share/stendar/releases/')),
    ).toEqual([
      '.local',
      '.local/bin',
      '.local/bin/stendar',
      '.local/bin/stendar-mcp-http',
      '.local/bin/stendar-mcp-stdio',
      '.local/share',
      '.local/share/stendar',
      '.local/share/stendar/current',
      '.local/share/stendar/releases',
    ]);
  });

  it('reinstalls the files of the installed version, restoring a changed file and dropping a stray one', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
    const target = path.join(paths.releases, release.version);
    writeFileSync(path.join(target, fixtureAddonFile), 'tampered\n');
    rmSync(path.join(target, 'bin', 'stendar-mcp-stdio'));
    writeFileSync(path.join(target, 'stray.txt'), 'left behind\n');

    const reinstalled = await run(['install'], { env: baseEnv(home), release });

    expect(reinstalled.code).toBe(0);
    expect(reinstalled.result).toMatchObject({ kind: 'reinstalled', version: release.version });
    expect(treeEntries(target)).toEqual(treeEntries(release.releaseRoot));
    expect(readFileSync(path.join(target, fixtureAddonFile), 'utf8')).toBe(
      `${fixtureAddonFile} of ${release.version}\n`,
    );
    expect(readdirSync(paths.releases)).toEqual([release.version]);
    expect(realpathSync(path.join(paths.bin, 'stendar-mcp-stdio'))).toBe(
      realpathSync(path.join(target, 'bin', 'stendar-mcp-stdio')),
    );
  });

  it('refuses a version older than the installed one and leaves the installation unchanged', async () => {
    const { root, home } = workspace();
    const newer = unpackedRelease(root, 10);
    const older = unpackedRelease(root, 9);
    const paths = layout(home);
    expect((await run(['install'], { env: baseEnv(home), release: newer })).code).toBe(0);
    const before = treeEntries(layout(home).data);

    const refused = await run(['install'], { env: baseEnv(home), release: older });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'older-version',
      installed: newer.version,
      release: older.version,
    });
    expect(refused.stderr).toContain(
      `${newer.version} is installed. Stendar does not downgrade to ${older.version}.`,
    );
    expect(treeEntries(paths.data)).toEqual(before);
    expect(realpathSync(paths.current)).toBe(
      realpathSync(path.join(paths.releases, newer.version)),
    );
  });

  it.each(['install', 'uninstall'] as const)(
    'refuses %s while another install or uninstall holds the install lock, and leaves the installation unchanged',
    async (command) => {
      const { root, home } = workspace();
      const installed = unpackedRelease(root, 10);
      const paths = layout(home);
      expect((await run(['install'], { env: baseEnv(home), release: installed })).code).toBe(0);
      const before = treeEntries(paths.data);
      const installLock = path.join(home, '.stendar-install.lock');
      const lock = await heldLock(installLock);
      try {
        const refused = await run([command], { env: baseEnv(home), release: installed });

        expect(refused.code).toBe(2);
        expect(refused.result).toEqual({
          kind: `${command}-refused`,
          reason: 'in-progress',
          path: installLock,
        });
        expect(refused.stderr).toContain(
          `Another stendar install or uninstall holds the install lock ${installLock}.`,
        );
        expect(treeEntries(paths.data)).toEqual(before);
      } finally {
        await lock.release();
      }
    },
  );

  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      damagedLockRows.map(([damage, lock]) => [command, damage, lock] as const),
    ),
  )(
    'refuses %s, names the install lock and leaves the installation unchanged, when that lock %s',
    async (command, _description, lock) => {
      const { root, home } = workspace();
      const installed = unpackedRelease(root, 10);
      const paths = layout(home);
      expect((await run(['install'], { env: baseEnv(home), release: installed })).code).toBe(0);
      const before = treeEntries(paths.data);
      const lockPath = path.join(home, '.stendar-install.lock');
      lock.place(lockPath);

      const refused = await run([command], { env: baseEnv(home), release: installed });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: `${command}-refused`,
        reason: 'lock-unavailable',
        path: lockPath,
        detail: matching.stringContaining(lock.detail),
      });
      expect(refused.stderr).toContain(`could not take the install lock ${lockPath}`);
      expect(treeEntries(paths.data)).toEqual(before);
    },
  );

  it('installs, and warns that the install lock stayed, when that lock cannot be released after the install finished', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    const lock = path.join(home, '.stendar-install.lock');

    const installed = await run(['install'], {
      env: baseEnv(home),
      release,
      onStderr: (chunk) => {
        if (!chunk.includes(`Add ${paths.bin} to PATH`)) return;
        rmSync(lock);
        mkdirSync(lock);
      },
    });

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({ kind: 'installed', version: release.version });
    expect(realpathSync(path.join(paths.bin, 'stendar'))).toBe(
      realpathSync(path.join(paths.releases, release.version, 'bin', 'stendar')),
    );
    expect(installed.stderr).toContain(
      `Stendar could not release the install lock ${lock} (is a directory, not a regular file). A stendar install and uninstall refuse while that path is there. Remove it once no stendar install or uninstall runs.`,
    );
  });

  it('refuses a newer version while upgrades are unavailable and leaves the installation unchanged', async () => {
    const { root, home } = workspace();
    const installedRelease = unpackedRelease(root, 3);
    const newer = unpackedRelease(root, 4);
    const paths = layout(home);
    expect((await run(['install'], { env: baseEnv(home), release: installedRelease })).code).toBe(
      0,
    );
    const before = treeEntries(paths.data);

    const refused = await run(['install'], { env: baseEnv(home), release: newer });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'upgrade-unavailable',
      installed: installedRelease.version,
      release: newer.version,
    });
    expect(treeEntries(paths.data)).toEqual(before);
  });

  it('refuses to run from a build without a release stamp and creates nothing', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);

    const refused = await run(['install'], {
      env: baseEnv(home),
      release: { root: release.releaseRoot, stamp: { kind: 'development' } },
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ kind: 'install-refused', reason: 'not-a-release' });
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses a release directory that lacks any shipped path and creates nothing', async () => {
    for (const missing of shippedFixtureFiles) {
      const { root, home } = workspace();
      const release = unpackedRelease(root, 3, { omit: [missing] });

      const refused = await run(['install'], { env: baseEnv(home), release });

      expect(refused.code, missing).toBe(2);
      expect(refused.result, missing).toMatchObject({
        kind: 'install-refused',
        reason: 'not-a-release',
      });
      expect(refused.stderr, missing).toContain(
        `${path.join(release.releaseRoot, missing)} is missing`,
      );
      expect(readdirSync(home), missing).toEqual([]);
    }
  });

  it('refuses a folder that holds the program and its links beside unrelated files but no shipped library, so a copied bin directory never installs its parent', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3, {
      omit: [...shippedAddonPaths, ...releaseLegalTexts, releaseNoticesFile, releaseReadmeFile],
      extras: ['notes.txt', 'documents/tax-2026.pdf'],
    });

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'not-a-release',
    });
    expect(readdirSync(home)).toEqual([]);
  });

  it('copies only the paths a release ships, leaving a stray file beside them behind', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3, {
      extras: ['notes.txt', 'documents/tax-2026.pdf'],
    });
    const paths = layout(home);

    const installed = await run(['install'], { env: baseEnv(home), release });

    expect(installed.code).toBe(0);
    const target = path.join(paths.releases, release.version);
    const files = treeEntries(target).filter(
      (entry) => !lstatSync(path.join(target, entry)).isDirectory(),
    );
    expect(files.toSorted()).toEqual([...shippedFixtureFiles].toSorted());
  });

  it('refuses to replace a ~/.local/bin entry that is not a link and changes nothing', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    mkdirSync(paths.bin, { recursive: true });
    writeFileSync(path.join(paths.bin, 'stendar-mcp-stdio'), 'user file\n');

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'unexpected-entry',
      path: path.join(paths.bin, 'stendar-mcp-stdio'),
    });
    expect(readFileSync(path.join(paths.bin, 'stendar-mcp-stdio'), 'utf8')).toBe('user file\n');
    expect(readdirSync(paths.bin)).toEqual(['stendar-mcp-stdio']);
    expect(existsSync(paths.data)).toBe(false);
  });

  it('refuses to replace a ~/.local/bin link that points somewhere other than the Stendar launcher and changes nothing', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    const elsewhere = path.join(root, 'other-stendar');
    writeFileSync(elsewhere, 'other program\n');
    mkdirSync(paths.bin, { recursive: true });
    symlinkSync(elsewhere, path.join(paths.bin, 'stendar'));

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'unexpected-entry',
      path: path.join(paths.bin, 'stendar'),
    });
    expect(readlinkSync(path.join(paths.bin, 'stendar'))).toBe(elsewhere);
    expect(readdirSync(paths.bin)).toEqual(['stendar']);
    expect(existsSync(paths.data)).toBe(false);
  });

  it('refuses a reinstall that would replace the release holding the configured state directory', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
    const nested = path.join(paths.releases, release.version, 'fixture-state');
    mkdirSync(nested);
    writeFileSync(path.join(nested, 'product.sqlite'), 'keep me\n');
    const before = treeEntries(home);

    const refused = await run(['install'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: nested }),
      release,
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'data-inside-program',
      path: nested,
    });
    expect(refused.stderr).toContain(nested);
    expect(readFileSync(path.join(nested, 'product.sqlite'), 'utf8')).toBe('keep me\n');
    expect(treeEntries(home)).toEqual(before);
  });

  it.each([
    [
      'state',
      'STENDAR_LOCAL_RUNTIME_STATE_DIR',
      { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: 'relative/path' },
    ],
    [
      'config',
      'STENDAR_LOCAL_RUNTIME_CONFIG_DIR',
      { STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative/path' },
    ],
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR', { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '' }],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR', { STENDAR_LOCAL_RUNTIME_STATE_DIR: '' }],
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR', { XDG_CONFIG_HOME: 'relative-config' }],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR', { XDG_STATE_HOME: 'relative-state' }],
  ] as const)(
    'fails before replacing the release when the configured %s directory (%s) lies inside it and %j makes the other path invalid',
    async (_kind, variable, invalid) => {
      const { root, home } = workspace();
      const release = unpackedRelease(root, 3);
      const paths = layout(home);
      expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
      const nested = path.join(paths.releases, release.version, 'fixture-data');
      mkdirSync(nested);
      writeFileSync(path.join(nested, 'product.sqlite'), 'keep me\n');
      const before = treeSnapshot(home);

      const failed = await run(['install'], {
        env: baseEnv(home, { [variable]: nested, ...invalid }),
        release,
      });

      expect(failed.code).toBe(3);
      expect(failed.result).toEqual({ kind: 'command-failed', code: 'INVALID_INSTALLATION_PATHS' });
      expect(failed.stderr).toContain('give each one an absolute path');
      expect(readFileSync(path.join(nested, 'product.sqlite'), 'utf8')).toBe('keep me\n');
      expect(treeSnapshot(home)).toEqual(before);
    },
  );

  it.each(['STENDAR_LOCAL_RUNTIME_STATE_DIR', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR'])(
    'fails, names the variables to fix, and creates nothing when %s is not an absolute path',
    async (variable) => {
      const { root, home } = workspace();
      const release = unpackedRelease(root, 3);

      const failed = await run(['install'], {
        env: baseEnv(home, { [variable]: 'relative/path' }),
        release,
      });

      expect(failed.code).toBe(3);
      expect(failed.result).toEqual({
        kind: 'command-failed',
        code: 'INVALID_INSTALLATION_PATHS',
      });
      expect(failed.stderr).toContain(variable);
      expect(failed.stderr).toContain('Then run stendar install again');
      expect(treeEntries(home)).toEqual([]);
    },
  );

  it.each([
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR', 'repaired'],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR', 'reinstalled'],
  ] as const)(
    'reinstalls when the configured %s directory is a hard link to the current link kept outside the program files',
    async (_kind, variable, kind) => {
      const { root, home } = workspace();
      const release = unpackedRelease(root, 3);
      const paths = layout(home);
      expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
      const retained = hardLinkedCurrent(root, paths, release.version);
      const config = path.join(home, '.config', 'stendar');
      mkdirSync(config, { recursive: true, mode: 0o700 });
      writeFileSync(
        setupReleaseRecordPath(config),
        setupReleaseRecordText({ release: release.version, stateDirectory: retained }),
      );

      const reinstalled = await run(['install'], {
        env: baseEnv(home, { [variable]: retained }),
        release,
      });

      expect(reinstalled.code).toBe(0);
      expect(reinstalled.result).toMatchObject({ kind });
      expect(readFileSync(path.join(retained, 'product.sqlite'), 'utf8')).toBe('keep me\n');
    },
  );

  it.each([
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR'],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR'],
  ] as const)(
    'refuses a reinstall when the configured %s directory reaches an outside directory through current and a release link',
    async (_kind, variable) => {
      const { root, home } = workspace();
      const release = unpackedRelease(root, 3);
      const paths = layout(home);
      expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
      const outside = path.join(root, 'fixture-data');
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'product.sqlite'), 'keep me\n');
      const link = path.join(paths.releases, release.version, 'linked-data');
      symlinkSync(outside, link);
      const throughCurrent = path.join(paths.current, 'linked-data');
      const before = treeSnapshot(home);

      const refused = await run(['install'], {
        env: baseEnv(home, { [variable]: throughCurrent }),
        release,
      });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'install-refused',
        reason: 'data-inside-program',
        path: throughCurrent,
      });
      expect(refused.stderr).toContain(throughCurrent);
      expect(readlinkSync(link)).toBe(outside);
      expect(readFileSync(path.join(throughCurrent, 'product.sqlite'), 'utf8')).toBe('keep me\n');
      expect(treeSnapshot(home)).toEqual(before);
    },
  );

  it('fails without changing anything when the configured config path cannot be resolved', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const loop = path.join(home, 'loop');
    symlinkSync(loop, loop);
    const before = treeEntries(home);

    const failed = await run(['install'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(loop, 'config') }),
      release,
    });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INSTALL_FAILED' });
    expect(failed.stderr).toContain('The install profile record');
    expect(treeEntries(home)).toEqual(before);
  });

  it('refuses a current entry that is not a link to a release and changes nothing', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    mkdirSync(paths.current, { recursive: true });

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      kind: 'install-refused',
      reason: 'unexpected-entry',
      path: paths.current,
    });
    expect(treeEntries(paths.data)).toEqual(['current']);
    expect(existsSync(paths.bin)).toBe(false);
  });

  it('refuses a release whose shipped file is a link out of it, so the file it points at is never copied in', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3, { omit: [fixtureAddonFile] });
    const planted = path.join(root, 'planted.node');
    writeFileSync(planted, 'planted\n');
    symlinkSync(planted, path.join(release.releaseRoot, fixtureAddonFile));

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ kind: 'install-refused', reason: 'not-a-release' });
    expect(refused.stderr).toContain(path.join(release.releaseRoot, fixtureAddonFile));
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses a release whose shipped path holds a directory and copies nothing', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3, { omit: [fixtureAddonFile] });
    mkdirSync(path.join(release.releaseRoot, fixtureAddonFile), { recursive: true });
    writeFileSync(path.join(release.releaseRoot, fixtureAddonFile, 'inside.txt'), 'extra\n');

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ kind: 'install-refused', reason: 'not-a-release' });
    expect(refused.stderr).toContain(path.join(release.releaseRoot, fixtureAddonFile));
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses a release whose shipped directory is a link, so a library directory planted outside it is never read', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const planted = path.join(root, 'planted-lib');
    mkdirSync(planted, { recursive: true });
    writeFileSync(path.join(planted, path.basename(fixtureAddonFile)), 'planted\n');
    rmSync(path.join(release.releaseRoot, path.dirname(fixtureAddonFile)), {
      recursive: true,
      force: true,
    });
    symlinkSync(planted, path.join(release.releaseRoot, path.dirname(fixtureAddonFile)));

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ kind: 'install-refused', reason: 'not-a-release' });
    expect(refused.stderr).toContain(
      `${path.join(release.releaseRoot, path.dirname(fixtureAddonFile))} is not a directory`,
    );
    expect(readdirSync(home)).toEqual([]);
  });

  it('installs a setuid shipped file as the plain mode the release ships it with', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    chmodSync(path.join(release.releaseRoot, 'bin', 'stendar'), 0o4755);
    chmodSync(path.join(release.releaseRoot, fixtureAddonFile), 0o2644);

    const installed = await run(['install'], { env: baseEnv(home), release });

    expect(installed.code).toBe(0);
    const target = path.join(paths.releases, release.version);
    expect([
      lstatSync(path.join(target, 'bin', 'stendar')).mode & 0o7777,
      lstatSync(path.join(target, fixtureAddonFile)).mode & 0o7777,
    ]).toEqual([0o755, 0o644]);
  });

  it('leaves no staged release, current, or link when a shipped file cannot be read partway through the copy', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.getuid?.() !== 0,
      reason: 'root reads a file whose permissions allow nobody to read it',
    });
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const paths = layout(home);
    const unreadable = [...shippedFixtureFiles].at(-1) ?? '';
    chmodSync(path.join(release.releaseRoot, unreadable), 0o000);

    const failed = await run(['install'], { env: baseEnv(home), release });

    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INSTALL_FAILED' });
    expect(readdirSync(paths.releases)).toEqual([]);
    expect(existsSync(paths.current)).toBe(false);
    expect(existsSync(paths.bin)).toBe(false);
  });

  it('leaves no partial release, current, or link when it cannot create the release directories', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const dataHome = path.join(release.releaseRoot, fixtureAddonFile, 'data');
    const paths = layout(home, dataHome);

    const failed = await run(['install'], {
      env: baseEnv(home, { XDG_DATA_HOME: dataHome }),
      release,
    });

    expect(failed.code).not.toBe(0);
    expect(existsSync(paths.releases)).toBe(false);
    expect(existsSync(paths.current)).toBe(false);
    expect(existsSync(paths.bin)).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });
});

const thisComputer = host({
  bootIdentity: defaultHostFacts.bootIdentity,
  processStartTime: defaultHostFacts.processStartTime,
});

const recordRunOf = (
  stateDirectory: string,
  pid: number,
  options: {
    readonly version?: 'daemon-process.v1' | 'daemon-process.v2';
    readonly end?: DaemonRunEnd;
  } = {},
): void => {
  writeRunRecord(stateDirectory, {
    version: options.version ?? 'daemon-process.v2',
    boot: defaultHostFacts.bootIdentity(),
    pid,
    startTimeTicks: readProcessStartTime(pid) ?? '',
    startedAt: '2026-11-15T06:00:00.000Z',
    end: options.end ?? { kind: 'started' },
  });
};

const runningDaemon = async (stateDirectory: string) => {
  const { child, startup } = await Effect.runPromise(
    standInDaemon().spawnDaemon({ stateDirectory }),
  );
  expect(await Effect.runPromise(startup)).toEqual({ kind: 'started' });
  const { pid } = child;
  if (pid === undefined) throw new Error('the daemon has no process ID');
  return { pid, runs: () => child.exitCode === null && child.signalCode === null };
};

const installedHome = async () => {
  const { root, home } = workspace();
  const release = unpackedRelease(root, 3);
  expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
  const config = path.join(home, '.config', 'stendar');
  const state = path.join(home, '.local', 'state', 'stendar');
  mkdirSync(config, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(config, 'custody.json'), '{}\n');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(state, 'product.sqlite'), 'state\n');
  writeFileSync(
    setupReleaseRecordPath(config),
    setupReleaseRecordText({ release: release.version, stateDirectory: state }),
  );
  return { root, home, release, config, state, paths: layout(home) };
};

const agentComputerHome = async () => {
  const installed = await installedHome();
  const state = path.join(installed.home, 'stendar', 'state');
  rmSync(installed.state, { recursive: true });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(state, 'product.sqlite'), 'state\n');
  recordAgentComputerProfile(installed.config, state);
  writeFileSync(
    setupReleaseRecordPath(installed.config),
    setupReleaseRecordText({ release: installed.release.version, stateDirectory: state }),
  );
  return { ...installed, state };
};

const removeProgramFiles = (paths: ReturnType<typeof layout>): void => {
  rmSync(paths.releases, { recursive: true });
  rmSync(paths.current);
  for (const name of ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio']) {
    rmSync(path.join(paths.bin, name));
  }
};

const removeLaunchers = (paths: ReturnType<typeof layout>): void => {
  for (const name of ['stendar', 'stendar-mcp-http']) rmSync(path.join(paths.bin, name));
};

describe('stendar install over kept state and config', () => {
  it.each([
    ['the program files are gone', installedHome, removeProgramFiles],
    ['the launchers are gone', installedHome, removeLaunchers],
    ["the agent's own computer program files are gone", agentComputerHome, removeProgramFiles],
  ] as const)(
    'relinks the release and launchers when %s, keeps every state and config file, asks nothing, and says to start the daemon',
    async (_damage, prepare, damage) => {
      const { home, release, state, config, paths } = await prepare();
      const stateBefore = treeSnapshot(state);
      const configBefore = treeSnapshot(config);
      damage(paths);

      const repaired = await run(['install'], {
        env: baseEnv(home, { PATH: `/usr/bin:${paths.bin}` }),
        release,
      });

      expect(repaired.code).toBe(0);
      expect(repaired.result).toMatchObject({
        kind: 'repaired',
        version: release.version,
        retained: { state, config },
      });
      expect(treeSnapshot(state)).toEqual(stateBefore);
      expect(treeSnapshot(config)).toEqual(configBefore);
      for (const name of ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio']) {
        expect(realpathSync(path.join(paths.bin, name))).toBe(
          realpathSync(path.join(paths.releases, release.version, 'bin', name)),
        );
      }
      expect(repaired.stderr).toBe(
        `Kept Stendar state in ${state} and config in ${config}. Start the daemon with stendar daemon start.\n`,
      );
    },
  );
});

describe('stendar install over kept state with no setup release record', () => {
  it('refuses even when the same release is still linked, because nothing ties the state to it, and changes nothing', async () => {
    const { home, release, config, paths } = await installedHome();
    rmSync(setupReleaseRecordPath(config));
    removeLaunchers(paths);
    const before = treeSnapshot(home);

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'kept-data-unknown',
      path: setupReleaseRecordPath(config),
    });
    expect(treeSnapshot(home)).toEqual(before);
  });
});

describe('stendar install over kept state whose config directory is gone', () => {
  it('refuses, names the missing setup release record, and changes nothing', async () => {
    const { home, release, config, paths } = await installedHome();
    rmSync(config, { recursive: true });
    removeProgramFiles(paths);
    const before = treeSnapshot(home);

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'kept-data-unknown',
      path: setupReleaseRecordPath(config),
    });
    expect(refused.stderr).toContain(`${setupReleaseRecordPath(config)} is missing`);
    expect(treeSnapshot(home)).toEqual(before);
  });
});

const oldDataToSetAside = {
  'kept state with no setup release record, on the agent computer profile': async () => {
    const installed = await agentComputerHome();
    rmSync(setupReleaseRecordPath(installed.config));
    return { ...installed, setup: 'stendar setup --profile agent-computer' };
  },
  'kept state that another build set up': async () => {
    const installed = await installedHome();
    writeFileSync(
      setupReleaseRecordPath(installed.config),
      setupReleaseRecordText({ release: '0.1.0-beta.2', stateDirectory: installed.state }),
    );
    return { ...installed, setup: 'stendar setup to set Stendar up again' };
  },
  'config that another build set up, with no state': async () => {
    const installed = await installedHome();
    writeFileSync(
      setupReleaseRecordPath(installed.config),
      setupReleaseRecordText({ release: '0.1.0-beta.2', stateDirectory: installed.state }),
    );
    rmSync(installed.state, { recursive: true });
    return { ...installed, setup: 'stendar setup to set Stendar up again' };
  },
  'config that this build set up, with its state lost to a reset': async () => {
    const installed = await installedHome();
    rmSync(installed.state, { recursive: true });
    return { ...installed, setup: 'stendar setup to set Stendar up again' };
  },
};

const setAsideRun = (home: string, extra: NodeJS.ProcessEnv = {}, release?: Release) =>
  run(['install', '--set-aside-old-data'], {
    env: baseEnv(home, extra),
    ...(release === undefined ? {} : { release }),
  });

type Release = Awaited<ReturnType<typeof installedHome>>['release'];

const anotherBuildsHome = () => oldDataToSetAside['kept state that another build set up']();

const configOverride = (home: string, name: string, state: string): string => {
  const config = path.join(home, name);
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(
    setupReleaseRecordPath(config),
    setupReleaseRecordText({ release: '0.1.0-beta.2', stateDirectory: state }),
  );
  return config;
};

type OldHome = Awaited<ReturnType<typeof anotherBuildsHome>>;

interface NoteCase {
  readonly setting?: string;
  readonly config?: string;
  readonly named?: string;
}

const plantedSecretFile = (file: string, content = 'sealed\n'): string => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

const homeWithSecretFile = async (): Promise<OldHome> => {
  const old = await anotherBuildsHome();
  removeProgramFiles(old.paths);
  plantedSecretFile(path.join(old.config, 'secrets.enc.json'));
  return old;
};

const secretFilesIn = (root: string): readonly string[] =>
  treeEntries(root)
    .filter((entry) => ['secrets.enc.json', 'custody.enc'].includes(path.basename(entry)))
    .map((entry) => path.join(root, entry))
    .map((file) => `${lstatSync(file, { bigint: true }).ino} ${readFileSync(file, 'utf8')}`)
    .sort();

const linkedElsewhere = (root: string, name: 'state' | 'config', directory: string): string => {
  const real = path.join(realpathSync(root), 'volume', name);
  mkdirSync(path.dirname(real));
  renameSync(directory, real);
  symlinkSync(real, directory);
  return real;
};

const setAsideNote = (named: string | undefined): string =>
  `${
    named === undefined
      ? 'The old directories hold the agent credential files and any encrypted secret file.'
      : `The old directories hold the agent credential files. Before the move, STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE named ${named} as the encrypted secret file. Keep that file. Before you run setup, set the variable to an absolute path where nothing exists.`
  } When you no longer need the old files, revoke the old Coinbase API key at Coinbase and delete them.`;

const setAsideNotes = (stderr: string): readonly string[] =>
  stderr.split('\n').filter((line) => line.includes('The old directories hold'));

const expectSetAside = async (
  old: Pick<OldHome, 'root' | 'home' | 'release' | 'state' | 'config'>,
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly named: string | undefined;
    readonly stopped?: { readonly reason: string; readonly onStderr: (line: string) => void };
  },
) => {
  const secretFiles = secretFilesIn(old.root);
  const state = { directory: 'state', from: old.state, to: `${old.state}-old` };
  const config = { directory: 'config', from: old.config, to: `${old.config}-old` };

  const ran = await run(['install', '--set-aside-old-data'], {
    env: baseEnv(old.home, input.env),
    release: old.release,
    ...(input.stopped === undefined ? {} : { onStderr: input.stopped.onStderr }),
  });

  expect(ran.result, ran.stderr).toMatchObject(
    input.stopped === undefined
      ? { kind: 'installed', setAside: [state, config] }
      : { kind: 'install-refused', reason: input.stopped.reason, setAside: [config, state] },
  );
  expect(ran.code).toBe(input.stopped === undefined ? 0 : 2);
  expect(existsSync(path.join(state.to, 'product.sqlite'))).toBe(true);
  expect(existsSync(config.from)).toBe(false);
  expect(secretFilesIn(old.root)).toEqual(secretFiles);
  expect(setAsideNotes(ran.stderr)).toEqual([setAsideNote(input.named)]);
  return ran;
};

const custodyAt = (filePath: string, passphrase: string): Promise<boolean> =>
  encryptedFileProtectedSecretCustody({
    filePath,
    passphrase: Secret.fromText(passphrase),
    installationScope: 'installation-fixture',
  }).matchesUnlockPassphrase(Buffer.from(passphrase));

describe('stendar install --set-aside-old-data', () => {
  it.each(Object.entries(oldDataToSetAside))(
    'installs fresh over %s after it moves each old directory, unchanged, to a sibling ending in -old',
    async (_case, arrange) => {
      const { home, release, state, config, paths, setup } = await arrange();
      removeProgramFiles(paths);
      const stateBefore = existsSync(state) ? treeSnapshot(state) : undefined;
      const configBefore = treeSnapshot(config);

      const installed = await setAsideRun(home, {}, release);

      expect(installed.code).toBe(0);
      expect(installed.result).toMatchObject({
        kind: 'installed',
        version: release.version,
        setAside: [
          ...(stateBefore === undefined
            ? []
            : [{ directory: 'state', from: state, to: `${state}-old` }]),
          { directory: 'config', from: config, to: `${config}-old` },
        ],
      });
      expect(existsSync(state)).toBe(false);
      expect(existsSync(config)).toBe(false);
      if (stateBefore !== undefined) expect(treeSnapshot(`${state}-old`)).toEqual(stateBefore);
      expect(treeSnapshot(`${config}-old`)).toEqual(configBefore);
      expect(realpathSync(path.join(paths.bin, 'stendar'))).toBe(
        realpathSync(path.join(paths.releases, release.version, 'bin', 'stendar')),
      );
      expect(installed.stderr).toContain(`Moved the old config from ${config} to ${config}-old.`);
      expect(installed.stderr).toContain(`Run ${setup}`);
    },
  );

  it('moves the config before the state, so the daemon start lock inside the state guards the move until its last rename', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);

    const installed = await setAsideRun(home, {}, release);

    expect(installed.code).toBe(0);
    const configMoved = installed.stderr.indexOf(`Moved the old config from ${config}`);
    const stateMoved = installed.stderr.indexOf(`Moved the old state from ${state}`);
    expect({ configMovedFirst: configMoved > -1 && configMoved < stateMoved }).toEqual({
      configMovedFirst: true,
    });
  });

  it('moves the config back and leaves the program files as they were when the state cannot be moved aside', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    const configBefore = treeSnapshot(config);

    const installed = await run(['install', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
      onStderr: (chunk) => {
        if (!chunk.includes(`Moved the old config from ${config}`)) return;
        mkdirSync(`${state}-old`);
        writeFileSync(path.join(`${state}-old`, 'in-the-way'), 'x\n');
      },
    });

    expect(installed.code).toBe(3);
    expect(installed.result).toEqual({ kind: 'command-failed', code: 'INSTALL_FAILED' });
    expect(installed.stderr).toContain(
      `Moved the old config back from ${config}-old to ${config}.`,
    );
    expect(setAsideNotes(installed.stderr)).toEqual([]);
    expect({
      releasePlaced: existsSync(path.join(paths.releases, release.version)),
      currentLinked: existsSync(paths.current),
      launcherLinked: existsSync(path.join(paths.bin, 'stendar')),
      stateInPlace: existsSync(path.join(state, 'product.sqlite')),
      config: treeSnapshot(config),
    }).toEqual({
      releasePlaced: false,
      currentLinked: false,
      launcherLinked: false,
      stateInPlace: true,
      config: configBefore,
    });
  });

  it('refuses with daemon-starting, lists the moves it made, and changes no program file when a daemon start takes the moved state path before install takes its start lock again', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    const startLock = composedDaemonStartLockPath(state);

    const installed = await run(['install', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
      onStderr: (chunk) => {
        if (!chunk.includes(`Moved the old state from ${state}`)) return;
        mkdirSync(state, { mode: 0o700 });
        writeFileSync(startLock, JSON.stringify({ pid: process.pid }));
      },
    });

    expect(installed.code).toBe(2);
    expect(installed.result).toEqual({
      kind: 'install-refused',
      reason: 'daemon-starting',
      setAside: [
        { directory: 'config', from: config, to: `${config}-old` },
        { directory: 'state', from: state, to: `${state}-old` },
      ],
    });
    expect(installed.stderr).toContain(
      `Stendar moved the old config from ${config} to ${config}-old, moved the old state from ${state} to ${state}-old and changed no program file.`,
    );
    expect({
      releasePlaced: existsSync(path.join(paths.releases, release.version)),
      launcherLinked: existsSync(path.join(paths.bin, 'stendar')),
      stateMoved: existsSync(path.join(`${state}-old`, 'product.sqlite')),
      startLockKept: readFileSync(startLock, 'utf8'),
    }).toEqual({
      releasePlaced: false,
      launcherLinked: false,
      stateMoved: true,
      startLockKept: JSON.stringify({ pid: process.pid }),
    });
  });

  it('refuses, lists the moves it made, and changes no program file when another daemon takes the lock at the old state path before install does', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);

    const lockPath = lockFileIn(state);
    let other: DatabaseSync | undefined;

    const installed = await run(['install', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
      onStderr: (chunk) => {
        if (!chunk.includes(`Moved the old state from ${state}`)) return;
        mkdirSync(state, { mode: 0o700 });
        other = new DatabaseSync(lockPath);
        other.exec('BEGIN EXCLUSIVE');
      },
    });
    const movedLock = lockStateOf(`${state}-old`);
    other?.close();

    expect(installed.code).toBe(2);
    expect(installed.result).toMatchObject({
      kind: 'install-refused',
      reason: 'daemon-lock-held',
      path: lockPath,
      setAside: [
        { directory: 'config', from: config, to: `${config}-old` },
        { directory: 'state', from: state, to: `${state}-old` },
      ],
    });
    expect(movedLock).toBe('free');
    expect({
      releasePlaced: existsSync(path.join(paths.releases, release.version)),
      launcherLinked: existsSync(path.join(paths.bin, 'stendar')),
      startLockLeft: existsSync(composedDaemonStartLockPath(state)),
    }).toEqual({ releasePlaced: false, launcherLinked: false, startLockLeft: false });
  });

  it('leaves neither a start lock nor an empty state directory at the old state path, nor a start lock in the moved state', async () => {
    const { home, release, state, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);

    const installed = await setAsideRun(home, {}, release);

    expect(installed.code).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(composedDaemonStartLockPath(`${state}-old`))).toBe(false);
  });

  it('picks the next free name when a directory from an earlier set-aside is in the way', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    mkdirSync(`${state}-old`);
    mkdirSync(`${config}-old`);
    mkdirSync(`${config}-old-2`);

    const installed = await setAsideRun(home, {}, release);

    expect(installed.result).toMatchObject({
      kind: 'installed',
      setAside: [
        { directory: 'state', to: `${state}-old-2` },
        { directory: 'config', to: `${config}-old-3` },
      ],
    });
    expect(readdirSync(`${state}-old`)).toEqual([]);
    expect(readFileSync(path.join(`${state}-old-2`, 'product.sqlite'), 'utf8')).toBe('state\n');
  });

  it('refuses while the daemon of the old state runs, and changes nothing', async () => {
    const { home, release, state, paths } = await anotherBuildsHome();
    removeLaunchers(paths);
    const daemon = await runningDaemon(state);
    const before = treeSnapshot(home);

    const refused = await run(['install', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
      host: thisComputer,
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'daemon-running',
      pid: daemon.pid,
    });
    expect(refused.stderr).toContain('stendar daemon stop');
    expect(treeSnapshot(home)).toEqual(before);
    expect(daemon.runs()).toBe(true);
  });

  it('moves the old state aside when nobody holds its lock, although its run record cannot be read', async () => {
    const { home, release, state } = await anotherBuildsHome();
    writeFileSync(path.join(state, 'daemon-process.json'), 'not json\n');
    const before = treeSnapshot(state);

    const installed = await setAsideRun(home, {}, release);

    expect(installed.code, installed.stderr).toBe(0);
    expect(treeSnapshot(`${state}-old`)).toEqual(before);
  });

  it('refuses while a daemon start holds the old state, and changes nothing', async () => {
    const { home, release, state, paths } = await anotherBuildsHome();
    removeLaunchers(paths);
    const releaseStart = await heldStartLock(state);
    const before = treeSnapshot(home);

    try {
      const refused = await setAsideRun(home, {}, release);

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({ kind: 'install-refused', reason: 'daemon-starting' });
      expect(treeSnapshot(home)).toEqual(before);
    } finally {
      await releaseStart.release();
    }
  });

  it.each([
    [
      'a config directory inside the state directory',
      (input: { readonly state: string }) => {
        const config = configOverride(input.state, 'config', input.state);
        return { env: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config }, unsafe: input.state };
      },
    ],
    [
      'a state directory that is the home directory',
      (input: { readonly home: string }) => {
        writeFileSync(path.join(input.home, 'product.sqlite'), 'state\n');
        return { env: { STENDAR_LOCAL_RUNTIME_STATE_DIR: input.home }, unsafe: input.home };
      },
    ],
    [
      'a state directory reached through a link to the home directory',
      (input: { readonly home: string }) => {
        const link = path.join(input.home, 'state-link');
        symlinkSync(input.home, link);
        writeFileSync(path.join(input.home, 'product.sqlite'), 'state\n');
        return { env: { STENDAR_LOCAL_RUNTIME_STATE_DIR: link }, unsafe: link };
      },
    ],
    [
      'a state directory that holds the program files',
      (input: { readonly home: string }) => {
        const share = path.join(input.home, '.local', 'share');
        writeFileSync(path.join(share, 'product.sqlite'), 'state\n');
        return { env: { STENDAR_LOCAL_RUNTIME_STATE_DIR: share }, unsafe: share };
      },
    ],
    [
      'a state directory that is the unpacked release',
      (input: { readonly release: Release }) => {
        writeFileSync(path.join(input.release.root, 'product.sqlite'), 'state\n');
        return {
          env: { STENDAR_LOCAL_RUNTIME_STATE_DIR: input.release.root },
          unsafe: input.release.root,
        };
      },
    ],
    [
      'a state directory that is also the config directory',
      (input: { readonly config: string }) => {
        writeFileSync(path.join(input.config, 'product.sqlite'), 'state\n');
        return {
          env: {
            STENDAR_LOCAL_RUNTIME_STATE_DIR: input.config,
            STENDAR_LOCAL_RUNTIME_CONFIG_DIR: input.config,
          },
          unsafe: input.config,
        };
      },
    ],
  ])('refuses to move %s, and changes nothing', async (_case, arrange) => {
    const installed = await anotherBuildsHome();
    removeLaunchers(installed.paths);
    const { env, unsafe } = arrange(installed);
    const before = treeSnapshot(installed.root);

    const refused = await setAsideRun(installed.home, env, installed.release);

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'set-aside-unsafe',
      path: unsafe,
    });
    expect(treeSnapshot(installed.root)).toEqual(before);
  });

  it('moves a config directory given with a trailing slash to a sibling, not into itself', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);

    const installed = await setAsideRun(
      home,
      { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: `${config}/` },
      release,
    );

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({
      setAside: [
        { directory: 'state', from: state, to: `${state}-old` },
        { directory: 'config', from: config, to: `${config}-old` },
      ],
    });
    expect(existsSync(config)).toBe(false);
  });

  it('moves a state link whose target is gone, unchanged, and installs fresh', async () => {
    const { root, home, release, state, config, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    rmSync(state, { recursive: true });
    symlinkSync(path.join(root, 'gone'), state);

    const installed = await setAsideRun(home, {}, release);

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({
      setAside: [
        { directory: 'state', from: state, to: `${state}-old` },
        { directory: 'config', from: config, to: `${config}-old` },
      ],
    });
    expect(readlinkSync(`${state}-old`)).toBe(path.join(root, 'gone'));
  });

  it('moves nothing when it cannot name a sibling for one of the directories', async () => {
    const { home, release, state, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    const config = configOverride(home, 'c'.repeat(252), state);

    const failed = await setAsideRun(home, { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config }, release);

    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INSTALL_FAILED' });
    expect(readFileSync(path.join(state, 'product.sqlite'), 'utf8')).toBe('state\n');
    expect(existsSync(`${state}-old`)).toBe(false);
    expect(existsSync(config)).toBe(true);
  });

  it('refuses while a process answers on the old state socket, and moves nothing', async () => {
    const { home, release, state, config, paths } = await anotherBuildsHome();
    removeLaunchers(paths);
    const socketPath = path.join(state, 'ipc', 'runtime.sock');
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    const server = createServer((socket) => {
      socket.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(socketPath, resolve);
    });
    const configBefore = treeSnapshot(config);

    try {
      const refused = await setAsideRun(home, {}, release);

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'install-refused',
        reason: 'socket-in-use',
        path: socketPath,
      });
      expect(existsSync(`${state}-old`)).toBe(false);
      expect(readFileSync(path.join(state, 'product.sqlite'), 'utf8')).toBe('state\n');
      expect(treeSnapshot(config)).toEqual(configBefore);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it('refuses while a process answers on a socket kept outside a missing state directory, and moves nothing', async () => {
    const { home, release, config, paths } =
      await oldDataToSetAside['config that another build set up, with no state']();
    removeLaunchers(paths);
    const missingState = path.join(home, 's'.repeat(120));
    const env = baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: missingState });
    const located = resolveInstallationLayout({
      build: 'release',
      platform: 'linux',
      env,
      systemInstallation: () => false,
      profileRecord: () => ({ kind: 'absent' }),
    });
    if (located.kind !== 'located') throw new Error(`no installation layout: ${located.kind}`);
    expect(existsSync(missingState)).toBe(false);
    expect(path.relative(missingState, located.socketPath).startsWith('..')).toBe(true);
    mkdirSync(path.dirname(located.socketPath), { recursive: true, mode: 0o700 });
    const server = createServer((socket) => {
      socket.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(located.socketPath, resolve);
    });
    const configBefore = treeSnapshot(config);

    try {
      const refused = await run(['install', '--set-aside-old-data'], { env, release });

      expect(refused.result).toEqual({
        kind: 'install-refused',
        reason: 'socket-in-use',
        path: located.socketPath,
      });
      expect(existsSync(`${config}-old`)).toBe(false);
      expect(treeSnapshot(config)).toEqual(configBefore);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it.each([
    [
      'the path that a relative setting reached from a linked state directory, not the one beside the link',
      ({ root, state }) => {
        const setting = path.join('..', 'secrets', 'custody.enc');
        const real = linkedElsewhere(root, 'state', state);
        plantedSecretFile(path.resolve(state, setting), 'another\n');
        return { setting, named: plantedSecretFile(path.resolve(real, setting)) };
      },
    ],
    [
      'the default path when an absolute setting gives it',
      ({ config }) => {
        const setting = path.join(config, 'secrets.enc.json');
        return { setting, named: setting };
      },
    ],
    [
      'the default path when a relative setting gives it',
      ({ state, config }) => {
        const named = path.join(realpathSync(config), 'secrets.enc.json');
        return { setting: path.relative(realpathSync(state), named), named };
      },
    ],
    [
      'a path with a space and a quote, quoted',
      ({ home }) => {
        const setting = plantedSecretFile(path.join(home, "it's here", 'custody.enc'));
        return { setting, named: `'${home}/it'\\''s here/custody.enc'` };
      },
    ],
    ['no path for the default file', () => ({})],
    ['no path for a blank setting', () => ({ setting: ' ' })],
    [
      'no path for the default file in a config directory linked from inside the state directory',
      ({ root, state, config }) => {
        const link = path.join(state, 'config');
        linkedElsewhere(root, 'config', config);
        renameSync(config, link);
        return { config: link };
      },
    ],
  ] satisfies readonly (readonly [string, (installed: OldHome) => NoteCase])[])(
    'names %s in its note about the secret file',
    async (_case, arrange) => {
      const old = await homeWithSecretFile();
      const { setting, config, named }: NoteCase = arrange(old);

      const { stderr } = await expectSetAside(
        { ...old, config: config ?? old.config },
        {
          env: {
            ...(setting === undefined ? {} : { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: setting }),
            ...(config === undefined ? {} : { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config }),
          },
          named,
        },
      );

      expect(stderr).toContain(named ?? 'any encrypted secret file');
    },
  );

  it('names the secret file even when it stops after the moves, because the next run no longer finds the old state', async () => {
    const old = await homeWithSecretFile();
    const { root, state } = old;
    const setting = path.join('..', 'secrets', 'custody.enc');
    const named = plantedSecretFile(path.resolve(linkedElsewhere(root, 'state', state), setting));

    await expectSetAside(old, {
      env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: setting },
      named,
      stopped: {
        reason: 'daemon-starting',
        onStderr: (chunk) => {
          if (!chunk.includes(`Moved the old state from ${state}`)) return;
          mkdirSync(state, { mode: 0o700 });
          writeFileSync(composedDaemonStartLockPath(state), JSON.stringify({ pid: process.pid }));
        },
      },
    });

    expect(existsSync(path.join(state, 'product.sqlite'))).toBe(false);
  });

  it('leaves a secret file that a setting keeps outside both directories as it was, closed to a new passphrase, and another path free for one', async () => {
    const old = await homeWithSecretFile();
    const file = path.join(old.home, 'secrets', 'custody.enc');
    const oldPassphrase = randomBytes(16).toString('hex');
    const newPassphrase = randomBytes(16).toString('hex');
    expect(await custodyAt(file, oldPassphrase)).toBe(true);
    const sealed = readFileSync(file, 'utf8');

    await expectSetAside(old, {
      env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: file },
      named: file,
    });

    expect(readFileSync(file, 'utf8')).toBe(sealed);
    await expect(custodyAt(file, newPassphrase)).rejects.toMatchObject({
      name: 'UnlockPassphraseRejected',
    });
    expect(await custodyAt(path.join(old.home, 'new', 'custody.enc'), newPassphrase)).toBe(true);
  });

  it('keeps state and config that this release set up where they are, and repairs the install', async () => {
    const { home, release, state, config, paths } = await installedHome();
    removeProgramFiles(paths);

    const repaired = await setAsideRun(home, {}, release);

    expect(repaired.code).toBe(0);
    expect(repaired.result).toMatchObject({ kind: 'repaired', retained: { state, config } });
    expect(repaired.result).not.toHaveProperty('setAside');
    expect(existsSync(`${state}-old`)).toBe(false);
  });

  it('rejects --set-aside-old-data together with --system, which keeps its data in place, and changes nothing', async () => {
    const { home, release, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);
    const before = treeSnapshot(home);

    const refused = await run(['install', '--system', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
    });

    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain(
      "error: option '--set-aside-old-data' cannot be used with option '--system'\n",
    );
    expect(treeSnapshot(home)).toEqual(before);
  });

  it('names the option in the refusal that it resolves', async () => {
    const { home, release, paths } = await anotherBuildsHome();
    removeProgramFiles(paths);

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.stderr).toContain('stendar install --set-aside-old-data');
  });
});

describe('stendar install with no kept state', () => {
  it('refuses when the config directory was set up by another build, and changes nothing', async () => {
    const { home, release, state, config, paths } = await installedHome();
    writeFileSync(
      setupReleaseRecordPath(config),
      setupReleaseRecordText({ release: '0.1.0-beta.2', stateDirectory: state }),
    );
    rmSync(state, { recursive: true });
    removeProgramFiles(paths);
    const before = treeSnapshot(home);

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'upgrade-unavailable',
      installed: '0.1.0-beta.2',
      release: release.version,
    });
    expect(refused.stderr).toContain(`0.1.0-beta.2 set up the config in ${config}`);
    expect(treeSnapshot(home)).toEqual(before);
  });

  it('refuses when the setup release record cannot be read, and changes nothing', async () => {
    const { home, release, state, config, paths } = await installedHome();
    writeFileSync(setupReleaseRecordPath(config), '{"version":"setup-release.v2"}\n');
    rmSync(state, { recursive: true });
    removeProgramFiles(paths);
    const before = treeSnapshot(home);

    const refused = await run(['install'], { env: baseEnv(home), release });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'kept-data-unknown',
      path: setupReleaseRecordPath(config),
    });
    expect(refused.stderr).toContain(`${setupReleaseRecordPath(config)} could not be read`);
    expect(treeSnapshot(home)).toEqual(before);
  });

  it('fails without changing anything when it cannot check the state directory for a database', async () => {
    const { home, release, state, paths } = await installedHome();
    rmSync(state, { recursive: true });
    symlinkSync(state, state);
    removeProgramFiles(paths);
    const before = treeSnapshot(path.join(home, '.local', 'share'));

    const failed = await run(['install'], { env: baseEnv(home), release });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INSTALL_FAILED' });
    expect(failed.stderr).toContain('ELOOP');
    expect(treeSnapshot(path.join(home, '.local', 'share'))).toEqual(before);
    expect(existsSync(path.join(home, '.stendar-install.lock'))).toBe(false);
  });
});

describe('stendar install and uninstall on a computer that runs the system service', () => {
  const serviceComputer = () => {
    const touched: string[] = [];
    const systemHost: SystemHost = {
      systemdRuns: () => true,
      installed: () => true,
      uid: () => 0,
      superuser: 0,
      arch: 'x64',
      glibc: true,
      paths: systemPaths,
      computer: new SystemComputer({
        run: async (command) => {
          touched.push(command);
          return { code: 0, stdout: '' };
        },
        chown: (entry) => {
          touched.push(entry);
        },
      }),
      lockHelper: () => {
        touched.push('lock helper');
        return lockHelper();
      },
      settleMilliseconds: 50,
    };
    return { systemHost, touched };
  };

  it('refuses to install, points to the command for the service, and changes nothing', async () => {
    const { home, release } = await installedHome();
    const { systemHost } = serviceComputer();
    const before = treeSnapshot(home);

    const refused = await run(['install'], { env: baseEnv(home), release, systemHost });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({ kind: 'install-refused', reason: 'system-installation' });
    expect(refused.stderr).toContain('sudo stendar install --system');
    expect(treeSnapshot(home)).toEqual(before);
  });

  it("uninstalls the program files in the user's home, keeps their state and config, and says that the system installation stays", async () => {
    const { home, state, config, paths } = await installedHome();
    const { systemHost, touched } = serviceComputer();
    const kept = [treeSnapshot(state), treeSnapshot(config)];

    const removed = await run(['uninstall'], { env: baseEnv(home), systemHost });

    expect(removed.code, removed.stderr).toBe(0);
    expect(removed.result).toMatchObject({
      kind: 'uninstalled',
      removed: matching.arrayContaining([paths.current, paths.releases]),
      retained: { state, config },
      systemInstallation: 'kept',
    });
    expect(existsSync(paths.releases)).toBe(false);
    expect([treeSnapshot(state), treeSnapshot(config)]).toEqual(kept);
    expect(removed.stderr).toContain(
      'The system installation stays on this computer. To remove it, run sudo stendar uninstall --system.',
    );
    expect(touched).toEqual([]);
  });

  it("removes nothing while a daemon uses the user's own state, and names a step that does not reach the service", async () => {
    const { home, state } = await installedHome();
    const { systemHost } = serviceComputer();
    const uninstall = (host?: HostFacts) =>
      run(['uninstall'], {
        env: baseEnv(home),
        systemHost,
        ...(host === undefined ? {} : { host }),
      });
    const holder = await holdDaemonLock(state);
    recordRunOf(state, holder.pid);
    const before = treeSnapshot(home);

    const recorded = await uninstall(thisComputer);
    const locked = await uninstall();
    const after = treeSnapshot(home);
    await holder.end();

    expect(recorded.result).toMatchObject({ reason: 'daemon-running', pid: holder.pid });
    expect(recorded.stderr).toContain(`End it with \`kill ${String(holder.pid)}\``);
    expect(locked.result).toMatchObject({ reason: 'daemon-lock-held', path: lockFileIn(state) });
    expect(locked.stderr).toContain(`\`fuser ${lockFileIn(state)}\``);
    for (const { code, stderr } of [recorded, locked]) {
      expect(code).toBe(2);
      expect(stderr).not.toContain('stendar daemon stop');
    }
    expect(after).toEqual(before);
    expect((await uninstall()).code).toBe(0);
  });
});

describe('stendar install over state that another build set up', () => {
  it.each([
    ['an older', 2, 'upgrade-unavailable'],
    ['a newer', 4, 'older-version'],
  ] as const)(
    'refuses when %s build set up the kept state, and changes nothing',
    async (_age, keptBeta, reason) => {
      const { home, release, state, config, paths } = await installedHome();
      const keptVersion = `0.1.0-beta.${String(keptBeta)}`;
      writeFileSync(
        setupReleaseRecordPath(config),
        setupReleaseRecordText({ release: keptVersion, stateDirectory: state }),
      );
      removeProgramFiles(paths);
      const before = treeSnapshot(home);

      const refused = await run(['install'], { env: baseEnv(home), release });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'install-refused',
        reason,
        installed: keptVersion,
        release: release.version,
      });
      expect(refused.stderr).toContain(state);
      expect(treeSnapshot(home)).toEqual(before);
    },
  );

  it.each([
    ['is missing', (record: string) => rmSync(record), 'is missing'],
    [
      'cannot be read',
      (record: string) => writeFileSync(record, '{"release":3}\n'),
      'could not be read',
    ],
    [
      'names a development build',
      (record: string, state: string) =>
        writeFileSync(
          record,
          setupReleaseRecordText({ release: 'development', stateDirectory: state }),
        ),
      'names development, which is not a release',
    ],
    [
      'describes another state directory',
      (record: string) =>
        writeFileSync(
          record,
          setupReleaseRecordText({ release: '0.1.0-beta.3', stateDirectory: '/elsewhere/state' }),
        ),
      'describes the state in /elsewhere/state instead',
    ],
  ] as const)(
    'refuses when the setup release record %s and no release is linked, names the record, and changes nothing',
    async (_problem, damageRecord, wording) => {
      const { home, release, config, state, paths } = await installedHome();
      damageRecord(setupReleaseRecordPath(config), state);
      removeProgramFiles(paths);
      const before = treeSnapshot(home);

      const refused = await run(['install'], { env: baseEnv(home), release });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'install-refused',
        reason: 'kept-data-unknown',
        path: setupReleaseRecordPath(config),
      });
      expect(refused.stderr).toContain(`${setupReleaseRecordPath(config)} ${wording}`);
      expect(treeSnapshot(home)).toEqual(before);
    },
  );
});

const daemonHolds = {
  'the recorded daemon runs': async (state: string) => {
    const { pid } = await runningDaemon(state);
    return { refusal: { reason: 'daemon-running', pid }, release: async () => undefined };
  },
  'the recorded daemon runs although its record says that it stopped': async (state: string) => {
    const { pid } = await holdDaemonLock(state);
    recordRunOf(state, pid, { end: { kind: 'stopped' } });
    return { refusal: { reason: 'daemon-running', pid }, release: async () => undefined };
  },
  'a daemon start holds the state': async (state: string) => {
    const lock = await heldStartLock(state);
    return { refusal: { reason: 'daemon-starting' }, release: () => lock.release() };
  },
} as const;

const daemonScopeAt = (stateDirectory: string, home: string): DaemonScope => {
  const installation = UserInstallation.of({
    profile: 'same-user',
    configDirectory: path.join(home, 'config'),
    stateDirectory,
    socketPath: path.join(home, 'runtime.sock'),
  });
  if (installation === undefined) throw new Error('the test installation belongs to this user');
  return {
    stateDirectory,
    hold: DaemonHold.onInstallation({ installation, host: host() }),
  };
};

describe('a change to the installed release', () => {
  it('compiles only with the evidence that the daemon guard hands its work', () => {
    expect(changeErrors.guarded).toStrictEqual([]);
    expect(codesOf(changeErrors.minted)).toStrictEqual([diagnosticCodes.privateConstructor]);
    expect(codesOf(changeErrors.forged)).toStrictEqual([diagnosticCodes.typeNotAssignable]);
  });

  it('refuses to place a release through a change that the guarded work kept after the guard ended, and places nothing', async () => {
    const { root, home } = workspace();
    const paths = { ...layout(home), lock: path.join(home, '.stendar-install.lock') };
    const source = unpackedRelease(root, 3);
    const target = path.join(paths.releases, '0.1.0-beta.3');
    const lock = await heldLock(paths.lock);
    try {
      let kept: ReleaseChange | undefined;
      const outcome = await ReleaseChange.whileDaemonQuiet(
        {
          lock,
          layout: paths,
          daemon: daemonScopeAt(path.join(home, 'state'), home),
          advice: testAdvice,
          warn: () => undefined,
        },
        (change) => {
          kept = change;
        },
      );
      if (kept === undefined) throw new Error('the guard ran no work');
      const leaked = kept;

      expect(outcome.kind).toBe('changed');
      expect(() => {
        placeRelease(leaked, source.root, target);
      }).toThrow(`the release change in ${paths.data} ended`);
      expect(existsSync(target)).toBe(false);
    } finally {
      await lock.release();
    }
  });

  it('holds the daemon start lock through its work when the state directory is absent, then leaves neither the lock nor that directory', async () => {
    const { root, home } = workspace();
    const paths = { ...layout(home), lock: path.join(home, '.stendar-install.lock') };
    const state = path.join(home, '.local', 'state', 'stendar');
    const source = unpackedRelease(root, 3);
    const target = path.join(paths.releases, '0.1.0-beta.3');
    const lock = await heldLock(paths.lock);
    try {
      const contended: string[] = [];
      const outcome = await ReleaseChange.whileDaemonQuiet(
        {
          lock,
          layout: paths,
          daemon: daemonScopeAt(state, home),
          advice: testAdvice,
          warn: () => undefined,
        },
        async (change) => {
          mkdirSync(paths.releases, { recursive: true, mode: 0o755 });
          placeRelease(change, source.root, target);
          const contender = await attemptComposedDaemonStartLock(state);
          contended.push(contender.kind);
          if (contender.kind === 'held') await contender.lock.release();
        },
      );

      expect(outcome.kind).toBe('changed');
      expect(contended).toEqual(['busy']);
      expect(existsSync(target)).toBe(true);
      expect(existsSync(state)).toBe(false);
      expect(existsSync(path.dirname(state))).toBe(false);
    } finally {
      await lock.release();
    }
  });

  it('takes the daemon start lock again at the state path once it moves the state aside, holds it for the rest of the work, then leaves neither that lock nor the state directory it made', async () => {
    const { root, home } = workspace();
    const paths = { ...layout(home), lock: path.join(home, '.stendar-install.lock') };
    const state = path.join(home, '.local', 'state', 'stendar');
    mkdirSync(state, { recursive: true });
    writeFileSync(path.join(state, 'product.sqlite'), 'state\n');
    const source = unpackedRelease(root, 3);
    const target = path.join(paths.releases, '0.1.0-beta.3');
    const lock = await heldLock(paths.lock);
    try {
      const contended: string[] = [];
      const moved: string[] = [];
      const outcome = await ReleaseChange.whileDaemonQuiet(
        {
          lock,
          layout: paths,
          daemon: daemonScopeAt(state, home),
          advice: testAdvice,
          warn: () => undefined,
        },
        async (change) => {
          const aside = await change.moveStateAside({ from: state, to: `${state}-old` }, () => {
            moved.push(`${state}-old`);
          });
          mkdirSync(paths.releases, { recursive: true, mode: 0o755 });
          placeRelease(change, source.root, target);
          const contender = await attemptComposedDaemonStartLock(state);
          contended.push(contender.kind);
          if (contender.kind === 'held') await contender.lock.release();
          return aside.kind;
        },
      );

      expect(outcome).toEqual({ kind: 'changed', value: 'moved' });
      expect(moved).toEqual([`${state}-old`]);
      expect(contended).toEqual(['busy']);
      expect(readFileSync(path.join(`${state}-old`, 'product.sqlite'), 'utf8')).toBe('state\n');
      expect(existsSync(composedDaemonStartLockPath(`${state}-old`))).toBe(false);
      expect(existsSync(state)).toBe(false);
    } finally {
      await lock.release();
    }
  });
});

describe('stendar install and uninstall while a daemon holds the kept state', () => {
  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      Object.entries(daemonHolds).map(([holds, held]) => [command, holds, held] as const),
    ),
  )(
    'refuses stendar %s while %s, says to stop the daemon first, and changes nothing',
    async (command, _holds, held) => {
      const { home, release, state, paths } = await installedHome();
      removeLaunchers(paths);
      const { refusal, release: releaseHold } = await held(state);
      try {
        const before = treeSnapshot(home);

        const refused = await run([command], { env: baseEnv(home), release, host: thisComputer });

        expect(refused.code).toBe(2);
        expect(refused.result).toEqual({ kind: `${command}-refused`, ...refusal });
        expect(refused.stderr).toContain('stendar daemon stop');
        expect(refused.stderr).toContain(`run stendar ${command} again`);
        expect(treeSnapshot(home)).toEqual(before);
      } finally {
        await releaseHold();
      }
    },
  );

  it('refuses stendar uninstall run from a source checkout while the daemon of the installed release runs, because uninstall removes that release', async () => {
    const { home, state, paths } = await installedHome();
    removeLaunchers(paths);
    const { refusal } = await daemonHolds['the recorded daemon runs'](state);
    const before = treeSnapshot(home);

    const refused = await run(['uninstall'], { env: baseEnv(home), host: thisComputer });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({ kind: 'uninstall-refused', ...refusal });
    expect(treeSnapshot(home)).toEqual(before);
  });

  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      damagedLockRows.map(([damage, lock]) => [command, damage, lock] as const),
    ),
  )(
    'refuses stendar %s, names the daemon start lock and says to repair it, and changes nothing, when that lock %s',
    async (command, _description, lock) => {
      const { home, release, state, paths } = await installedHome();
      removeLaunchers(paths);
      const lockPath = composedDaemonStartLockPath(state);
      lock.place(lockPath);
      const before = treeSnapshot(home);

      const refused = await run([command], { env: baseEnv(home), release });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: `${command}-refused`,
        reason: 'start-lock-unavailable',
        path: lockPath,
        detail: matching.stringContaining(lock.detail),
      });
      expect(refused.stderr).toContain(`could not take the daemon start lock ${lockPath}`);
      expect(refused.stderr).toContain(
        `remove that path, and ${lockPath}.reclaim if it is there, once no daemon start runs, then run stendar ${command} again`,
      );
      expect(treeSnapshot(home)).toEqual(before);
    },
  );
});

describe('stendar install and uninstall beside the daemon lock', () => {
  it.each(['install', 'uninstall'] as const)(
    'refuses stendar %s while a process holds it that only a run record of an earlier build names, changes nothing, and goes on once that process has ended',
    async (command) => {
      const { home, release, state } = await installedHome();
      const holder = await holdDaemonLock(state);
      recordRunOf(state, holder.pid, { version: 'daemon-process.v1' });
      const lockPath = lockFileIn(state);
      try {
        const before = treeSnapshot(home);

        const refused = await run([command], { env: baseEnv(home), release, host: thisComputer });

        expect(refused.code).toBe(2);
        expect(refused.result).toEqual({
          kind: `${command}-refused`,
          reason: 'daemon-lock-held',
          path: lockPath,
        });
        expect(refused.stderr).toContain(
          `Find that process with \`fuser ${lockPath}\`. If no other stendar command runs, end it. If that shows no process, restart this computer, then run stendar ${command} again`,
        );
        expect(treeSnapshot(home)).toEqual(before);
        expect(holder.runs()).toBe(true);
      } finally {
        await holder.end();
      }
      expect((await run([command], { env: baseEnv(home), release })).code).toBe(0);
    },
  );

  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      (['daemon-process.v1', 'daemon-process.v2'] as const).map((version) => ({
        command,
        version,
      })),
    ),
  )(
    'lets stendar $command go on, and signals nothing, when nobody holds it although a $version record names a process that runs',
    async ({ command, version }) => {
      const { home, release, state } = await installedHome();
      const bystander = await holdDaemonLock(home);
      recordRunOf(state, bystander.pid, { version });

      const outcome = await run([command], { env: baseEnv(home), release, host: thisComputer });

      expect(outcome.code, outcome.stderr).toBe(0);
      expect(bystander.runs()).toBe(true);
    },
  );

  it.each(['install', 'uninstall'] as const)(
    'refuses stendar %s when the file is damaged, names the way out, and goes on after it',
    async (command) => {
      const { home, release, state } = await installedHome();
      const lockPath = lockFileIn(state);
      writeFileSync(lockPath, 'not a database '.repeat(900));

      const refused = await run([command], { env: baseEnv(home), release });
      rmSync(lockPath);
      const again = await run([command], { env: baseEnv(home), release });

      expect(refused.result).toEqual({
        kind: `${command}-refused`,
        reason: 'daemon-lock-unreadable',
        path: lockPath,
      });
      expect(refused.stderr).toContain(
        `check with \`fuser ${lockPath}\` that no process has it open, then remove it, then run stendar ${command} again`,
      );
      expect(again.code, again.stderr).toBe(0);
    },
  );

  it('moves no old data aside under a real daemon that answers on no socket, names it by the record that it wrote, and by the lock alone once that record is gone', async () => {
    const { home, release, state } = await installedHome();
    const env = {
      ...baseEnv(home),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(home, 'daemon-config'),
    };
    const installation = UserInstallation.of({
      profile: 'same-user',
      configDirectory: env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
      stateDirectory: state,
      socketPath: path.join(state, 'ipc', 'runtime.sock'),
    });
    if (installation === undefined) throw new Error('the test installation belongs to this user');
    const started = await Effect.runPromise(
      DaemonHold.onInstallation({ installation, host: defaultHostFacts }).whileNoDaemonRuns(
        (held) =>
          held.launch({ kind: 'daemon-start' }, (turn) =>
            spawnEnrollmentDaemonAs(undefined)({
              turn,
              env,
              stateDirectory: state,
              logDescriptor: process.stderr.fd,
              locked: true,
            }),
          ),
      ),
    );
    if (started.kind !== 'done') throw new Error('nothing holds the lock of the test installation');
    const { child, startup } = started.value.launched;
    const setAside = () =>
      run(['install', '--set-aside-old-data'], { env: baseEnv(home), release, host: thisComputer });
    try {
      expect(await Effect.runPromise(startup)).toEqual({ kind: 'started' });
      expect(readDaemonRunRecord(state)).toMatchObject({
        kind: 'present',
        record: { version: 'daemon-process.v2', pid: child.pid, end: { kind: 'started' } },
      });
      const before = treeEntries(state);

      const named = await setAside();
      const afterNamed = treeEntries(state);
      rmSync(path.join(state, 'daemon-process.json'));
      const unnamed = await setAside();

      expect(named.result).toEqual({
        kind: 'install-refused',
        reason: 'daemon-running',
        pid: child.pid,
      });
      expect(afterNamed).toEqual(before);
      expect(unnamed.result).toEqual({
        kind: 'install-refused',
        reason: 'daemon-lock-held',
        path: lockFileIn(state),
      });
      expect(treeEntries(state)).toEqual(before.filter((entry) => entry !== 'daemon-process.json'));
      expect(child.exitCode).toBeNull();
      expect(lockStateOf(state)).toBe('held');
    } finally {
      await stopChild(child);
    }
  }, 60_000);

  it('holds the lock of the old state through the move, and a lock of its own at the state path afterwards', async () => {
    const { home } = workspace();
    const paths = { ...layout(home), lock: path.join(home, '.stendar-install.lock') };
    const state = path.join(home, 'state');
    mkdirSync(state, { recursive: true });
    writeFileSync(lockFileIn(state), '', { mode: 0o600 });
    const lock = await heldLock(paths.lock);
    try {
      const held: unknown[] = [];
      await ReleaseChange.whileDaemonQuiet(
        {
          lock,
          layout: paths,
          daemon: daemonScopeAt(state, home),
          advice: testAdvice,
          warn: () => undefined,
        },
        async (change) => {
          await change.moveStateAside({ from: state, to: `${state}-old` }, () => {
            held.push(lockStateOf(`${state}-old`));
          });
          held.push(lockStateOf(`${state}-old`), lockStateOf(state));
        },
      );

      expect(held).toEqual(['held', 'held', 'held']);
      expect(lockStateOf(`${state}-old`)).toBe('free');
    } finally {
      await lock.release();
    }
  });

  it.each([
    {
      change: 'places a release',
      attempt: async (change: ReleaseChange, at: string, source: string) => {
        placeRelease(change, source, path.join(at, 'releases', '0.1.0-beta.3'));
      },
    },
    {
      change: 'replaces a link',
      attempt: async (change: ReleaseChange, at: string) => {
        replaceWithLink(change, path.join(at, 'current'), 'releases/0.1.0-beta.3');
      },
    },
    {
      change: 'removes an installed entry',
      attempt: async (change: ReleaseChange, at: string) => {
        removeInstalled(change, path.join(at, 'current'));
      },
    },
    {
      change: 'makes a directory',
      attempt: async (change: ReleaseChange, at: string) => {
        makeDirectory(change, path.join(at, 'bin'));
      },
    },
    {
      change: 'moves the config aside',
      attempt: async (change: ReleaseChange, at: string) => {
        moveDataAside(change.held, {
          directory: 'config',
          from: path.join(at, 'state'),
          to: path.join(at, 'config-old'),
        });
      },
    },
    {
      change: 'moves the state aside',
      attempt: async (change: ReleaseChange, at: string) => {
        const state = path.join(at, 'state');
        await change.moveStateAside({ from: state, to: `${state}-old` }, () => undefined);
      },
    },
  ])(
    'ends a change before it $change when the file of the lock was replaced meanwhile',
    async ({ attempt }) => {
      const { root, home } = workspace();
      const paths = { ...layout(home), lock: path.join(home, '.stendar-install.lock') };
      const at = path.join(home, 'installed');
      const state = path.join(at, 'state');
      mkdirSync(path.join(at, 'releases'), { recursive: true });
      mkdirSync(state, { mode: 0o700 });
      symlinkSync('releases/0.1.0-beta.2', path.join(at, 'current'));
      const source = unpackedRelease(root, 3);
      const lock = await heldLock(paths.lock);
      let before: string[] = [];
      try {
        const outcome = await ReleaseChange.whileDaemonQuiet(
          {
            lock,
            layout: paths,
            daemon: daemonScopeAt(state, home),
            advice: testAdvice,
            warn: () => undefined,
          },
          async (change) => {
            rmSync(lockFileIn(state));
            writeFileSync(lockFileIn(state), '', { mode: 0o600 });
            before = treeSnapshot(at);
            await attempt(change, at, source.root);
          },
        );
        const startLock = path.relative(at, composedDaemonStartLockPath(state));

        expect(outcome).toMatchObject({
          kind: 'occupied',
          occupant: {
            kind: 'lock-lost',
            path: lockFileIn(state),
            detail: 'its file was removed or replaced',
          },
        });
        expect(before).not.toEqual([]);
        expect(treeSnapshot(at)).toEqual(
          before.filter((entry) => !entry.startsWith(`${startLock}:`)),
        );
      } finally {
        await lock.release();
      }
    },
  );

  const agentComputerHomeOfAnotherBuild = async () => {
    const installed = await agentComputerHome();
    rmSync(setupReleaseRecordPath(installed.config));
    return installed;
  };

  const steadyLock =
    'Find the program that removes or replaces that file, or that ends stendar commands, and stop it';

  const replacedLockOnce =
    (text: string, state: string) =>
    (chunk: string): void => {
      if (!chunk.includes(text)) return;
      rmSync(lockFileIn(state), { force: true });
      writeFileSync(lockFileIn(state), '', { mode: 0o600 });
    };

  it.each([
    ['own account', anotherBuildsHome],
    ["agent's own computer", agentComputerHomeOfAnotherBuild],
  ] as const)(
    'keeps the old state where it is on the %s profile, says to move the old config back, and then goes on, when the file of the lock is replaced after stendar install moved the old config aside',
    async (_profile, prepare) => {
      const { home, release, state, config, paths } = await prepare();
      removeProgramFiles(paths);

      const refused = await run(['install', '--set-aside-old-data'], {
        env: baseEnv(home),
        release,
        onStderr: replacedLockOnce(`Moved the old config from ${config}`, state),
      });

      expect(refused.code).toBe(2);
      expect(refused.result).toMatchObject({
        kind: 'install-refused',
        reason: 'daemon-lock-lost',
        setAside: [{ directory: 'config', from: config, to: `${config}-old` }],
      });
      expect(refused.stderr).toContain(
        `Stendar moved the old config from ${config} to ${config}-old and changed no program file, and may not have finished. ${steadyLock}, then move ${config}-old back to ${config} and run stendar install --set-aside-old-data again.`,
      );
      expect(existsSync(config)).toBe(false);
      expect(existsSync(path.join(state, 'product.sqlite'))).toBe(true);
      expect(existsSync(`${state}-old`)).toBe(false);
      expect(existsSync(path.join(paths.releases, release.version))).toBe(false);

      renameSync(`${config}-old`, config);
      const again = await setAsideRun(home, {}, release);
      expect(again.code, again.stderr).toBe(0);
      expect(existsSync(path.join(`${state}-old`, 'product.sqlite'))).toBe(true);
      expect(existsSync(state)).toBe(false);
    },
  );

  it('says how to set up again when the file of the lock is replaced after stendar install moved all old data aside', async () => {
    const { home, release, state, config, paths } = await agentComputerHomeOfAnotherBuild();
    removeProgramFiles(paths);

    const refused = await run(['install', '--set-aside-old-data'], {
      env: baseEnv(home),
      release,
      onStderr: replacedLockOnce(`Moved the old state from ${state}`, `${state}-old`),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      reason: 'daemon-lock-lost',
      setAside: [
        { directory: 'config', from: config, to: `${config}-old` },
        { directory: 'state', from: state, to: `${state}-old` },
      ],
    });
    expect(refused.stderr).toContain(`${steadyLock}, then run stendar install again.`);
    expect(refused.stderr).toContain('Run stendar setup --profile agent-computer');
    expect((await run(['install'], { env: baseEnv(home), release })).code).toBe(0);
  });
});

describe('stendar uninstall', () => {
  it('removes the release directories, current, and both links, keeps state and config, prints the retained paths, and tells the user to remove the stendar entry from each AI client', async () => {
    const { home, state, config, paths } = await installedHome();
    recordRunOf(state, process.pid, { end: { kind: 'stopped' } });
    const stateBefore = treeEntries(state);
    const configBefore = treeEntries(config);

    const removed = await run(['uninstall'], { env: baseEnv(home) });

    expect(removed.code).toBe(0);
    expect(removed.result).toMatchObject({
      kind: 'uninstalled',
      retained: { state, config },
    });
    expect(existsSync(paths.releases)).toBe(false);
    expect(existsSync(paths.current)).toBe(false);
    expect(existsSync(path.join(paths.bin, 'stendar'))).toBe(false);
    expect(existsSync(path.join(paths.bin, 'stendar-mcp-http'))).toBe(false);
    expect(existsSync(path.join(paths.bin, 'stendar-mcp-stdio'))).toBe(false);
    expect(treeEntries(state)).toEqual(stateBefore);
    expect(treeEntries(config)).toEqual(configBefore);
    expect(removed.stderr).toContain(state);
    expect(removed.stderr).toContain(config);
    expect(removed.stderr).toContain('Remove the stendar entry from each AI client');
  });

  it.each([
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR', 'product.sqlite'],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR', 'custody.json'],
  ] as const)(
    'refuses and removes nothing when the configured %s directory lies inside the installed release',
    async (_kind, variable, sentinel) => {
      const { home, release, paths } = await installedHome();
      const nested = path.join(paths.releases, release.version, 'fixture-data');
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, sentinel), 'keep me\n');
      const before = treeEntries(home);

      const refused = await run(['uninstall'], { env: baseEnv(home, { [variable]: nested }) });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'uninstall-refused',
        reason: 'data-inside-program',
        path: nested,
      });
      expect(refused.stderr).toContain(nested);
      expect(readFileSync(path.join(nested, sentinel), 'utf8')).toBe('keep me\n');
      expect(treeEntries(home)).toEqual(before);
    },
  );

  it('refuses when the configured state directory reaches the release through current', async () => {
    const { home, paths } = await installedHome();
    const throughCurrent = path.join(paths.current, 'fixture-state');
    mkdirSync(throughCurrent);
    writeFileSync(path.join(throughCurrent, 'product.sqlite'), 'keep me\n');
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: throughCurrent }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: throughCurrent });
    expect(readFileSync(path.join(throughCurrent, 'product.sqlite'), 'utf8')).toBe('keep me\n');
    expect(treeEntries(home)).toEqual(before);
  });

  it.each([
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR'],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR'],
  ] as const)(
    'refuses and removes nothing when the configured %s directory reaches an outside directory through current and a release link',
    async (_kind, variable) => {
      const { root, home, release, paths } = await installedHome();
      const outside = path.join(root, 'fixture-data');
      mkdirSync(outside);
      writeFileSync(path.join(outside, 'product.sqlite'), 'keep me\n');
      const link = path.join(paths.releases, release.version, 'linked-data');
      symlinkSync(outside, link);
      const throughCurrent = path.join(paths.current, 'linked-data');
      const before = treeEntries(home);

      const refused = await run(['uninstall'], {
        env: baseEnv(home, { [variable]: throughCurrent }),
      });

      expect(refused.code).toBe(2);
      expect(refused.result).toEqual({
        kind: 'uninstall-refused',
        reason: 'data-inside-program',
        path: throughCurrent,
      });
      expect(refused.stderr).toContain(throughCurrent);
      expect(readlinkSync(link)).toBe(outside);
      expect(readFileSync(path.join(throughCurrent, 'product.sqlite'), 'utf8')).toBe('keep me\n');
      expect(treeEntries(home)).toEqual(before);
    },
  );

  it('refuses when the configured state directory reaches current through a link of its own', async () => {
    const { root, home, release, paths } = await installedHome();
    const outside = path.join(root, 'fixture-data');
    mkdirSync(outside);
    symlinkSync(outside, path.join(paths.releases, release.version, 'linked-data'));
    symlinkSync(paths.current, path.join(home, 'program'));
    const aliased = path.join(home, 'program', 'linked-data');
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: aliased }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: aliased });
    expect(treeEntries(home)).toEqual(before);
  });

  it('fails and removes nothing when the config override is invalid and the state directory lies inside the release', async () => {
    const { home, release, paths } = await installedHome();
    const nested = path.join(paths.releases, release.version, 'fixture-data');
    mkdirSync(nested);
    writeFileSync(path.join(nested, 'product.sqlite'), 'keep me\n');
    const before = treeEntries(home);

    const failed = await run(['uninstall'], {
      env: baseEnv(home, {
        STENDAR_LOCAL_RUNTIME_STATE_DIR: nested,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: 'relative/path',
      }),
    });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INVALID_INSTALLATION_PATHS' });
    expect(failed.stderr).toContain('STENDAR_LOCAL_RUNTIME_CONFIG_DIR');
    expect(failed.stderr).toContain('Then run stendar uninstall again');
    expect(readFileSync(path.join(nested, 'product.sqlite'), 'utf8')).toBe('keep me\n');
    expect(treeEntries(home)).toEqual(before);
  });

  it('fails, asks for an absolute HOME, and removes nothing when HOME is unset', async () => {
    const { home, paths } = await installedHome();
    const before = treeEntries(home);

    const failed = await run(['uninstall'], { env: { PATH: '/usr/bin:/bin' } });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'INVALID_INSTALLATION_PATHS' });
    expect(failed.stderr).toContain('Set HOME to an absolute path');
    expect(failed.stderr).not.toContain('unset');
    expect(existsSync(paths.current)).toBe(true);
    expect(treeEntries(home)).toEqual(before);
  });

  it.each([
    ['state', 'STENDAR_LOCAL_RUNTIME_STATE_DIR'],
    ['config', 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR'],
  ] as const)(
    'uninstalls and keeps the configured %s directory when it is a hard link to the current link kept outside the program files',
    async (field, variable) => {
      const { root, home, release, paths } = await installedHome();
      const retained = hardLinkedCurrent(root, paths, release.version);

      const removed = await run(['uninstall'], {
        env: baseEnv(home, { [variable]: retained }),
      });

      expect(removed.code).toBe(0);
      expect(removed.result).toMatchObject({
        kind: 'uninstalled',
        retained: { [field]: retained },
      });
      expect(existsSync(paths.current)).toBe(false);
      expect(readFileSync(path.join(retained, 'product.sqlite'), 'utf8')).toBe('keep me\n');
    },
  );

  it('refuses when the configured state directory goes through another hard link to current inside the data directory, which still leads into the release', async () => {
    const { root, home, release, paths } = await installedHome();
    const outside = path.join(root, 'fixture-data');
    mkdirSync(outside);
    symlinkSync(outside, path.join(paths.releases, release.version, 'linked-data'));
    const alias = path.join(paths.data, 'current-alias');
    linkSync(paths.current, alias);
    const throughAlias = path.join(alias, 'linked-data');
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: throughAlias }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: throughAlias });
    expect(treeEntries(home)).toEqual(before);
  });

  it('keeps a configured state directory reached through a link outside the program files', async () => {
    const { root, home, paths } = await installedHome();
    const outside = path.join(root, 'fixture-data');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'product.sqlite'), 'keep me\n');
    const aliased = path.join(home, 'state-link');
    symlinkSync(outside, aliased);

    const removed = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: aliased }),
    });

    expect(removed.code).toBe(0);
    expect(removed.result).toMatchObject({ kind: 'uninstalled', retained: { state: aliased } });
    expect(existsSync(paths.releases)).toBe(false);
    expect(readFileSync(path.join(aliased, 'product.sqlite'), 'utf8')).toBe('keep me\n');
  });

  it('removes only the program files when the configured state directory holds the releases tree, and keeps the state files', async () => {
    const { home, paths } = await installedHome();
    writeFileSync(path.join(paths.data, 'product.sqlite'), 'keep me\n');

    const removed = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: paths.data }),
    });

    expect(removed.code).toBe(0);
    expect(removed.result).toMatchObject({ kind: 'uninstalled', retained: { state: paths.data } });
    expect(treeEntries(paths.data)).toEqual(['product.sqlite']);
    expect(readFileSync(path.join(paths.data, 'product.sqlite'), 'utf8')).toBe('keep me\n');
  });

  it('refuses when the configured state directory is a link inside the release that points elsewhere', async () => {
    const { root, home, release, paths } = await installedHome();
    const elsewhere = path.join(root, 'outside-state');
    mkdirSync(elsewhere);
    writeFileSync(path.join(elsewhere, 'product.sqlite'), 'keep me\n');
    const linked = path.join(paths.releases, release.version, 'linked-state');
    symlinkSync(elsewhere, linked);
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: linked }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: linked });
    expect(readlinkSync(linked)).toBe(elsewhere);
    expect(treeEntries(home)).toEqual(before);
  });

  it('refuses when the configured state directory inside the release does not exist yet', async () => {
    const { home, release, paths } = await installedHome();
    const notYet = path.join(paths.releases, release.version, 'later', 'state');
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: notYet }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: notYet });
    expect(treeEntries(home)).toEqual(before);
  });

  it('refuses when XDG_STATE_HOME places the state directory inside the release', async () => {
    const { home, release, paths } = await installedHome();
    const stateHome = path.join(paths.releases, release.version, 'xdg-state');
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { XDG_STATE_HOME: stateHome }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({
      reason: 'data-inside-program',
      path: path.join(stateHome, 'stendar'),
    });
    expect(treeEntries(home)).toEqual(before);
  });

  it('keeps an empty configured state directory that holds the releases tree', async () => {
    const { home, paths } = await installedHome();

    const removed = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: paths.data }),
    });

    expect(removed.code).toBe(0);
    expect(removed.result).toMatchObject({ kind: 'uninstalled', retained: { state: paths.data } });
    expect(treeEntries(paths.data)).toEqual([]);
  });

  it('fails without removing anything when the configured state path cannot be resolved', async () => {
    const { home } = await installedHome();
    const loop = path.join(home, 'loop');
    symlinkSync(loop, loop);
    const before = treeEntries(home);

    const failed = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(loop, 'state') }),
    });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'UNINSTALL_FAILED' });
    expect(treeEntries(home)).toEqual(before);
  });

  it('refuses when the configured state path climbs back into the release after a link', async () => {
    const { home, release, paths } = await installedHome();
    const inside = path.join(paths.releases, release.version, 'lib');
    symlinkSync(path.join(inside, 'cli'), path.join(home, 'into-release'));
    const climbing = `${path.join(home, 'into-release')}/../fixture-state`;
    const before = treeEntries(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: climbing }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ reason: 'data-inside-program', path: climbing });
    expect(treeEntries(home)).toEqual(before);
  });

  it('reports a failed uninstall as a command failure with the cause on stderr', async () => {
    const { home, root } = await installedHome();
    const notADirectory = path.join(root, 'data-file');
    writeFileSync(notADirectory, 'not a directory\n');

    const failed = await run(['uninstall'], {
      env: { ...baseEnv(home), XDG_DATA_HOME: notADirectory },
    });

    expect(failed.code).toBe(3);
    expect(failed.result).toEqual({ kind: 'command-failed', code: 'UNINSTALL_FAILED' });
    expect(failed.stderr).toContain('stendar uninstall failed: ');
  });

  it('leaves a ~/.local/bin entry that does not point at the installed launcher', async () => {
    const { home, root, paths } = await installedHome();
    const elsewhere = path.join(root, 'elsewhere-stendar');
    writeFileSync(elsewhere, '#!/bin/sh\n');
    rmSync(path.join(paths.bin, 'stendar'));
    symlinkSync(elsewhere, path.join(paths.bin, 'stendar'));

    const removed = await run(['uninstall'], { env: baseEnv(home) });

    expect(removed.code).toBe(0);
    expect(readlinkSync(path.join(paths.bin, 'stendar'))).toBe(elsewhere);
    expect(existsSync(path.join(paths.bin, 'stendar-mcp-stdio'))).toBe(false);
    expect(existsSync(paths.current)).toBe(false);
  });
});

describe('install and uninstall with an encrypted secret file override', () => {
  const secretVariable = 'STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE';

  const secretFileIn = (directory: string): string => {
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'secrets.enc.json');
    writeFileSync(file, '{"sealed":"keep me"}\n', { mode: 0o600 });
    return file;
  };

  it.each([
    [
      'inside the installed release',
      (paths: ReturnType<typeof layout>, version: string) =>
        path.join(paths.releases, version, 'fixture-secrets'),
    ],
    [
      'reached through current',
      (paths: ReturnType<typeof layout>) => path.join(paths.current, 'fixture-secrets'),
    ],
  ] as const)(
    'refuses uninstall and reinstall and leaves the file and program files unchanged when its override lies %s',
    async (_where, directoryOf) => {
      const { home, release, paths } = await installedHome();
      const file = secretFileIn(directoryOf(paths, release.version));
      const before = treeSnapshot(home);

      const uninstall = await run(['uninstall'], {
        env: baseEnv(home, { [secretVariable]: file }),
      });
      const reinstall = await run(['install'], {
        env: baseEnv(home, { [secretVariable]: file }),
        release,
      });

      expect(uninstall.code).toBe(2);
      expect(uninstall.result).toEqual({
        kind: 'uninstall-refused',
        reason: 'data-inside-program',
        path: file,
      });
      expect(uninstall.stderr).toContain(secretVariable);
      expect(reinstall.code).toBe(2);
      expect(reinstall.result).toEqual({
        kind: 'install-refused',
        reason: 'data-inside-program',
        path: file,
      });
      expect(reinstall.stderr).toContain(secretVariable);
      expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
      expect(treeSnapshot(home)).toEqual(before);
    },
  );

  it('refuses uninstall when a relative override, resolved from the state directory where the daemon runs, lies inside the release', async () => {
    const { home, release, paths, state } = await installedHome();
    const file = secretFileIn(path.join(paths.releases, release.version, 'fixture-secrets'));
    const relative = path.relative(state, file);
    const before = treeSnapshot(home);

    const refused = await run(['uninstall'], {
      env: baseEnv(home, { [secretVariable]: relative }),
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'uninstall-refused',
      reason: 'data-inside-program',
      path: file,
    });
    expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
    expect(treeSnapshot(home)).toEqual(before);
  });

  it('refuses uninstall and reinstall when a relative override climbs out of a linked state directory into the release', async () => {
    const { home, release, paths } = await installedHome();
    const realState = path.join(paths.data, 'linked-state');
    mkdirSync(realState, { mode: 0o700 });
    writeFileSync(path.join(realState, 'product.sqlite'), 'state\n');
    const linkedState = path.join(home, 'linked-state');
    symlinkSync(realState, linkedState);
    const file = secretFileIn(path.join(paths.releases, release.version, 'fixture-secrets'));
    const env = baseEnv(home, {
      STENDAR_LOCAL_RUNTIME_STATE_DIR: linkedState,
      [secretVariable]: path.join(
        '..',
        'releases',
        release.version,
        'fixture-secrets',
        'secrets.enc.json',
      ),
    });
    const before = treeSnapshot(home);

    const uninstall = await run(['uninstall'], { env });
    const reinstall = await run(['install'], { env, release });

    expect(uninstall.code).toBe(2);
    expect(uninstall.result).toEqual({
      kind: 'uninstall-refused',
      reason: 'data-inside-program',
      path: file,
    });
    expect(reinstall.code).toBe(2);
    expect(reinstall.result).toEqual({
      kind: 'install-refused',
      reason: 'data-inside-program',
      path: file,
    });
    expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
    expect(treeSnapshot(home)).toEqual(before);
  });

  it('refuses uninstall and reinstall when the linked state directory was removed but its link and the release file remain', async () => {
    const { home, release, paths } = await installedHome();
    const realState = path.join(paths.data, 'removed-state');
    mkdirSync(realState, { mode: 0o700 });
    const linkedState = path.join(home, 'linked-state');
    symlinkSync(realState, linkedState);
    const file = secretFileIn(path.join(paths.releases, release.version, 'fixture-secrets'));
    rmSync(realState, { recursive: true });
    const env = baseEnv(home, {
      STENDAR_LOCAL_RUNTIME_STATE_DIR: linkedState,
      [secretVariable]: path.join(
        '..',
        'releases',
        release.version,
        'fixture-secrets',
        'secrets.enc.json',
      ),
    });
    const before = treeSnapshot(home);

    const uninstall = await run(['uninstall'], { env });
    const reinstall = await run(['install'], { env, release });

    expect(uninstall.code).toBe(2);
    expect(uninstall.result).toEqual({
      kind: 'uninstall-refused',
      reason: 'data-inside-program',
      path: file,
    });
    expect(reinstall.code).toBe(2);
    expect(reinstall.result).toEqual({
      kind: 'install-refused',
      reason: 'data-inside-program',
      path: file,
    });
    expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
    expect(treeSnapshot(home)).toEqual(before);
  });

  it.each([
    [
      'ends in a parent step',
      (state: string) => {
        mkdirSync(path.join(state, 'sub'));
        return path.join(state, 'sub') + path.sep + '..';
      },
    ],
    [
      'ends in a link to itself',
      (state: string) => {
        symlinkSync('.', path.join(state, 'dot'));
        return path.join(state, 'dot');
      },
    ],
  ] as const)(
    'refuses uninstall and reinstall when the state path %s and a relative override reaches the release',
    async (_shape, stateDirectoryOf) => {
      const { home, release, paths, state } = await installedHome();
      const file = secretFileIn(path.join(paths.releases, release.version, 'fixture-secrets'));
      const env = baseEnv(home, {
        STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectoryOf(state),
        [secretVariable]: path.relative(state, file),
      });
      const before = treeSnapshot(home);

      const uninstall = await run(['uninstall'], { env });
      const reinstall = await run(['install'], { env, release });

      expect(uninstall.code).toBe(2);
      expect(uninstall.result).toEqual({
        kind: 'uninstall-refused',
        reason: 'data-inside-program',
        path: file,
      });
      expect(reinstall.code).toBe(2);
      expect(reinstall.result).toEqual({
        kind: 'install-refused',
        reason: 'data-inside-program',
        path: file,
      });
      expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
      expect(treeSnapshot(home)).toEqual(before);
    },
  );

  it('uninstalls and keeps the file when its override lies outside the program files', async () => {
    const { root, home, paths } = await installedHome();
    const file = secretFileIn(path.join(root, 'fixture-secrets'));

    const removed = await run(['uninstall'], { env: baseEnv(home, { [secretVariable]: file }) });

    expect(removed.code).toBe(0);
    expect(removed.result).toMatchObject({ kind: 'uninstalled' });
    expect(existsSync(paths.releases)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('{"sealed":"keep me"}\n');
  });
});

describe('a fresh install', () => {
  it('refuses and creates nothing when the configured state directory sits under a current entry that does not exist yet', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);
    const underCurrent = path.join(layout(home).current, 'state');

    const refused = await run(['install'], {
      env: baseEnv(home, { STENDAR_LOCAL_RUNTIME_STATE_DIR: underCurrent }),
      release,
    });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'install-refused',
      reason: 'data-inside-program',
      path: underCurrent,
    });
    expect(treeEntries(home)).toEqual([]);
  });
});

describe('setup in an installed release', () => {
  const licenseLine = (releaseRoot: string): string =>
    `This release is licensed under the GNU Affero General Public License, version 3 only, in ${path.join(releaseRoot, 'LICENSE')}, with the additional permission in ${path.join(releaseRoot, 'LICENSE-ADDITIONAL-PERMISSION')}.`;

  it('prints the path of the shipped licence before it asks for anything', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);

    const setup = await run(['setup'], { env: baseEnv(home), release });

    expect(setup.stderr.split('\n')[0]).toBe(licenseLine(release.root));
    expect(setup.stderr).toContain('Non-interactive setup requires --route and --recovery-codes.');
  });

  it('prints no licence path from a development build, which ships no licence text', async () => {
    const { root, home } = workspace();

    const setup = await run(['setup'], {
      env: baseEnv(home),
      release: { root, stamp: { kind: 'development' } },
    });

    expect(setup.stderr).not.toContain('GNU Affero General Public License');
    expect(setup.stderr).toContain('Non-interactive setup requires --route and --recovery-codes.');
  });

  it('prints the licence path before the WSL keep-alive guidance under WSL', async () => {
    const { root, home } = workspace();
    const release = unpackedRelease(root, 3);

    const setup = await run(['setup'], {
      env: baseEnv(home),
      release,
      host: host({ kernelRelease: () => '5.15.167.4-microsoft-standard-WSL2' }),
    });

    const lines = setup.stderr.split('\n');
    expect(lines[0]).toBe(licenseLine(release.root));
    expect(lines.indexOf('instanceIdleTimeout=-1')).toBeGreaterThan(0);
  });
});

const spotBases = [
  'outside',
  'data',
  'beside-current',
  'beside-releases',
  'release',
  'current',
  'release-link-out',
  'current-link-out',
  'link-to-current',
  'link-to-release',
  'link-to-outside',
  'current-hard-link-outside',
  'current-hard-link-in-data',
  'climb-from-release',
] as const;

interface Spot {
  readonly base: (typeof spotBases)[number];
  readonly tail: readonly string[];
  readonly trailingSlash: boolean;
  readonly present: boolean;
}

type DirectoryChoice =
  | { readonly kind: 'default' }
  | { readonly kind: 'variable' | 'xdg' | 'profile-record'; readonly spot: Spot }
  | { readonly kind: 'relative-xdg' }
  | { readonly kind: 'invalid'; readonly value: string };

type SecretChoice =
  | { readonly kind: 'default' }
  | { readonly kind: 'absolute' | 'relative'; readonly spot: Spot };

interface KeptLayout {
  readonly state: DirectoryChoice;
  readonly config: DirectoryChoice;
  readonly secret: SecretChoice;
}

const spot: fc.Arbitrary<Spot> = fc.record({
  base: fc.constantFrom(...spotBases),
  tail: fc.array(fc.constantFrom('kept', 'nested'), { maxLength: 2 }),
  trailingSlash: fc.boolean(),
  present: fc.boolean(),
});

const validDirectoryChoice = (kinds: readonly ('variable' | 'xdg' | 'profile-record')[]) =>
  fc.oneof(
    { arbitrary: fc.constant<DirectoryChoice>({ kind: 'default' }), weight: 1 },
    { arbitrary: fc.record({ kind: fc.constantFrom(...kinds), spot }), weight: 3 },
  );

const invalidDirectoryChoice: fc.Arbitrary<DirectoryChoice> = fc.oneof(
  fc.constant<DirectoryChoice>({ kind: 'relative-xdg' }),
  fc.record({
    kind: fc.constant('invalid' as const),
    value: fc.constantFrom('relative/path', ' /leading-space'),
  }),
);

const secretChoice: fc.Arbitrary<SecretChoice> = fc.oneof(
  fc.constant<SecretChoice>({ kind: 'default' }),
  fc.record({ kind: fc.constantFrom('absolute', 'relative'), spot }),
);

const validKeptLayout: fc.Arbitrary<KeptLayout> = fc.record({
  state: validDirectoryChoice(['variable', 'xdg', 'profile-record']),
  config: validDirectoryChoice(['variable', 'xdg']),
  secret: secretChoice,
});

const invalidKeptLayout: fc.Arbitrary<KeptLayout> = fc.oneof(
  fc.record({
    state: invalidDirectoryChoice,
    config: fc.oneof(validDirectoryChoice(['variable', 'xdg']), invalidDirectoryChoice),
    secret: secretChoice,
  }),
  fc.record({
    state: validDirectoryChoice(['variable', 'xdg', 'profile-record']),
    config: invalidDirectoryChoice,
    secret: secretChoice,
  }),
);

const withoutTrailingSlash = (location: string): string => location.replace(/\/+$/u, '');

const keptFileOf = (directory: string): string => `${withoutTrailingSlash(directory)}/kept.txt`;

const madeDirectories = (location: string): boolean => {
  let prefix = '';
  for (const name of location.split('/').filter((part) => part !== '')) {
    prefix = `${prefix}/${name}`;
    const info = statSync(prefix, { throwIfNoEntry: false });
    if (info !== undefined && !info.isDirectory()) return false;
    if (info === undefined) {
      try {
        mkdirSync(prefix);
      } catch {
        return false;
      }
    }
  }
  return true;
};

const leadOf = (location: string): string => {
  const parts = location.split('/').filter((part) => part !== '');
  let prefix = '';
  let reached = { depth: 0, dev: statSync('/').dev, ino: statSync('/').ino };
  for (const [index, name] of parts.entries()) {
    prefix = `${prefix}/${name}`;
    const info = statSync(prefix, { throwIfNoEntry: false });
    if (info === undefined) break;
    reached = { depth: index + 1, dev: info.dev, ino: info.ino };
  }
  if (reached.depth < parts.length) return JSON.stringify(reached);
  const keptFile = statSync(location).isDirectory() ? keptFileOf(location) : location;
  return JSON.stringify({
    ...reached,
    mark: existsSync(keptFile) ? readFileSync(keptFile, 'utf8') : undefined,
  });
};

const recordAgentComputerProfile = (config: string, stateDirectory: string): void => {
  writeFileSync(
    installationProfileRecordPath(config),
    installationProfileRecordText({ profile: 'agent-computer', stateDirectory }),
  );
};

const keptLayoutHome = async (kept: KeptLayout) => {
  const installed = await installedHome();
  const { root, home, paths, release } = installed;
  const inRelease = path.join(paths.releases, release.version);
  for (const directory of ['outside', 'outside-linked', 'links']) {
    mkdirSync(path.join(root, directory));
  }
  for (const name of ['current-notes', 'releases-notes']) mkdirSync(path.join(paths.data, name));
  symlinkSync(path.join(root, 'outside-linked'), path.join(inRelease, 'out'));
  symlinkSync(paths.current, path.join(root, 'links', 'to-current'));
  symlinkSync(inRelease, path.join(root, 'links', 'to-release'));
  symlinkSync(path.join(root, 'outside'), path.join(root, 'links', 'to-outside'));
  symlinkSync(path.join(inRelease, 'lib'), path.join(root, 'links', 'into-lib'));
  const dataCopy = path.join(root, 'data-copy');
  mkdirSync(path.join(dataCopy, 'releases', release.version), { recursive: true });
  linkSync(paths.current, path.join(dataCopy, 'current-hard-link'));
  linkSync(paths.current, path.join(paths.data, 'current-hard-link'));
  const bases: Record<Spot['base'], string> = {
    outside: path.join(root, 'outside'),
    data: paths.data,
    'beside-current': path.join(paths.data, 'current-notes'),
    'beside-releases': path.join(paths.data, 'releases-notes'),
    release: inRelease,
    current: paths.current,
    'release-link-out': path.join(inRelease, 'out'),
    'current-link-out': path.join(paths.current, 'out'),
    'link-to-current': path.join(root, 'links', 'to-current'),
    'link-to-release': path.join(root, 'links', 'to-release'),
    'link-to-outside': path.join(root, 'links', 'to-outside'),
    'current-hard-link-outside': path.join(dataCopy, 'current-hard-link'),
    'current-hard-link-in-data': path.join(paths.data, 'current-hard-link'),
    'climb-from-release': `${path.join(root, 'links', 'into-lib')}/..`,
  };
  const spotPath = (place: Spot): string =>
    `${bases[place.base]}${place.tail.map((name) => `/${name}`).join('')}${place.trailingSlash ? '/' : ''}`;
  const env = baseEnv(home);
  const keep = (location: string, wanted: boolean, mark: string): void => {
    if (wanted && madeDirectories(location)) {
      writeFileSync(keptFileOf(location), mark);
      writeFileSync(`${withoutTrailingSlash(location)}/beside-kept.txt`, mark);
    }
  };
  const directory = (
    choice: DirectoryChoice,
    variables: { readonly override: string; readonly xdg: string },
    fallback: string,
  ): string | undefined => {
    switch (choice.kind) {
      case 'default':
        return fallback;
      case 'relative-xdg':
        env[variables.xdg] = 'relative/xdg';
        return fallback;
      case 'invalid':
        env[variables.override] = choice.value;
        return undefined;
      case 'xdg': {
        env[variables.xdg] = spotPath(choice.spot);
        const location = path.join(spotPath(choice.spot), 'stendar');
        keep(location, choice.spot.present, variables.override);
        return location;
      }
      case 'variable':
      case 'profile-record': {
        const location =
          choice.kind === 'variable'
            ? spotPath(choice.spot)
            : path.normalize(spotPath(choice.spot));
        if (choice.kind === 'variable') env[variables.override] = location;
        keep(location, choice.spot.present, variables.override);
        return location;
      }
    }
  };
  const config = directory(
    kept.config,
    { override: 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR', xdg: 'XDG_CONFIG_HOME' },
    installed.config,
  );
  const state = directory(
    kept.state,
    { override: 'STENDAR_LOCAL_RUNTIME_STATE_DIR', xdg: 'XDG_STATE_HOME' },
    installed.state,
  );
  if (state !== undefined && kept.state.kind === 'profile-record') {
    if (
      config !== undefined &&
      existsSync(config) &&
      madeDirectories(path.dirname(installationProfileRecordPath(config)))
    ) {
      recordAgentComputerProfile(config, state);
    } else {
      env.STENDAR_LOCAL_RUNTIME_STATE_DIR = state;
    }
  }
  const secret = (): string | undefined => {
    if (kept.secret.kind === 'default') {
      return config === undefined ? undefined : path.join(config, 'secrets.enc.json');
    }
    const target = path.join(withoutTrailingSlash(spotPath(kept.secret.spot)), 'secrets.enc.json');
    const realState =
      state !== undefined && existsSync(state) ? realpathSync.native(state) : undefined;
    const value =
      kept.secret.kind === 'absolute'
        ? target
        : realState === undefined
          ? undefined
          : path.relative(realState, target);
    if (value === undefined) return undefined;
    env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE = value;
    const location = path.resolve(realState ?? path.sep, value);
    if (kept.secret.spot.present && madeDirectories(path.dirname(location))) {
      writeFileSync(location, 'secret file\n');
    }
    return location;
  };
  const secretFile = secret();
  return {
    root,
    paths,
    release,
    env,
    keptPaths: [state, config, secretFile].filter((location) => location !== undefined),
  };
};

const keptPathsThatDependOnProgramFiles = async (kept: KeptLayout): Promise<readonly number[]> => {
  const shadow = await keptLayoutHome(kept);
  try {
    const before = shadow.keptPaths.map(leadOf);
    removeProgramFiles(shadow.paths);
    return shadow.keptPaths.flatMap((location, index) =>
      leadOf(location) === before[index] ? [] : [index],
    );
  } finally {
    rmSync(shadow.root, { recursive: true, force: true });
  }
};

const keptTree = (location: string, data: string): string[] => {
  const real = realpathSync.native(location);
  const holdsProgramFiles = real === realpathSync.native(data);
  return treeSnapshot(real).filter(
    (entry) =>
      !holdsProgramFiles ||
      !['current', 'releases'].some(
        (name) => entry === name || entry.startsWith(`${name} `) || entry.startsWith(`${name}/`),
      ),
  );
};

const keptLayoutRuns = propertyRunParameters(process.env[SEED_SETTING], {
  seeded: 80,
  random: 80,
});

const invalidLayoutRuns = propertyRunParameters(process.env[SEED_SETTING], {
  seeded: 30,
  random: 30,
});

describe.each([
  ['uninstall', 'uninstall-refused'],
  ['install', 'install-refused'],
] as const)('stendar %s over generated layouts of kept data', (command, refusedKind) => {
  const runCommand = (subject: Awaited<ReturnType<typeof keptLayoutHome>>) =>
    run([command], {
      env: subject.env,
      ...(command === 'install' ? { release: subject.release } : {}),
    });

  it('refuses for data inside the program exactly when removing the program files would change where a kept path leads, names that path, and otherwise leaves every kept path leading to the same files', async () => {
    await fc.assert(
      fc.asyncProperty(validKeptLayout, async (kept) => {
        const dependent = await keptPathsThatDependOnProgramFiles(kept);
        const subject = await keptLayoutHome(kept);
        try {
          const workspaceBefore = treeSnapshot(subject.root);
          const existing = subject.keptPaths.filter((location) => existsSync(location));
          const leadsBefore = existing.map(leadOf);
          const treesBefore = existing.map((location) =>
            statSync(location).isDirectory() ? keptTree(location, subject.paths.data) : [],
          );
          const outcome = await runCommand(subject);
          if (outcome.code === 0) {
            expect(existing.map(leadOf)).toEqual(leadsBefore);
            expect(
              existing.map((location) =>
                statSync(location).isDirectory() ? keptTree(location, subject.paths.data) : [],
              ),
            ).toEqual(treesBefore);
          } else {
            expect(treeSnapshot(subject.root)).toEqual(workspaceBefore);
          }
          const refusedForProgramData =
            outcome.result?.kind === refusedKind && outcome.result.reason === 'data-inside-program';
          expect(refusedForProgramData, outcome.stderr).toBe(dependent.length > 0);
          if (refusedForProgramData) {
            expect(dependent.map((index) => subject.keptPaths[index])).toContain(
              outcome.result?.path,
            );
          } else if (command === 'uninstall' || outcome.result?.reason !== 'kept-data-unknown') {
            expect(outcome.code, outcome.stderr).toBe(0);
          }
        } finally {
          rmSync(subject.root, { recursive: true, force: true });
        }
      }),
      keptLayoutRuns,
    );
  }, 300_000);

  it('fails on an invalid path override and changes nothing', async () => {
    await fc.assert(
      fc.asyncProperty(invalidKeptLayout, async (kept) => {
        const subject = await keptLayoutHome(kept);
        try {
          const workspaceBefore = treeSnapshot(subject.root);
          const outcome = await runCommand(subject);
          expect(outcome.result).toEqual({
            kind: 'command-failed',
            code: 'INVALID_INSTALLATION_PATHS',
          });
          expect(treeSnapshot(subject.root)).toEqual(workspaceBefore);
        } finally {
          rmSync(subject.root, { recursive: true, force: true });
        }
      }),
      invalidLayoutRuns,
    );
  }, 300_000);
});
