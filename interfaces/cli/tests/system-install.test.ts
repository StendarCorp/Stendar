import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { stopChild } from '@stendar/control/resources/process-signal';
import {
  readDaemonRunRecord,
  readProcessStartTime,
  recordEncryptedFileCustody,
  writeDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import cliPackage from '../package.json' with { type: 'json' };
import { NO_OFF_HOST_APPROVAL_ROUTE_NOTICE } from '@stendar/control/authority/proposals';
import {
  setupReleaseRecordPath,
  setupReleaseRecordText,
  SYSTEM_INSTALLATION,
} from '@stendar/control/lifecycle';
import { composedDaemonStartLockPath } from '../src/integration/child-env.js';
import {
  startCollectingStartupFailure,
  type SpawnDaemon,
} from '../src/integration/daemon-launch.js';
import { integrationExitCodes, type IntegrationRuntime } from '../src/integration/execute.js';
import type { HostFacts } from '../src/integration/host-platform.js';
import {
  resolveIntegrationRuntime,
  runIntegrationArgv,
  type ReleaseStamp,
  type SecretInputStream,
} from '../src/integration/index.js';
import { LocalWorkFailed } from '../src/integration/local-work.js';
import {
  executeSystemSetup,
  prepareSetupUnlock,
  systemSetupFinishedMessage,
  unlockKeyOf,
  type SetupRun,
  type SystemHost,
  type SystemPaths,
  type UnlockSourceChoice,
  systemdRunsAt,
} from '../src/integration/system-install.js';
import type { SealingHost } from '../src/integration/unlock-key.js';
import { adviceWords } from './advised-commands.js';
import { damagedLockRows } from './damaged-lock.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';
import { treeSnapshot } from './file-tree.js';
import { heldLock, heldStartLock } from './start-lock.js';
import { promptedTerminal } from './passphrase-terminal-harness.js';
import { matching } from '../../../tests/matchers.js';

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
        }),
    ),
  );
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const commit = '0123456789abcdef0123456789abcdef01234567';
const serviceUid = 991;
const serviceGid = 991;
const clientGid = 992;

const unpackedRelease = (root: string, beta: number) => {
  const version = `0.1.0-beta.${String(beta)}`;
  const releaseRoot = unpackedReleaseTree({
    root: path.join(root, `unpacked-${String(beta)}`),
    version,
  });
  const stamp: ReleaseStamp = { kind: 'release', version, commit };
  return { version, root: releaseRoot, stamp };
};

const facts = (
  kernelRelease = '6.8.0-45-generic',
  processStartTime: HostFacts['processStartTime'] = () => undefined,
): HostFacts => ({
  kernelRelease: () => kernelRelease,
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'root',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'unknown' }),
  processStartTime,
});

type StartResult = 'ready' | 'locked' | 'failed';

interface FakeSystem {
  readonly host: SystemHost;
  readonly paths: SystemPaths;
  readonly calls: string[];
  readonly owners: Map<string, readonly [number, number]>;
  readonly inputs: { readonly line: string; readonly input: string }[];
  readonly credentialsAtStart: (string | undefined)[];
  service: string;
  accountUid: number;
  systemdRuns: boolean;
  stopsTo: string;
  installed: boolean;
  starts: (credential: string | undefined) => StartResult;
}

const systemLockCommandsRefuse =
  'sudo stendar setup --system, sudo stendar install --system, sudo stendar uninstall --system, sudo stendar daemon start and sudo stendar daemon unlock refuse';

const testRunner = process.getuid?.() ?? 0;

const fakeSystem = (
  options: {
    readonly uid?: number;
    readonly arch?: string;
    readonly systemd?: number;
    readonly accounts?: boolean;
  } = {},
): FakeSystem => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-system-install-'));
  roots.push(root);
  const paths: SystemPaths = {
    programDirectory: path.join(root, 'opt', 'stendar'),
    launcherDirectory: path.join(root, 'usr', 'local', 'bin'),
    configDirectory: path.join(root, 'etc', 'stendar'),
    stateDirectory: path.join(root, 'var', 'lib', 'stendar'),
    runtimeDirectory: path.join(root, 'run', 'stendar'),
    socketPath: path.join(root, 'run', 'stendar', 'runtime.sock'),
    trustRecordPath: path.join(root, 'run', 'stendar', 'installation-trust.json'),
    unitPath: path.join(root, 'etc', 'systemd', 'system', 'stendar.service'),
    lockMarkerPath: path.join(root, 'run', 'stendar', 'runtime-locked'),
    credentialDirectory: path.join(root, 'run', 'credstore'),
    encryptedCredentialDirectory: path.join(root, 'etc', 'credstore.encrypted'),
  };
  mkdirSync(path.dirname(paths.unitPath), { recursive: true });
  const calls: string[] = [];
  const owners = new Map<string, readonly [number, number]>();
  const created = new Set<string>(options.accounts === true ? ['useradd', 'groupadd'] : []);
  const credentialFile = path.join(paths.credentialDirectory, 'stendar.unlock-passphrase');
  const startService = async (): Promise<void> => {
    const credential = existsSync(credentialFile)
      ? readFileSync(credentialFile, 'utf8')
      : undefined;
    system.credentialsAtStart.push(credential);
    rmSync(paths.runtimeDirectory, { recursive: true, force: true });
    const result = system.starts(credential);
    if (result === 'failed') {
      system.service = 'failed';
      return;
    }
    mkdirSync(paths.runtimeDirectory, { recursive: true });
    system.service = 'active';
    if (result === 'locked') {
      writeFileSync(paths.lockMarkerPath, '{"version":"runtime-lock.v1"}\n');
      return;
    }
    writeFileSync(paths.trustRecordPath, '{}\n');
    const server = createServer((socket) => {
      socket.destroy();
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(paths.socketPath, resolve);
    });
  };
  const system: FakeSystem = {
    paths,
    calls,
    owners,
    inputs: [],
    credentialsAtStart: [],
    service: 'inactive',
    accountUid: serviceUid,
    systemdRuns: true,
    stopsTo: 'inactive',
    installed: false,
    starts: () => 'ready',
    host: {
      systemdRuns: () => system.systemdRuns,
      installed: () => system.installed,
      uid: () => options.uid ?? testRunner,
      superuser: testRunner,
      arch: options.arch ?? 'x64',
      glibc: true,
      paths,
      chown: (entry, uid, gid) => {
        owners.set(entry, [uid, gid]);
      },
      run: async (command, args, input) => {
        const line = [command, ...args].join(' ');
        calls.push(line);
        if (input !== undefined) system.inputs.push({ line, input: input.toString('utf8') });
        if (command === 'systemd-creds' && args[0] === 'encrypt') {
          writeFileSync(args.at(-1) ?? '', 'sealed');
          return { code: 0, stdout: '' };
        }
        if (
          line === 'systemctl start stendar.service' ||
          line === 'systemctl restart stendar.service'
        ) {
          await startService();
          return { code: system.service === 'failed' ? 1 : 0, stdout: '' };
        }
        if (line === 'systemctl --version') {
          return { code: 0, stdout: `systemd ${String(options.systemd ?? 255)} (255.4)\n` };
        }
        if (command === 'useradd' || command === 'groupadd') {
          created.add(command);
          return { code: 0, stdout: '' };
        }
        if (line === 'getent passwd stendar') {
          return created.has('useradd')
            ? {
                code: 0,
                stdout: `stendar:x:${String(system.accountUid)}:${String(serviceGid)}::/var/lib/stendar:/usr/sbin/nologin\n`,
              }
            : { code: 2, stdout: '' };
        }
        if (line === 'getent group stendar-clients') {
          return created.has('groupadd')
            ? { code: 0, stdout: `stendar-clients:x:${String(clientGid)}:\n` }
            : { code: 2, stdout: '' };
        }
        if (line === 'systemctl stop stendar.service') {
          system.service = system.stopsTo;
          return { code: 0, stdout: '' };
        }
        if (line === 'systemctl is-active stendar.service') {
          return { code: system.service === 'active' ? 0 : 3, stdout: `${system.service}\n` };
        }
        return { code: 0, stdout: '' };
      },
    },
  };
  return system;
};

const reportedResult = (stdout: string): Record<string, unknown> | undefined => {
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const parsed: unknown = line.length === 0 ? undefined : JSON.parse(line);
  const envelope =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return envelope as Record<string, unknown> | undefined;
};

const run = async (
  argv: readonly string[],
  input: {
    readonly system: FakeSystem;
    readonly release?: { readonly root: string; readonly stamp: ReleaseStamp };
    readonly kernelRelease?: string;
    readonly processStartTime?: HostFacts['processStartTime'];
    readonly typed?: readonly string[];
  },
) => {
  const terminal = input.typed === undefined ? undefined : promptedTerminal(input.typed);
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
    stdin: terminal?.input ?? (Readable.from([]) as SecretInputStream),
    stdout: sink((chunk) => {
      stdout += chunk;
    }),
    stderr:
      terminal?.output.stream ??
      sink((chunk) => {
        stderr += chunk;
      }),
    env: { HOME: '/root', PATH: '/usr/bin' },
    platform: 'linux',
    stdinIsTTY: terminal !== undefined,
    host: facts(input.kernelRelease, input.processStartTime),
    nodeEngineRange: cliPackage.engines.node,
    systemHost: input.system.host,
    ...(input.release === undefined ? {} : { release: releaseSourceAt(input.release) }),
  });
  return {
    code,
    result: reportedResult(stdout),
    stderr: terminal?.output.text() ?? stderr,
  };
};

const modeOf = (entry: string): number => lstatSync(entry).mode & 0o777;

describe('stendar install --system refusals', () => {
  it.each([
    ['a user who is not root', { uid: testRunner + 1 }, undefined, 'not-root'],
    ['an arm64 host', { arch: 'arm64' }, undefined, 'unsupported-host'],
    ['systemd older than 251', { systemd: 250 }, undefined, 'systemd-too-old'],
    ['WSL', {}, '5.15.153.1-microsoft-standard-WSL2', 'unsupported-host'],
  ] as const)('refuses %s and writes nothing', async (_label, options, kernelRelease, reason) => {
    const system = fakeSystem(options);
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    const outcome = await run(['install', '--system'], {
      system,
      release,
      ...(kernelRelease === undefined ? {} : { kernelRelease }),
    });
    expect(outcome.result).toEqual({ kind: 'system-install-refused', reason });
    expect(existsSync(system.paths.programDirectory)).toBe(false);
    expect(existsSync(system.paths.unitPath)).toBe(false);
    expect(system.calls.filter((call) => !call.startsWith('systemctl --version'))).toEqual([]);
  });

  it('refuses a service account that is root, and names no process to end', async () => {
    const system = fakeSystem();
    system.accountUid = 0;

    const outcome = await run(['install', '--system'], {
      system,
      release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
    });

    expect(outcome.result).toEqual({
      kind: 'system-install-refused',
      reason: 'account-unusable',
    });
    expect(outcome.stderr).not.toContain('kill');
  });

  it('refuses a development build', async () => {
    const system = fakeSystem();
    const outcome = await run(['install', '--system'], {
      system,
      release: {
        root: path.dirname(system.paths.programDirectory),
        stamp: { kind: 'development' },
      },
    });
    expect(outcome.result).toEqual({ kind: 'system-install-refused', reason: 'not-a-release' });
    expect(existsSync(system.paths.unitPath)).toBe(false);
  });
});

describe('stendar install --system', () => {
  it('creates the service account, the owner-only state and config, a root-owned release and a hardened unit, and enables nothing', async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    const outcome = await run(['install', '--system'], { system, release });

    expect(outcome.code).toBe(0);
    expect(outcome.result).toMatchObject({ kind: 'system-installed', version: release.version });
    expect(system.calls).toContain('groupadd --system stendar-clients');
    expect(system.calls).toContain(
      `useradd --system --user-group --no-create-home --home-dir ${system.paths.stateDirectory} --shell /usr/sbin/nologin stendar`,
    );
    for (const directory of [system.paths.configDirectory, system.paths.stateDirectory]) {
      expect(modeOf(directory)).toBe(0o700);
      expect(system.owners.get(directory)).toEqual([serviceUid, serviceGid]);
    }
    const installed = path.join(system.paths.programDirectory, 'releases', release.version);
    expect(modeOf(installed) & 0o022).toBe(0);
    expect(modeOf(path.join(installed, 'bin', 'stendar')) & 0o022).toBe(0);
    expect(readlinkSync(path.join(system.paths.programDirectory, 'current'))).toBe(
      path.join('releases', release.version),
    );
    expect(readlinkSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(
      path.join(system.paths.programDirectory, 'current', 'bin', 'stendar'),
    );
    const unit = readFileSync(system.paths.unitPath, 'utf8').split('\n');
    expect(unit).toEqual(
      matching.arrayContaining([
        'User=stendar',
        'Group=stendar-clients',
        'UMask=0077',
        'NoNewPrivileges=yes',
        'ProtectSystem=strict',
        `ReadWritePaths=${system.paths.configDirectory} ${system.paths.stateDirectory}`,
        'ProtectHome=yes',
        'PrivateTmp=yes',
        'LimitCORE=0',
        'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
        'Restart=on-failure',
        'LoadCredentialEncrypted=stendar.unlock-key',
        'LoadCredential=stendar.unlock-passphrase',
        'RestartPreventExitStatus=243 78',
        'RuntimeDirectory=stendar',
        'RuntimeDirectoryMode=0750',
        `StandardError=append:${path.join(system.paths.stateDirectory, 'daemon-stderr.log')}`,
      ]),
    );
    expect(unit).toContain(`ExecStart=${path.join(installed, 'bin', 'stendar')} __daemon`);
    expect(unit.some((line) => line.startsWith('MemoryDenyWriteExecute'))).toBe(false);
    expect(modeOf(system.paths.unitPath)).toBe(0o644);
    expect(system.calls).toContain('systemctl daemon-reload');
    expect(system.calls.some((call) => /systemctl (enable|start)/u.test(call))).toBe(false);
  });

  it('writes the unit before it moves current, so a run that cannot write the unit leaves no current link and no command link', async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    mkdirSync(system.paths.unitPath, { recursive: true });

    const outcome = await run(['install', '--system'], { system, release });

    expect(outcome.code).not.toBe(0);
    expect(readdirSync(path.join(system.paths.programDirectory, 'releases'))).toEqual([
      release.version,
    ]);
    expect(readdirSync(system.paths.unitPath)).toEqual([]);
    expect(existsSync(path.join(system.paths.programDirectory, 'current'))).toBe(false);
    expect(existsSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(false);
    expect(system.calls).not.toContain('systemctl daemon-reload');
  });

  it('installs a complete service on a second run after one that placed the release and then failed', async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    mkdirSync(system.paths.unitPath, { recursive: true });
    expect((await run(['install', '--system'], { system, release })).code).not.toBe(0);
    rmSync(system.paths.unitPath, { recursive: true });

    const outcome = await run(['install', '--system'], { system, release });

    expect(outcome.result).toMatchObject({ kind: 'system-installed', version: release.version });
    const installed = path.join(system.paths.programDirectory, 'releases', release.version);
    expect(readdirSync(path.join(system.paths.programDirectory, 'releases'))).toEqual([
      release.version,
    ]);
    expect(readFileSync(system.paths.unitPath, 'utf8')).toContain(
      `ExecStart=${path.join(installed, 'bin', 'stendar')} __daemon`,
    );
    expect(readlinkSync(path.join(system.paths.programDirectory, 'current'))).toBe(
      path.join('releases', release.version),
    );
    expect(readlinkSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(
      path.join(system.paths.programDirectory, 'current', 'bin', 'stendar'),
    );
    expect(system.calls).toContain('systemctl daemon-reload');
  });

  it('does not follow a link planted at the service log in the state directory', async () => {
    const system = fakeSystem();
    const target = path.join(
      path.dirname(path.dirname(system.paths.programDirectory)),
      'elsewhere',
    );
    writeFileSync(target, 'kept\n', { mode: 0o644 });
    mkdirSync(system.paths.stateDirectory, { recursive: true });
    symlinkSync(target, path.join(system.paths.stateDirectory, 'daemon-stderr.log'));

    const outcome = await run(['install', '--system'], {
      system,
      release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
    });

    expect(outcome.code).not.toBe(0);
    expect(readFileSync(target, 'utf8')).toBe('kept\n');
    expect(modeOf(target)).toBe(0o644);
    expect(system.owners.has(target)).toBe(false);
  });

  it('reinstalls the same build, and refuses a newer or an older build over it', async () => {
    const system = fakeSystem();
    const base = path.dirname(system.paths.programDirectory);
    await run(['install', '--system'], { system, release: unpackedRelease(base, 2) });

    expect(
      (await run(['install', '--system'], { system, release: unpackedRelease(base, 2) })).code,
    ).toBe(0);
    expect(readFileSync(system.paths.unitPath, 'utf8')).toContain(
      `ExecStart=${path.join(system.paths.programDirectory, 'releases', '0.1.0-beta.2', 'bin', 'stendar')} __daemon`,
    );
    expect(
      (await run(['install', '--system'], { system, release: unpackedRelease(base, 3) })).result,
    ).toEqual({
      kind: 'system-install-refused',
      reason: 'upgrade-unavailable',
      installed: '0.1.0-beta.2',
      release: '0.1.0-beta.3',
    });
    expect(
      (await run(['install', '--system'], { system, release: unpackedRelease(base, 1) })).result,
    ).toEqual({
      kind: 'system-install-refused',
      reason: 'older-version',
      installed: '0.1.0-beta.2',
      release: '0.1.0-beta.1',
    });
  });
});

const lockFileOf = (system: FakeSystem): string =>
  path.join(system.paths.stateDirectory, 'occupancy.sqlite');

const leftoverHolds = {
  'a daemon that an earlier setup left running still runs': {
    hold: async (system: FakeSystem) => {
      const daemon = await holdDaemonLock(system.paths.stateDirectory);
      return {
        release: daemon.end,
        refusal: {
          reason: 'daemon-lock-held',
          path: lockFileOf(system),
          holders: { kind: 'listed', processes: [daemon.pid] },
        },
        advice: `If no other stendar command runs, end that daemon with \`sudo kill ${String(daemon.pid)}\``,
      };
    },
  },
  'a command that has not exited holds the daemon start lock': {
    hold: async (system: FakeSystem) => {
      const lock = await heldStartLock(system.paths.stateDirectory);
      return {
        release: () => lock.release(),
        refusal: { reason: 'daemon-starting' },
        advice: 'Wait for that command to exit',
      };
    },
  },
} as const;

describe('stendar install --system and uninstall --system while the service or a leftover daemon uses the release', () => {
  it('refuses to install while the service runs, says to stop it first, and changes nothing', async () => {
    const system = fakeSystem();
    const base = path.dirname(system.paths.programDirectory);
    await run(['install', '--system'], { system, release: unpackedRelease(base, 1) });
    rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
    system.service = 'active';
    const before = treeSnapshot(base);

    const refused = await run(['install', '--system'], {
      system,
      release: unpackedRelease(base, 1),
    });

    expect(refused.result).toEqual({ kind: 'system-install-refused', reason: 'service-running' });
    expect(refused.stderr).toContain('sudo stendar daemon stop');
    expect(treeSnapshot(base)).toEqual(before);
  });

  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      Object.entries(leftoverHolds).map(([holds, held]) => [command, holds, held] as const),
    ),
  )(
    'refuses %s --system while %s, says how to clear it, and changes nothing',
    async (command, _holds, held) => {
      const system = fakeSystem();
      const base = path.dirname(system.paths.programDirectory);
      await run(['install', '--system'], { system, release: unpackedRelease(base, 1) });
      system.installed = true;
      rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
      const { release, refusal, advice } = await held.hold(system);
      try {
        const before = treeSnapshot(base);

        const refused = await run([command, '--system'], {
          system,
          release: unpackedRelease(base, 1),
        });

        expect(refused.result).toEqual({
          kind: `system-${command}-refused`,
          ...refusal,
        });
        expect(refused.stderr).toContain(
          `${advice}, then run sudo stendar ${command} --system again`,
        );
        expect(treeSnapshot(base)).toEqual(before);
      } finally {
        await release();
      }
    },
  );

  it.each(
    (['install', 'uninstall'] as const).flatMap((command) =>
      damagedLockRows.map(([description, lock]) => [command, description, lock] as const),
    ),
  )(
    'refuses %s --system, names the daemon start lock and changes nothing, when that lock %s',
    async (command, _description, lock) => {
      const system = fakeSystem();
      const base = path.dirname(system.paths.programDirectory);
      await run(['install', '--system'], { system, release: unpackedRelease(base, 1) });
      system.installed = true;
      rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
      const lockPath = composedDaemonStartLockPath(system.paths.stateDirectory);
      lock.place(lockPath);
      const before = treeSnapshot(base);

      const refused = await run([command, '--system'], {
        system,
        release: unpackedRelease(base, 1),
      });

      expect(refused.result).toEqual({
        kind: `system-${command}-refused`,
        reason: 'start-lock-unavailable',
        path: lockPath,
        detail: matching.stringContaining(lock.detail),
      });
      expect(refused.stderr).toContain(`could not take the daemon start lock ${lockPath}`);
      expect(refused.stderr).toContain(
        `remove that path, and ${lockPath}.reclaim if it is there, once no daemon start runs, then run sudo stendar ${command} --system again`,
      );
      expect(treeSnapshot(base)).toEqual(before);
    },
  );

  it('installs, and warns that the daemon start lock stayed, when that lock cannot be released after the program files changed', async () => {
    const system = fakeSystem();
    const base = path.dirname(system.paths.programDirectory);
    await run(['install', '--system'], { system, release: unpackedRelease(base, 1) });
    rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
    const lock = composedDaemonStartLockPath(system.paths.stateDirectory);
    const reloading: FakeSystem = {
      ...system,
      host: {
        ...system.host,
        run: async (command, args, input) => {
          if ([command, ...args].join(' ') === 'systemctl daemon-reload' && existsSync(lock)) {
            rmSync(lock);
            mkdirSync(lock);
          }
          return system.host.run(command, args, input);
        },
      },
    };

    const installed = await run(['install', '--system'], {
      system: reloading,
      release: unpackedRelease(base, 1),
    });

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({ kind: 'system-installed' });
    expect(readlinkSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(
      path.join(system.paths.programDirectory, 'current', 'bin', 'stendar'),
    );
    expect(installed.stderr).toContain(
      `could not release the daemon start lock ${lock} (is a directory, not a regular file)`,
    );
    expect(installed.stderr).toContain(
      `sudo stendar setup --system, sudo stendar install --system and sudo stendar uninstall --system refuse while that path is there. Remove it once no stendar command on the state in ${system.paths.stateDirectory} runs.`,
    );
  });

  it('installs, and warns that the system service lock stayed, when that lock cannot be released after the program files changed', async () => {
    const system = fakeSystem();
    const base = path.dirname(system.paths.programDirectory);
    const lock = path.join(system.paths.programDirectory, '.install.lock');
    const replacing: FakeSystem = {
      ...system,
      host: {
        ...system.host,
        run: async (command, args, input) => {
          if ([command, ...args].join(' ') === 'systemctl daemon-reload' && existsSync(lock)) {
            rmSync(lock);
            mkdirSync(lock);
          }
          return system.host.run(command, args, input);
        },
      },
    };

    const installed = await run(['install', '--system'], {
      system: replacing,
      release: unpackedRelease(base, 1),
    });

    expect(installed.code).toBe(0);
    expect(installed.result).toMatchObject({ kind: 'system-installed' });
    expect(readlinkSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(
      path.join(system.paths.programDirectory, 'current', 'bin', 'stendar'),
    );
    expect(installed.stderr).toContain(
      `Stendar could not release the system service lock ${lock} (is a directory, not a regular file). ${systemLockCommandsRefuse} while that path is there. Remove it once no sudo stendar command runs.`,
    );
  });
});

const setUpByBuild = async (system: FakeSystem, beta: number) => {
  const base = path.dirname(system.paths.programDirectory);
  const release = unpackedRelease(base, beta);
  expect((await run(['install', '--system'], { system, release })).code).toBe(0);
  writeFileSync(path.join(system.paths.stateDirectory, 'product.sqlite'), 'state\n');
  writeFileSync(
    setupReleaseRecordPath(system.paths.configDirectory),
    setupReleaseRecordText({
      release: release.version,
      stateDirectory: system.paths.stateDirectory,
    }),
  );
  return { base, release, record: setupReleaseRecordPath(system.paths.configDirectory) };
};

describe('stendar install --system over kept system state', () => {
  it.each([
    ['is missing', (record: string) => rmSync(record), 'kept-data-unknown', 'record'],
    [
      'cannot be read',
      (record: string) => writeFileSync(record, '{"release":3}\n'),
      'kept-data-unknown',
      'record',
    ],
    [
      'names an older build',
      (record: string, state: string) =>
        writeFileSync(
          record,
          setupReleaseRecordText({ release: '0.1.0-beta.2', stateDirectory: state }),
        ),
      'upgrade-unavailable',
      { installed: '0.1.0-beta.2', release: '0.1.0-beta.3' },
    ],
    [
      'names a newer build',
      (record: string, state: string) =>
        writeFileSync(
          record,
          setupReleaseRecordText({ release: '0.1.0-beta.4', stateDirectory: state }),
        ),
      'older-version',
      { installed: '0.1.0-beta.4', release: '0.1.0-beta.3' },
    ],
    [
      'describes another state directory',
      (record: string) =>
        writeFileSync(
          record,
          setupReleaseRecordText({ release: '0.1.0-beta.3', stateDirectory: '/elsewhere/state' }),
        ),
      'kept-data-unknown',
      'record',
    ],
  ] as const)(
    'refuses when the setup release record %s, names the headless server guide, and changes nothing',
    async (_problem, damage, reason, fields) => {
      const system = fakeSystem();
      const { base, release, record } = await setUpByBuild(system, 3);
      damage(record, system.paths.stateDirectory);
      rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
      const before = treeSnapshot(base);

      const refused = await run(['install', '--system'], { system, release });

      expect(refused.result).toEqual({
        kind: 'system-install-refused',
        reason,
        ...(fields === 'record' ? { path: record } : fields),
      });
      expect(refused.stderr).toContain(system.paths.stateDirectory);
      expect(refused.stderr).toContain('Move to a new build in the headless server guide');
      expect(treeSnapshot(base)).toEqual(before);
    },
  );

  it('refuses config that another build set up when the state holds no database, and changes nothing', async () => {
    const system = fakeSystem();
    const { base, release, record } = await setUpByBuild(system, 3);
    rmSync(path.join(system.paths.stateDirectory, 'product.sqlite'));
    writeFileSync(
      record,
      setupReleaseRecordText({
        release: '0.1.0-beta.2',
        stateDirectory: system.paths.stateDirectory,
      }),
    );
    const before = treeSnapshot(base);

    const refused = await run(['install', '--system'], { system, release });

    expect(refused.result).toEqual({
      kind: 'system-install-refused',
      reason: 'upgrade-unavailable',
      installed: '0.1.0-beta.2',
      release: release.version,
    });
    expect(treeSnapshot(base)).toEqual(before);
  });

  it('repairs the program files over state and config that this build set up, and keeps every kept file', async () => {
    const system = fakeSystem();
    const { release } = await setUpByBuild(system, 3);
    rmSync(path.join(system.paths.programDirectory, 'releases'), { recursive: true });
    rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
    const stateBefore = treeSnapshot(system.paths.stateDirectory);
    const configBefore = treeSnapshot(system.paths.configDirectory);

    const repaired = await run(['install', '--system'], { system, release });

    expect(repaired.result).toMatchObject({ kind: 'system-installed', version: release.version });
    expect(readlinkSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(
      path.join(system.paths.programDirectory, 'current', 'bin', 'stendar'),
    );
    expect(
      existsSync(path.join(system.paths.programDirectory, 'releases', release.version, 'bin')),
    ).toBe(true);
    expect(treeSnapshot(system.paths.stateDirectory)).toEqual(stateBefore);
    expect(treeSnapshot(system.paths.configDirectory)).toEqual(configBefore);
  });
});

describe('stendar uninstall --system', () => {
  it('stops the running service before it disables and removes the unit', async () => {
    const system = fakeSystem();
    await run(['install', '--system'], {
      system,
      release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
    });
    system.service = 'active';

    const outcome = await run(['uninstall', '--system'], { system });
    expect(outcome.result).toMatchObject({ kind: 'system-uninstalled' });
    const stopped = system.calls.indexOf('systemctl stop stendar.service');
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(stopped).toBeLessThan(system.calls.indexOf('systemctl disable stendar.service'));
    expect(existsSync(system.paths.unitPath)).toBe(false);
  });

  it('refuses and keeps the unit when the service does not reach a stopped state', async () => {
    const system = fakeSystem();
    await run(['install', '--system'], {
      system,
      release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
    });
    system.service = 'active';
    system.stopsTo = 'reloading';

    const outcome = await run(['uninstall', '--system'], { system });
    expect(outcome.result).toEqual({
      kind: 'system-uninstall-refused',
      reason: 'service-unsettled',
      state: 'unknown',
    });
    expect(existsSync(system.paths.unitPath)).toBe(true);
    expect(existsSync(path.join(system.paths.programDirectory, 'current'))).toBe(true);
  });

  it('disables and removes the unit, the release and the links, and keeps state, config and the account', async () => {
    const system = fakeSystem();
    await run(['install', '--system'], {
      system,
      release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
    });

    const outcome = await run(['uninstall', '--system'], { system });
    expect(outcome.code).toBe(0);
    expect(outcome.result).toMatchObject({
      kind: 'system-uninstalled',
      retained: { state: system.paths.stateDirectory, config: system.paths.configDirectory },
    });
    expect(system.calls).toContain('systemctl disable stendar.service');
    expect(existsSync(system.paths.unitPath)).toBe(false);
    expect(existsSync(path.join(system.paths.programDirectory, 'current'))).toBe(false);
    expect(existsSync(path.join(system.paths.launcherDirectory, 'stendar'))).toBe(false);
    expect(existsSync(system.paths.stateDirectory)).toBe(true);
    expect(existsSync(system.paths.configDirectory)).toBe(true);
    expect(
      system.calls.some((call) => call.startsWith('userdel') || call.startsWith('groupdel')),
    ).toBe(false);
  });
});

const installedSystem = (): FakeSystem => {
  const system = fakeSystem({ accounts: true });
  system.installed = true;
  for (const directory of [
    system.paths.programDirectory,
    system.paths.stateDirectory,
    system.paths.configDirectory,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
  return system;
};

describe('a system service command while another one runs', () => {
  it.each([
    [['install', '--system'], fakeSystem],
    [['uninstall', '--system'], installedSystem],
    [['daemon', 'start'], installedSystem],
  ] as const)('refuses %j and advises the same command again', async (argv, prepared) => {
    const system = prepared();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    mkdirSync(system.paths.programDirectory, { recursive: true });
    const systemLock = path.join(system.paths.programDirectory, '.install.lock');
    const lock = await heldLock(systemLock);
    try {
      const refused = await run(argv, { system, release });
      const advised = /Run sudo stendar (.+) again when it finishes\./u.exec(refused.stderr);

      expect(refused.result).toMatchObject({ reason: 'in-progress', path: systemLock });
      expect(adviceWords(advised?.[1])).toEqual(argv);
    } finally {
      await lock.release();
    }
  });
});

const lockedSystem = (): FakeSystem => {
  const system = installedSystem();
  system.service = 'active';
  mkdirSync(system.paths.runtimeDirectory, { recursive: true });
  writeFileSync(system.paths.lockMarkerPath, '{"version":"runtime-lock.v1"}\n');
  return system;
};

const sealUnlockKey = (system: FakeSystem): void => {
  mkdirSync(system.paths.encryptedCredentialDirectory, { recursive: true });
  writeFileSync(
    path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key'),
    'sealed',
  );
};

const credentialPath = (system: FakeSystem): string =>
  path.join(system.paths.credentialDirectory, 'stendar.unlock-passphrase');

const fixturePassphrase = 'fixture-unlock-passphrase-correct';

it('keeps the sealed unlock key with the kept custody on uninstall, and says so', async () => {
  const system = fakeSystem();
  await run(['install', '--system'], {
    system,
    release: unpackedRelease(path.dirname(system.paths.programDirectory), 1),
  });
  sealUnlockKey(system);
  const sealed = path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key');

  const outcome = await run(['uninstall', '--system'], { system });

  expect(outcome.result).toMatchObject({ retained: { unlockKey: sealed } });
  expect(existsSync(sealed)).toBe(true);
  expect(outcome.stderr).toContain(`Kept the sealed unlock key in ${sealed}`);
});

describe('sudo stendar daemon start on the system service', () => {
  it('starts the unit without reading or writing any unlock secret, and says when it waits locked', async () => {
    const system = installedSystem();
    system.starts = () => 'locked';

    const outcome = await run(['daemon', 'start'], { system });

    expect(outcome.result).toEqual({ kind: 'system-locked' });
    expect(outcome.stderr).toContain('sudo stendar daemon unlock');
    expect(system.credentialsAtStart).toEqual([undefined]);
    expect(system.inputs).toEqual([]);
  });

  it('names the process that holds the lock when the service cannot start beside it', async () => {
    const system = installedSystem();
    system.service = 'activating';
    system.starts = () => 'failed';
    const outside = await holdDaemonLock(system.paths.stateDirectory);

    const outcome = await run(['daemon', 'start'], { system });

    expect(outcome.result).toMatchObject({ kind: 'system-start-failed' });
    expect(outcome.stderr).toContain(
      `Process ${String(outside.pid)} holds the daemon lock ${lockFileOf(system)}. If that is a daemon outside the service, end it with \`sudo kill ${String(outside.pid)}\`.`,
    );
  });

  it('reports a ready unattended start', async () => {
    const system = installedSystem();
    sealUnlockKey(system);

    const outcome = await run(['daemon', 'start'], { system });

    expect(outcome.result).toEqual({ kind: 'system-started' });
  });

  it('reports a service state that cannot be read while it waits, with no stack', async () => {
    const system = installedSystem();
    system.starts = () => 'failed';
    let started = false;
    const host: SystemHost = {
      ...system.host,
      run: async (command, args, input) => {
        const line = [command, ...args].join(' ');
        if (line === 'systemctl start stendar.service') started = true;
        if (started && line === 'systemctl is-active stendar.service') {
          throw new Error('spawn systemctl EAGAIN');
        }
        return system.host.run(command, args, input);
      },
    };

    const outcome = await run(['daemon', 'start'], { system: { ...system, host } });

    expect(outcome.code).toBe(3);
    expect(outcome.stderr).toContain(
      'Reading the Stendar service state failed: spawn systemctl EAGAIN',
    );
    expect(outcome.stderr).not.toMatch(/^\s+at /mu);
  });

  it('starts the service, and warns that the system service lock stayed, when that lock cannot be released after the start', async () => {
    const system = installedSystem();
    sealUnlockKey(system);
    const lock = path.join(system.paths.programDirectory, '.install.lock');
    const host: SystemHost = {
      ...system.host,
      run: async (command, args, input) => {
        if ([command, ...args].join(' ') === 'systemctl reset-failed stendar.service') {
          rmSync(lock);
          mkdirSync(lock);
        }
        return system.host.run(command, args, input);
      },
    };

    const outcome = await run(['daemon', 'start'], { system: { ...system, host } });

    expect(outcome.code).toBe(0);
    expect(outcome.result).toEqual({ kind: 'system-started' });
    expect(outcome.stderr).toContain(
      `Stendar could not release the system service lock ${lock} (is a directory, not a regular file). ${systemLockCommandsRefuse} while that path is there. Remove it once no sudo stendar command runs.`,
    );
  });

  it('refuses an unlock passphrase descriptor and starts nothing', async () => {
    const system = installedSystem();

    const outcome = await run(['daemon', 'start', '--unlock-secret-fd', '3'], { system });

    expect(outcome.result).toEqual({
      kind: 'system-daemon-start-refused',
      reason: 'unlock-descriptor',
    });
    expect(system.calls.some((call) => call.startsWith('systemctl start'))).toBe(false);
  });
});

describe('stendar daemon status on the system service', () => {
  it.each([
    { state: 'active', result: { service: 'active', locked: false }, code: 0 },
    { state: 'inactive', result: { service: 'inactive', locked: false }, code: 0 },
    { state: 'failed', result: { service: 'failed', locked: false }, code: 0 },
    { state: 'activating', result: { service: 'activating' }, code: 0 },
    { state: 'deactivating', result: { service: 'deactivating' }, code: 0 },
    { state: 'reloading', result: { service: 'unknown' }, code: 3 },
  ])(
    'says whether the daemon is locked only when it can tell, while systemd reports $state',
    async ({ state, result, code }) => {
      const system = installedSystem();
      system.service = state;

      const outcome = await run(['daemon', 'status'], { system });

      expect(outcome.result).toEqual({ kind: 'daemon-status', profile: 'system', ...result });
      expect(outcome.code).toBe(code);
    },
  );
});

describe('system commands when systemd does not settle whether the service runs', () => {
  it.each([
    { state: 'activating', reported: 'activating' },
    { state: 'deactivating', reported: 'deactivating' },
    { state: 'reloading', reported: 'unknown' },
  ])(
    'install says so while systemd reports $state, changes nothing, and goes on once the service has stopped',
    async ({ state, reported }) => {
      const system = fakeSystem();
      const base = path.dirname(system.paths.programDirectory);
      const release = unpackedRelease(base, 1);
      await run(['install', '--system'], { system, release });
      rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
      system.installed = true;
      system.service = state;
      const before = treeSnapshot(base);

      const refused = await run(['install', '--system'], { system, release });
      const unchanged = treeSnapshot(base);
      await run(['daemon', 'stop'], { system });

      expect(refused.result).toEqual({
        kind: 'system-install-refused',
        reason: 'service-unsettled',
        state: reported,
      });
      expect(refused.stderr).toContain('Run `sudo stendar daemon stop`');
      expect(unchanged).toEqual(before);
      expect((await run(['install', '--system'], { system, release })).result).toMatchObject({
        kind: 'system-installed',
      });
    },
  );

  it.each(['deactivating', 'reloading'])(
    'daemon start leaves it to systemd to run one service while systemd reports %s',
    async (state) => {
      const system = installedSystem();
      system.service = state;

      const outcome = await run(['daemon', 'start'], { system });

      expect(system.calls).toContain('systemctl start stendar.service');
      expect(outcome).toMatchObject({ code: 0, result: { kind: 'system-started' }, stderr: '' });
    },
  );

  it.each([
    { stopsTo: 'inactive', code: 0, result: { kind: 'system-stopped', state: 'inactive' } },
    { stopsTo: 'failed', code: 0, result: { kind: 'system-stopped', state: 'failed' } },
    { stopsTo: 'deactivating', code: 3, result: { code: 'run_state_unknown' } },
    { stopsTo: 'reloading', code: 3, result: { code: 'run_state_unknown' } },
    { stopsTo: 'active', code: 3, result: { code: 'service_running' } },
  ])(
    'daemon stop always sends the stop and reports what it can prove when the service becomes $stopsTo',
    async ({ stopsTo, code, result }) => {
      const system = installedSystem();
      system.service = 'active';
      system.stopsTo = stopsTo;

      const outcome = await run(['daemon', 'stop'], { system });

      expect(system.calls).toContain('systemctl stop stendar.service');
      expect(outcome).toMatchObject({ code, result });
      expect(outcome.result?.kind === 'system-stopped').toBe(code === 0);
    },
  );
});

const holdOutsideService = async (system: FakeSystem) => {
  const daemon = await holdDaemonLock(system.paths.stateDirectory);
  const found = `process ${String(daemon.pid)} holds the daemon lock ${lockFileOf(system)} outside the service`;
  return { ...daemon, found };
};

describe('system commands while a daemon runs outside the service', () => {
  it.each([
    { command: ['install', '--system'], kind: 'system-install-refused', code: 2 },
    { command: ['uninstall', '--system'], kind: 'system-uninstall-refused', code: 2 },
    { command: ['daemon', 'start'], kind: 'system-daemon-start-refused', code: 2 },
    { command: ['daemon', 'unlock'], kind: 'system-daemon-unlock-refused', code: 2 },
    { command: ['daemon', 'stop'], kind: 'command-failed', code: 3 },
  ])(
    'names it, signals nothing and starts nothing for $command, and goes on once it has ended',
    async ({ command, kind, code }) => {
      const system = fakeSystem();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      await run(['install', '--system'], { system, release });
      system.installed = true;
      const outside = await holdOutsideService(system);
      writeFileSync(
        path.join(system.paths.stateDirectory, 'daemon-process.json'),
        `${JSON.stringify({
          version: 'daemon-process.v1',
          boot: { kind: 'unknown' },
          pid: outside.pid,
          startTimeTicks: readProcessStartTime(outside.pid),
          startedAt: '2026-11-15T06:00:00.000Z',
          end: { kind: 'started' },
        })}\n`,
      );
      const typed = command.includes('unlock') ? { typed: [fixturePassphrase] } : {};

      const refused = await run(command, { system, release, ...typed });

      expect(refused).toMatchObject({ code, result: { kind } });
      expect(refused.stderr).toContain(outside.found);
      expect(refused.stderr).toContain(`sudo kill ${String(outside.pid)}`);
      expect(system.calls.filter((call) => /systemctl (?:re)?start/u.test(call))).toEqual([]);
      expect(outside.runs()).toBe(true);

      await outside.end();
      expect((await run(command, { system, release, ...typed })).code).toBe(0);
    },
  );

  it('takes no process for the daemon because it runs as the same user', async () => {
    const system = installedSystem();
    const elsewhere = await holdDaemonLock(path.dirname(system.paths.stateDirectory));

    const outcomes = [
      await run(['daemon', 'status'], { system }),
      await run(['daemon', 'start'], { system }),
      await run(['daemon', 'stop'], { system }),
      await run(['uninstall', '--system'], { system }),
    ];

    expect(outcomes.map(({ code }) => code)).toEqual([0, 0, 0, 0]);
    expect(outcomes.map(({ stderr }) => stderr).join('')).not.toContain('kill');
    expect(elsewhere.runs()).toBe(true);
  });

  it('daemon status and doctor do not call the service stopped', async () => {
    const system = installedSystem();
    const outside = await holdOutsideService(system);

    const status = await run(['daemon', 'status'], { system });
    const doctor = await run(['doctor'], { system });

    expect(status).toMatchObject({ code: 3, result: { service: 'inactive' } });
    expect(status.stderr).toContain(outside.found);
    expect(doctor.result?.parts).toContainEqual(
      matching.objectContaining({ kind: 'service', cause: 'service_unknown' }),
    );
  });

  it('daemon status without root reports the unit alone and names the command that sees more', async () => {
    const system = fakeSystem({ uid: testRunner + 1 });
    system.installed = true;
    mkdirSync(system.paths.stateDirectory, { recursive: true });
    await holdOutsideService(system);

    const status = await run(['daemon', 'status'], { system });

    expect(status).toMatchObject({ code: 0, result: { service: 'inactive' } });
    expect(status.stderr).toContain('Run sudo stendar daemon status to check.');
  });

  it('goes on after the step it names when a link is at the path of the lock', async () => {
    const system = installedSystem();
    const target = path.join(path.dirname(system.paths.stateDirectory), 'elsewhere');
    writeFileSync(target, 'kept');
    symlinkSync(target, lockFileOf(system));

    const refused = await run(['uninstall', '--system'], { system });
    expect(refused.stderr).toContain(
      `Check with \`sudo fuser ${lockFileOf(system)}\`. If it shows a stendar daemon, end it. If it shows no process, remove that file, then run sudo stendar uninstall --system again`,
    );
    expect(readFileSync(target, 'utf8')).toBe('kept');
    rmSync(lockFileOf(system));

    expect((await run(['uninstall', '--system'], { system })).code).toBe(0);
  });
});

describe('sudo stendar daemon unlock', () => {
  it('names no process to end while another system command runs, because that command may hold the lock', async () => {
    const system = lockedSystem();
    system.service = 'inactive';
    await holdDaemonLock(system.paths.stateDirectory);
    const lock = await heldLock(path.join(system.paths.programDirectory, '.install.lock'));

    try {
      const refused = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(refused.result).toMatchObject({ reason: 'in-progress' });
      expect(refused.stderr).not.toContain('kill');
    } finally {
      await lock.release();
    }
  });

  it('looks again after the passphrase, and restarts nothing when a daemon took the lock meanwhile', async () => {
    const system = lockedSystem();
    system.service = 'inactive';
    let looks = 0;
    const holders: { readonly pid: number }[] = [];
    const host: SystemHost = {
      ...system.host,
      run: async (command, args, input) => {
        if (args[0] === 'is-active') {
          looks += 1;
          if (looks === 2) holders.push(await holdDaemonLock(system.paths.stateDirectory));
        }
        return system.host.run(command, args, input);
      },
    };

    const refused = await run(['daemon', 'unlock'], {
      system: { ...system, host },
      typed: [fixturePassphrase],
    });

    expect(refused.result).toMatchObject({
      kind: 'system-daemon-unlock-refused',
      reason: 'daemon-lock-held',
      holders: { processes: holders.map(({ pid }) => pid) },
    });
    expect(system.calls.some((call) => call.startsWith('systemctl restart'))).toBe(false);
  });

  it('refuses a piped passphrase and leaves the service locked', async () => {
    const system = lockedSystem();

    const outcome = await run(['daemon', 'unlock'], { system });

    expect(outcome.result).toMatchObject({ code: 'UNLOCK_PASSPHRASE_REFUSED' });
    expect(system.calls.some((call) => call.startsWith('systemctl restart'))).toBe(false);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(existsSync(system.paths.lockMarkerPath)).toBe(true);
  });

  it.each(['activating', 'deactivating', 'reloading'])(
    'restarts the unit unlocked while systemd reports %s, because systemd runs one service at most',
    async (state) => {
      const system = installedSystem();
      system.service = state;

      const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(outcome.result).toEqual({ kind: 'system-unlocked' });
      expect(system.calls).toContain('systemctl restart stendar.service');
    },
  );

  it.each(['active', 'activating'])(
    'still unlocks a service that holds the lock marker while systemd reports %s',
    async (state) => {
      const system = lockedSystem();
      system.service = state;
      system.starts = () => 'ready';

      const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(outcome.result).toEqual({ kind: 'system-unlocked' });
    },
  );

  it('refuses on an install that starts unattended', async () => {
    const system = lockedSystem();
    sealUnlockKey(system);

    const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    expect(outcome.result).toEqual({ kind: 'system-daemon-unlock-refused', reason: 'unattended' });
    expect(system.calls.some((call) => call.startsWith('systemctl restart'))).toBe(false);
  });

  it('hands the typed passphrase to the restarted unit through the root-only credential, then removes it', async () => {
    const system = lockedSystem();
    system.starts = (credential) => (credential === fixturePassphrase ? 'ready' : 'locked');

    const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    expect(outcome.result).toEqual({ kind: 'system-unlocked' });
    expect(JSON.stringify(outcome.result)).not.toContain(fixturePassphrase);
    expect(system.credentialsAtStart).toEqual([fixturePassphrase]);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(modeOf(system.paths.credentialDirectory)).toBe(0o700);
    expect(system.calls.filter((call) => call.includes(fixturePassphrase))).toEqual([]);
    expect(outcome.stderr).not.toContain(fixturePassphrase);
  });

  it('locks the unit again without the credential when the passphrase does not open custody', async () => {
    const system = lockedSystem();
    system.starts = (credential) => (credential === undefined ? 'locked' : 'failed');

    const outcome = await run(['daemon', 'unlock'], {
      system,
      typed: ['fixture-unlock-passphrase-wrong'],
    });

    expect(outcome.code).not.toBe(0);
    expect(outcome.result).toEqual({
      kind: 'system-unlock-failed',
      state: 'failed',
      relocked: true,
    });
    expect(JSON.stringify(outcome.result)).not.toContain('fixture-unlock-passphrase-wrong');
    expect(system.credentialsAtStart).toEqual(['fixture-unlock-passphrase-wrong', undefined]);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(existsSync(system.paths.lockMarkerPath)).toBe(true);
    expect(outcome.stderr).toContain('locked again');
  });
});

describe('a system service command while the system service lock cannot be read', () => {
  it.each(
    (
      [
        [['install', '--system'], 'system-install-refused', fakeSystem, undefined],
        [['uninstall', '--system'], 'system-uninstall-refused', installedSystem, undefined],
        [['daemon', 'start'], 'system-daemon-start-refused', installedSystem, undefined],
        [['daemon', 'unlock'], 'system-daemon-unlock-refused', lockedSystem, [fixturePassphrase]],
      ] as const
    ).flatMap(([argv, kind, prepared, typed]) =>
      damagedLockRows.map(
        ([description, lock]) => [argv, kind, prepared, typed, description, lock] as const,
      ),
    ),
  )(
    'refuses %j, names the lock file and changes nothing, when that lock %s',
    async (argv, kind, prepared, typed, _description, lock) => {
      const system = prepared();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      mkdirSync(system.paths.programDirectory, { recursive: true });
      const lockPath = path.join(system.paths.programDirectory, '.install.lock');
      lock.place(lockPath);
      const before = treeSnapshot(system.paths.programDirectory);

      const refused = await run(argv, {
        system,
        release,
        ...(typed === undefined ? {} : { typed }),
      });

      expect(refused.code).toBe(integrationExitCodes.rejection);
      expect(refused.result).toEqual({
        kind,
        reason: 'lock-unavailable',
        path: lockPath,
        detail: matching.stringContaining(lock.detail),
      });
      expect(refused.stderr).toContain(`could not take the system service lock ${lockPath}`);
      const advised = /then run sudo stendar (.+) again\./u.exec(refused.stderr);
      expect(adviceWords(advised?.[1])).toEqual(argv);
      expect(treeSnapshot(system.paths.programDirectory)).toEqual(before);
    },
  );
});

describe('the unlock source that setup prepares', () => {
  const chosen = (source: 'unattended' | 'passphrase') => {
    let asked = 0;
    return {
      asked: () => asked,
      choose: Effect.sync(() => {
        asked += 1;
        return source;
      }),
    };
  };

  it('seals a new random unlock key with systemd-creds from stdin, never from an argument', async () => {
    const system = installedSystem();
    const choice = chosen('unattended');

    const plan = await Effect.runPromise(
      prepareSetupUnlock(system.host, { requested: undefined, choose: choice.choose }),
    );

    if (!('source' in plan) || plan.source !== 'unattended') throw new Error('expected a key');
    const key = plan.key.toString('utf8');
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(system.inputs).toEqual([
      {
        line: `systemd-creds encrypt --name=stendar.unlock-key --with-key=auto - ${path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key.staged')}`,
        input: key,
      },
    ]);
    const sealed = path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key');
    expect(modeOf(sealed)).toBe(0o600);
    expect(modeOf(system.paths.encryptedCredentialDirectory)).toBe(0o700);
    expect(system.calls.some((call) => call.includes(key))).toBe(false);
  });

  it('fails with a typed error naming the step, not a crash, and wipes the new key when the sealing command cannot start', async () => {
    const system = installedSystem();
    const handed: Buffer[] = [];
    const host: SystemHost = {
      ...system.host,
      run: async (_command, _args, input) => {
        if (Buffer.isBuffer(input)) handed.push(input);
        throw new Error('spawn systemd-creds ENOENT');
      },
    };

    const failure = await Effect.runPromise(
      Effect.flip(
        prepareSetupUnlock(host, { requested: undefined, choose: chosen('unattended').choose }),
      ),
    );

    expect(failure).toBeInstanceOf(LocalWorkFailed);
    expect(failure.message).toBe('Sealing the unlock key failed: spawn systemd-creds ENOENT');
    expect(handed).toHaveLength(1);
    expect(handed[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it('reuses the key sealed for existing custody without asking again', async () => {
    const system = installedSystem();
    sealUnlockKey(system);
    writeFileSync(path.join(system.paths.configDirectory, 'custody.json'), '{}\n');
    const reused = chosen('passphrase');
    const host: SystemHost = {
      ...system.host,
      run: async (_command, args) =>
        args[0] === 'decrypt' ? { code: 0, stdout: 'a'.repeat(64) } : { code: 0, stdout: '' },
    };

    const plan = await Effect.runPromise(
      prepareSetupUnlock(host, { requested: undefined, choose: reused.choose }),
    );

    expect(plan).toMatchObject({ source: 'unattended' });
    expect(reused.asked()).toBe(0);
  });

  it('refuses and keeps the sealed key and the custody record when systemd-creds cannot open the key', async () => {
    const system = installedSystem();
    sealUnlockKey(system);
    writeFileSync(path.join(system.paths.configDirectory, 'custody.json'), '{}\n');
    const sealed = path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key');
    const before = readFileSync(sealed);
    const custody = path.join(system.paths.configDirectory, 'custody.json');
    const custodyBefore = readFileSync(custody);
    const calls: string[] = [];
    const host: SystemHost = {
      ...system.host,
      run: async (command, args) => {
        calls.push([command, ...args].join(' '));
        return args[0] === 'decrypt' ? { code: 1, stdout: '' } : { code: 0, stdout: '' };
      },
    };

    const plan = await Effect.runPromise(
      prepareSetupUnlock(host, { requested: undefined, choose: chosen('unattended').choose }),
    );

    expect(plan).toMatchObject({
      reason: 'unlock-key-unavailable',
      message: matching.stringMatching(
        /Setup keeps that key, because custody opens with no other\./u,
      ),
    });
    expect(calls.some((call) => call.startsWith('systemd-creds encrypt'))).toBe(false);
    expect(readFileSync(sealed)).toEqual(before);
    expect(readFileSync(custody)).toEqual(custodyBefore);
  });

  it('names no state or config path and no deletion verb outside the clause that keeps the custody, when the sealed key of existing custody cannot be opened', async () => {
    const system = installedSystem();
    sealUnlockKey(system);
    writeFileSync(path.join(system.paths.configDirectory, 'custody.json'), '{}\n');
    const host: SystemHost = {
      ...system.host,
      run: async (_command, args) =>
        args[0] === 'decrypt' ? { code: 1, stdout: '' } : { code: 0, stdout: '' },
    };

    const plan = await Effect.runPromise(
      prepareSetupUnlock(host, { requested: undefined, choose: chosen('unattended').choose }),
    );

    if (!('message' in plan)) throw new Error('expected a refusal');
    const kept = 'setup still does not replace the key or delete the custody';
    expect(plan.message).toContain(kept);
    expect(plan.message).toContain('follow Move to a new build in the headless server guide');
    expect(plan.message.replace(kept, '')).not.toMatch(
      /\b(?:delet|remov|rm\b|wip|eras|purg|destr|unlink)\w*/iu,
    );
    expect(plan.message).not.toContain(SYSTEM_INSTALLATION.stateDirectory);
    expect(plan.message).not.toContain(SYSTEM_INSTALLATION.configDirectory);
  });

  it('keeps the passphrase source of existing custody without asking again', async () => {
    const earlier = installedSystem();
    writeFileSync(path.join(earlier.paths.configDirectory, 'custody.json'), '{}\n');
    const kept = chosen('unattended');
    expect(
      await Effect.runPromise(
        prepareSetupUnlock(earlier.host, { requested: undefined, choose: kept.choose }),
      ),
    ).toEqual({
      source: 'passphrase',
    });
    expect(kept.asked()).toBe(0);
  });

  it('refuses an unlock source that contradicts existing custody', async () => {
    const system = installedSystem();
    writeFileSync(path.join(system.paths.configDirectory, 'custody.json'), '{}\n');

    const plan = await Effect.runPromise(
      prepareSetupUnlock(system.host, {
        requested: 'unattended',
        choose: chosen('unattended').choose,
      }),
    );

    expect(plan).toMatchObject({ reason: 'unlock-source-fixed' });
    expect(existsSync(system.paths.encryptedCredentialDirectory)).toBe(false);
  });

  it.each([
    ['a passphrase at each start', 'passphrase'],
    ['unattended start', 'unattended'],
  ] as const)(
    'refuses before it asks, names the sealed unlock key and keeps it unchanged, when setup would choose %s and no custody record claims that key',
    async (_choice, source) => {
      const system = installedSystem();
      sealUnlockKey(system);
      const sealed = path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key');
      writeFileSync(sealed, 'sealed by an earlier setup');
      const choice = chosen(source);

      const plan = await Effect.runPromise(
        prepareSetupUnlock(system.host, { requested: undefined, choose: choice.choose }),
      );

      expect(plan).toMatchObject({
        reason: 'unlock-key-unclaimed',
        message: matching.stringContaining(
          `Setup found the sealed unlock key ${sealed}, and no custody record ${path.join(system.paths.configDirectory, 'custody.json')} claims it.`,
        ),
      });
      expect(choice.asked()).toBe(0);
      expect(readFileSync(sealed, 'utf8')).toBe('sealed by an earlier setup');
      expect(system.calls.some((call) => call.startsWith('systemd-creds encrypt'))).toBe(false);
    },
  );

  it('seals nothing when the person chooses the passphrase at each start', async () => {
    const system = installedSystem();

    const plan = await Effect.runPromise(
      prepareSetupUnlock(system.host, {
        requested: undefined,
        choose: chosen('passphrase').choose,
      }),
    );

    expect(plan).toEqual({ source: 'passphrase' });
    expect(existsSync(system.paths.encryptedCredentialDirectory)).toBe(false);
  });
});

it('stores nothing when systemd-creds cannot seal the unlock key', async () => {
  const system = installedSystem();
  const host: SealingHost = {
    encryptedCredentialDirectory: system.paths.encryptedCredentialDirectory,
    run: async () => ({ code: 1, stdout: '' }),
  };

  expect(await unlockKeyOf(system.paths).seal(host, Buffer.from('fixture-key'))).toBe('unsealed');
  expect(
    existsSync(path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key')),
  ).toBe(false);
});

describe('the message a finished system setup prints', () => {
  it.each(['unattended', 'passphrase'] as const)(
    'says once, after the %s start line, that no off-host approval route exists yet, since a fresh enrollment has no client and no channel',
    (source) => {
      const message = systemSetupFinishedMessage(source);
      expect(message.startsWith('Stendar now runs as the stendar.service system service.')).toBe(
        true,
      );
      expect(message.endsWith(`\n${NO_OFF_HOST_APPROVAL_ROUTE_NOTICE}\n`)).toBe(true);
      expect(message.split('No off-host approval route')).toHaveLength(2);
    },
  );
});

const setupChildren: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    setupChildren.splice(0).map((child) => stopChild(child, { signal: 'SIGKILL' })),
  );
});

const printed = (child: ChildProcess, line: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    const detach = (): void => {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
    };
    const onData = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (!output.split('\n').includes(line)) return;
      detach();
      resolve();
    };
    const onExit = (): void => {
      detach();
      reject(new Error(`the setup daemon exited before it printed ${line}`));
    };
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
  });

const setupDaemonChild = async (onSigterm: string) => {
  const script = [
    "const { mkdirSync, rmSync } = require('node:fs');",
    'const keepAlive = setInterval(() => undefined, 1000);',
    "process.on('SIGTERM', () => {",
    "  process.stdout.write('sigterm\\n');",
    `  ${onSigterm}`,
    '});',
    "process.stdout.write('ready\\n');",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  setupChildren.push(child);
  const sigtermReceived = printed(child, 'sigterm');
  sigtermReceived.catch(() => undefined);
  await printed(child, 'ready');
  const { pid } = child;
  const startTimeTicks = pid === undefined ? undefined : readProcessStartTime(pid);
  if (pid === undefined || startTimeTicks === undefined) {
    throw new Error('the setup daemon has no process identity');
  }
  return { child, pid, startTimeTicks, sigtermReceived };
};

const systemSetupRuntime = (
  system: FakeSystem,
  spawnSetupDaemon?: SpawnDaemon,
  setupDaemonExitWaitMs?: number,
) => {
  let stderr = '';
  let stdout = '';
  const runtime = resolveIntegrationRuntime({
    stdin: Readable.from([]) as SecretInputStream,
    stdout: new Writable({
      write(chunk, _encoding, callback) {
        stdout += String(chunk);
        callback();
      },
    }),
    stderr: new Writable({
      write(chunk, _encoding, callback) {
        stderr += String(chunk);
        callback();
      },
    }),
    env: { HOME: '/root', PATH: '/usr/bin' },
    platform: 'linux',
    stdinIsTTY: false,
    setExitCode: () => undefined,
    host: facts(undefined, readProcessStartTime),
    systemHost: system.host,
    ...(spawnSetupDaemon === undefined ? {} : { spawnSetupDaemon }),
    ...(setupDaemonExitWaitMs === undefined ? {} : { setupDaemonExitWaitMs }),
  });
  return { runtime, stderr: () => stderr, result: () => reportedResult(stdout) };
};

const stopped = (exitCode: number): SetupRun => ({ kind: 'stopped', exitCode });

const completed = (): SetupRun => ({
  kind: 'completed',
  finish: () => integrationExitCodes.success,
  beforeFailure: () => undefined,
});

const codesNotShown = 'Enrollment completed, but its recovery codes were never shown.';

const completedWithoutCodes = (setupRuntime: IntegrationRuntime): SetupRun => ({
  kind: 'completed',
  finish: () => {
    setupRuntime.stderr.write(`${codesNotShown}\n`);
    setupRuntime.setExitCode(integrationExitCodes.rejection);
    return integrationExitCodes.rejection;
  },
  beforeFailure: () => {
    setupRuntime.stderr.write(`${codesNotShown}\n`);
  },
});

const timesIn = (text: string, part: string): number => text.split(part).length - 1;

const setUpSystem = (
  system: FakeSystem,
  daemon: { readonly child: ChildProcess; readonly pid: number; readonly startTimeTicks: string },
  options: {
    readonly recordRun?: (stateDirectory: string) => void;
    readonly exitWaitMs?: number;
    readonly codesNotShown?: boolean;
  } = {},
) => {
  const recordRun =
    options.recordRun ??
    ((stateDirectory: string) => {
      writeDaemonRunRecord(stateDirectory, {
        version: 'daemon-process.v1',
        boot: { kind: 'unknown' },
        pid: daemon.pid,
        startTimeTicks: daemon.startTimeTicks,
        startedAt: '2026-11-15T06:00:00.000Z',
        end: { kind: 'started' },
      });
    });
  const { runtime, stderr } = systemSetupRuntime(
    system,
    () => Effect.succeed(startCollectingStartupFailure(daemon.child)),
    options.exitWaitMs,
  );
  const finished = Effect.runPromise(
    executeSystemSetup(
      runtime,
      (setupRuntime) =>
        Effect.gen(function* () {
          const spawnDaemon = setupRuntime.spawnSetupDaemon;
          if (spawnDaemon === undefined) return stopped(integrationExitCodes.protocolError);
          yield* spawnDaemon({
            env: {},
            stateDirectory: system.paths.stateDirectory,
            unlockPassphrase: Buffer.from(fixturePassphrase),
          });
          recordRun(system.paths.stateDirectory);
          return options.codesNotShown === true ? completedWithoutCodes(setupRuntime) : completed();
        }),
      { requested: 'passphrase', choose: Effect.succeed('passphrase') },
    ),
  );
  return { finished, stderr };
};

const serviceTurnedOn = (system: FakeSystem): string[] =>
  system.calls.filter(
    (call) => call.startsWith('systemctl enable') || call.startsWith('systemctl start'),
  );

describe('sudo stendar setup --system once the setup ceremony finishes', () => {
  it('stops the daemon that setup started, then enables and starts the service', async () => {
    const system = installedSystem();
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');

    const setup = setUpSystem(system, daemon);

    expect(await setup.finished).toBe(integrationExitCodes.success);
    expect(readDaemonRunRecord(system.paths.stateDirectory)).toMatchObject({
      kind: 'present',
      record: { pid: daemon.pid, end: { kind: 'stopped' } },
    });
    expect(serviceTurnedOn(system)).toEqual([
      'systemctl enable stendar.service',
      'systemctl start stendar.service',
    ]);
    expect(setup.stderr()).toContain(systemSetupFinishedMessage('passphrase'));
  });

  it('stops the daemon that setup started, enables and starts the service, and only then reports the exit and message of an enrollment that finished without showing its recovery codes', async () => {
    const system = installedSystem();
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');

    const setup = setUpSystem(system, daemon, { codesNotShown: true });

    expect(await setup.finished).toBe(integrationExitCodes.rejection);
    expect(readDaemonRunRecord(system.paths.stateDirectory)).toMatchObject({
      kind: 'present',
      record: { pid: daemon.pid, end: { kind: 'stopped' } },
    });
    expect(serviceTurnedOn(system)).toEqual([
      'systemctl enable stendar.service',
      'systemctl start stendar.service',
    ]);
    const finished = setup.stderr().indexOf(systemSetupFinishedMessage('passphrase'));
    expect(finished).toBeGreaterThanOrEqual(0);
    expect(setup.stderr().indexOf(codesNotShown)).toBeGreaterThan(finished);
  });

  it('fails with the error naming the step, and says once that the recovery codes were never shown, when enabling the service fails after an enrollment that never showed them', async () => {
    const installed = installedSystem();
    const system: FakeSystem = {
      ...installed,
      host: {
        ...installed.host,
        run: async (command, args, input) => {
          if (command === 'systemctl' && args[0] === 'enable') {
            throw new Error('systemctl is not responding');
          }
          return installed.host.run(command, args, input);
        },
      },
    };
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');

    const setup = setUpSystem(system, daemon, { codesNotShown: true });

    await expect(setup.finished).rejects.toThrow(
      'Enabling the Stendar service failed: systemctl is not responding',
    );
    expect(timesIn(setup.stderr(), codesNotShown)).toBe(1);
    expect(serviceTurnedOn(installed)).toEqual([]);
  });

  it('exits as a protocol error and says once each that the service did not become ready and that the recovery codes were never shown, when the service fails to start after an enrollment that never showed them', async () => {
    const system = installedSystem();
    system.starts = () => 'failed';
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');

    const setup = setUpSystem(system, daemon, { codesNotShown: true });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(timesIn(setup.stderr(), codesNotShown)).toBe(1);
    expect(timesIn(setup.stderr(), 'the Stendar service did not become ready')).toBe(1);
  });

  it('neither enables nor starts the service, names the process and says how to stop it, when the daemon that setup started still runs after the stop wait', async () => {
    const system = installedSystem();
    const daemon = await setupDaemonChild('');

    const setup = setUpSystem(system, daemon, { exitWaitMs: 200 });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    await daemon.sigtermReceived;
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(daemon.child.exitCode).toBeNull();
    expect(setup.stderr()).toContain(
      `the daemon it started, process ${String(daemon.pid)}, still ran 0.2 seconds after SIGTERM`,
    );
    expect(setup.stderr()).toContain(
      `stop it with sudo kill ${String(daemon.pid)}, then run sudo stendar setup --system again`,
    );
  });

  it('neither enables nor starts the service while another daemon runs, and names it', async () => {
    const system = installedSystem();
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');
    const outside = await holdOutsideService(system);

    const setup = setUpSystem(system, daemon, { exitWaitMs: 200 });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(setup.stderr()).toContain(outside.found);
    expect(setup.stderr()).toContain(
      `\`sudo kill ${String(outside.pid)}\`, then run sudo stendar setup --system again`,
    );
  });

  it('neither enables nor starts the service and says the start lock stayed, not that the daemon could not be stopped, when the start lock cannot be released after the daemon stopped', async () => {
    const system = installedSystem();
    const lock = composedDaemonStartLockPath(system.paths.stateDirectory);
    const daemon = await setupDaemonChild(
      `rmSync(${JSON.stringify(lock)}); mkdirSync(${JSON.stringify(lock)}); clearInterval(keepAlive);`,
    );

    const setup = setUpSystem(system, daemon);

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(readDaemonRunRecord(system.paths.stateDirectory)).toMatchObject({
      kind: 'present',
      record: { pid: daemon.pid, end: { kind: 'stopped' } },
    });
    expect(setup.stderr()).toContain(
      `The daemon that setup started no longer runs, but setup could not release the daemon start lock ${lock} (is a directory, not a regular file)`,
    );
    expect(setup.stderr()).toContain(
      'sudo stendar setup --system, sudo stendar install --system and sudo stendar uninstall --system refuse while that path is there. Remove it once no sudo stendar command runs. Then run sudo stendar setup --system again.',
    );
    expect(setup.stderr()).not.toContain('could not be stopped');
  });

  it.each([
    ['cannot be read', 'not a run record\n'],
    [
      'names another process',
      `${JSON.stringify({
        version: 'daemon-process.v1',
        boot: { kind: 'unknown' },
        pid: process.pid,
        startTimeTicks: readProcessStartTime(process.pid),
        startedAt: '2026-11-15T06:00:00.000Z',
        end: { kind: 'started' },
      })}\n`,
    ],
  ])(
    'stops the daemon it started, and nothing else, when the run record %s',
    async (_label, contents) => {
      const system = installedSystem();
      const daemon = await setupDaemonChild('clearInterval(keepAlive);');
      const record = path.join(system.paths.stateDirectory, 'daemon-process.json');

      const setup = setUpSystem(system, daemon, {
        recordRun: () => {
          writeFileSync(record, contents);
        },
      });

      expect(await setup.finished).toBe(integrationExitCodes.success);
      await daemon.sigtermReceived;
      expect(serviceTurnedOn(system)).toHaveLength(2);
      expect(readFileSync(record, 'utf8')).toBe(contents);
    },
  );
});

describe('sudo stendar setup --system before it prepares an unlock source', () => {
  const unattended: UnlockSourceChoice = {
    requested: 'unattended',
    choose: Effect.succeed('unattended'),
  };
  const ranSetup = (ran: { current: boolean }) =>
    Effect.sync(() => {
      ran.current = true;
      return completed();
    });

  it('refuses as not installed, and runs no setup, when the program directory is gone', async () => {
    const system = fakeSystem({ accounts: true });
    const { runtime, stderr, result } = systemSetupRuntime(system);
    const ran = { current: false };

    const code = await Effect.runPromise(
      executeSystemSetup(runtime, () => ranSetup(ran), unattended),
    );

    expect(code).toBe(integrationExitCodes.rejection);
    expect(ran.current).toBe(false);
    expect(result()).toEqual({ kind: 'system-setup-refused', reason: 'not-installed' });
    expect(stderr()).toContain(
      'Run sudo stendar install --system before sudo stendar setup --system.',
    );
  });

  it.each(damagedLockRows)(
    'refuses, names the lock file and seals nothing, when the system service lock %s',
    async (_description, lock) => {
      const system = installedSystem();
      const { runtime, stderr, result } = systemSetupRuntime(system);
      const lockPath = path.join(system.paths.programDirectory, '.install.lock');
      lock.place(lockPath);
      const ran = { current: false };

      const code = await Effect.runPromise(
        executeSystemSetup(runtime, () => ranSetup(ran), unattended),
      );

      expect(code).toBe(integrationExitCodes.rejection);
      expect(ran.current).toBe(false);
      expect(result()).toEqual({
        kind: 'system-setup-refused',
        reason: 'lock-unavailable',
        path: lockPath,
        detail: matching.stringContaining(lock.detail),
      });
      expect(stderr()).toContain(`could not take the system service lock ${lockPath}`);
      expect(existsSync(system.paths.encryptedCredentialDirectory)).toBe(false);
    },
  );
});

describe('the unlock key that a system setup seals', () => {
  const unattended: UnlockSourceChoice = {
    requested: 'unattended',
    choose: Effect.succeed('unattended'),
  };
  const sealedKey = (system: FakeSystem): string =>
    path.join(system.paths.encryptedCredentialDirectory, 'stendar.unlock-key');

  it('is neither sealed nor removed, and the setup does not run, while another system service command holds the system lock', async () => {
    const system = installedSystem();
    const { runtime, stderr } = systemSetupRuntime(system);
    const lock = await heldLock(path.join(system.paths.programDirectory, '.install.lock'));
    let ran = false;
    try {
      const code = await Effect.runPromise(
        executeSystemSetup(
          runtime,
          () =>
            Effect.sync(() => {
              ran = true;
              return completed();
            }),
          unattended,
        ),
      );

      expect(code).toBe(integrationExitCodes.rejection);
      expect(ran).toBe(false);
      expect(stderr()).toContain('Run sudo stendar setup --system again when it finishes.');
      expect(system.calls.some((call) => call.startsWith('systemd-creds encrypt'))).toBe(false);
      expect(existsSync(system.paths.encryptedCredentialDirectory)).toBe(false);
    } finally {
      await lock.release();
    }
  });

  it('is removed again, and the setup warns that the system lock stayed, when that lock cannot be released after a setup that made no custody', async () => {
    const system = installedSystem();
    const { runtime, stderr } = systemSetupRuntime(system);
    const lock = path.join(system.paths.programDirectory, '.install.lock');

    const code = await Effect.runPromise(
      executeSystemSetup(
        runtime,
        () =>
          Effect.sync(() => {
            rmSync(lock);
            mkdirSync(lock);
            return stopped(integrationExitCodes.rejection);
          }),
        unattended,
      ),
    );

    expect(code).toBe(integrationExitCodes.rejection);
    expect(existsSync(sealedKey(system))).toBe(false);
    expect(stderr()).toContain(
      `could not release the system service lock ${lock} (is a directory, not a regular file)`,
    );
    expect(stderr()).toContain(
      `${systemLockCommandsRefuse} while that path is there. Remove it once no sudo stendar command runs.`,
    );
  });

  it('is kept, with the refusal naming it, and no staged key is left, when another key reached the sealed key path while this setup sealed its own', async () => {
    const system = installedSystem();
    const host: SystemHost = {
      ...system.host,
      run: async (command, args, input) => {
        const outcome = await system.host.run(command, args, input);
        if (command === 'systemd-creds' && args[0] === 'encrypt') {
          writeFileSync(sealedKey(system), 'sealed by another setup');
        }
        return outcome;
      },
    };

    const plan = await Effect.runPromise(prepareSetupUnlock(host, unattended));

    expect(plan).toMatchObject({ reason: 'unlock-key-unclaimed', path: sealedKey(system) });
    expect(readFileSync(sealedKey(system), 'utf8')).toBe('sealed by another setup');
    expect(readdirSync(system.paths.encryptedCredentialDirectory)).toEqual(['stendar.unlock-key']);
  });

  it('is left in place when another key replaced the one this setup sealed before the setup ended without custody', async () => {
    const system = installedSystem();
    const { runtime } = systemSetupRuntime(system);

    const code = await Effect.runPromise(
      executeSystemSetup(
        runtime,
        () =>
          Effect.sync(() => {
            rmSync(sealedKey(system));
            writeFileSync(sealedKey(system), 'sealed by another setup');
            return stopped(integrationExitCodes.rejection);
          }),
        unattended,
      ),
    );

    expect(code).toBe(integrationExitCodes.rejection);
    expect(readFileSync(sealedKey(system), 'utf8')).toBe('sealed by another setup');
  });

  it('is removed again when the setup ends before any custody record claims it', async () => {
    const system = installedSystem();
    const { runtime } = systemSetupRuntime(system);

    const code = await Effect.runPromise(
      executeSystemSetup(
        runtime,
        () => Effect.succeed(stopped(integrationExitCodes.rejection)),
        unattended,
      ),
    );

    expect(code).toBe(integrationExitCodes.rejection);
    expect(system.calls.some((call) => call.startsWith('systemd-creds encrypt'))).toBe(true);
    expect(existsSync(sealedKey(system))).toBe(false);
  });

  it('stays once a custody record claims it, even when the setup then fails', async () => {
    const system = installedSystem();
    const { runtime } = systemSetupRuntime(system);

    const code = await Effect.runPromise(
      executeSystemSetup(
        runtime,
        () =>
          Effect.sync(() => {
            recordEncryptedFileCustody(system.paths.configDirectory);
            return stopped(integrationExitCodes.rejection);
          }),
        unattended,
      ),
    );

    expect(code).toBe(integrationExitCodes.rejection);
    expect(existsSync(sealedKey(system))).toBe(true);
  });
});

describe('every combination of what Stendar can learn about the system service', () => {
  const units: Readonly<Record<string, (system: FakeSystem) => void>> = {
    inactive: () => undefined,
    active: (system) => {
      system.stopsTo = 'active';
    },
    activating: (system) => {
      system.stopsTo = 'activating';
    },
    deactivating: (system) => {
      system.stopsTo = 'deactivating';
    },
    'not told': (system) => {
      system.stopsTo = '';
    },
    'not told, because systemd does not run': (system) => {
      system.stopsTo = '';
      system.systemdRuns = false;
    },
  };
  const locks: Readonly<Record<string, (system: FakeSystem) => Promise<unknown>>> = {
    free: async () => undefined,
    held: (system) => holdDaemonLock(system.paths.stateDirectory),
    'cannot be told': async (system) => {
      symlinkSync('elsewhere', lockFileOf(system));
    },
  };
  const combinations = Object.keys(units).flatMap((unit) =>
    Object.keys(locks).map((lock) => ({ unit, lock })),
  );
  const noUnit = ['inactive', 'not told, because systemd does not run'];
  const unsettled = ['active', 'activating', 'deactivating'];
  const changed: string[] = [];

  it.each(combinations)('unit $unit, lock $lock', async ({ unit, lock }) => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    expect((await run(['install', '--system'], { system, release })).code).toBe(0);
    system.installed = true;
    units[unit]?.(system);
    await locks[lock]?.(system);
    system.service = system.stopsTo;
    const clear = noUnit.includes(unit) && lock === 'free';

    const status = await run(['daemon', 'status'], { system });
    const stop = await run(['daemon', 'stop'], { system });
    const install = await run(['install', '--system'], { system, release });
    const daemon = await setupDaemonChild('clearInterval(keepAlive);');
    const setup = setUpSystem(system, daemon, { exitWaitMs: 200 });
    const setupCode = await setup.finished;
    const turnedOn = serviceTurnedOn(system);
    system.service = system.stopsTo;
    const uninstall = await run(['uninstall', '--system'], { system });

    expect(stop.code).toBe(clear ? 0 : 3);
    expect(stop.result?.kind === 'system-stopped').toBe(clear);
    expect(install.code).toBe(clear ? 0 : 2);
    expect(setupCode).toBe(clear ? 0 : integrationExitCodes.protocolError);
    expect(turnedOn.length > 0).toBe(clear);
    expect(uninstall.code).toBe(clear ? 0 : 2);
    expect(existsSync(path.join(system.paths.programDirectory, 'current'))).toBe(!clear);
    if (clear) return;
    const told = [status, stop, install, uninstall].map(({ stderr }) => stderr).join('');
    expect(`${told}${setup.stderr()}`).not.toMatch(
      /stendar daemon start|nothing runs|service stopped/iu,
    );
    const settling = unsettled.includes(unit);
    expect(status.code).toBe(settling ? 0 : 3);

    const mainWentOn = {
      install: !settling,
      setup: true,
      uninstall: unit === 'inactive',
      stop: !settling,
    };
    for (const [command, wentOn] of Object.entries(mainWentOn)) {
      if (wentOn) changed.push(`${command}: unit ${unit}, lock ${lock}`);
    }
  });

  it('stops where main went on only in the cases that are listed as changed', () => {
    const cases = (command: string, unit: string, locksThen: readonly string[]) =>
      locksThen.map((lock) => `${command}: unit ${unit}, lock ${lock}`);
    const every = Object.keys(locks);
    const inTheWay = ['held', 'cannot be told'];

    expect(changed.toSorted()).toEqual(
      [
        ...cases('install', 'inactive', inTheWay),
        ...cases('install', 'not told', every),
        ...cases('install', 'not told, because systemd does not run', inTheWay),
        ...cases('setup', 'inactive', inTheWay),
        ...cases('setup', 'not told, because systemd does not run', inTheWay),
        ...[...unsettled, 'not told'].flatMap((unit) => cases('setup', unit, every)),
        ...cases('uninstall', 'inactive', inTheWay),
        ...cases('stop', 'inactive', inTheWay),
        ...cases('stop', 'not told', every),
        ...cases('stop', 'not told, because systemd does not run', inTheWay),
      ].toSorted(),
    );
  });

  it.each([
    [['daemon', 'stop'], 3],
    [['uninstall', '--system'], 2],
  ] as const)(
    '%s never says that nothing runs when a daemon starts between the look at the lock and the look at the unit, and names none that ends there',
    async (command, code) => {
      const betweenLooks = async (system: FakeSystem, change: () => Promise<void>) => {
        let looks = 0;
        const changing: FakeSystem = {
          ...system,
          host: {
            ...system.host,
            run: async (program, args, input) => {
              if (args[0] === 'is-active') {
                looks += 1;
                if (looks === 2) await change();
              }
              return system.host.run(program, args, input);
            },
          },
        };
        return run(command, { system: changing });
      };
      const starting = installedSystem();
      const ending = installedSystem();
      const daemon = await holdDaemonLock(ending.paths.stateDirectory);

      const started = await betweenLooks(starting, async () => {
        starting.service = 'active';
      });
      const ended = await betweenLooks(ending, daemon.end);

      expect(started.code).toBe(code);
      expect(ended.code, ended.stderr).toBe(0);
      expect(ended.stderr).not.toContain('outside the service');
    },
  );

  it('asks systemd for the service unless the directory that systemd makes is certainly absent', () => {
    const directory = path.dirname(fakeSystem().paths.unitPath);
    const loop = path.join(directory, 'loop');
    symlinkSync(loop, loop);

    expect(systemdRunsAt(path.join(directory, 'absent'))).toBe(false);
    expect(systemdRunsAt(directory)).toBe(true);
    expect(systemdRunsAt(path.join(loop, 'system'))).toBe(true);
  });
});
