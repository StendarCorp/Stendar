import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type Server } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signalProcess } from '@stendar/control/resources/process-signal';
import { readProcessStartTime } from '@stendar/client-protocol/installation';
import cliPackage from '../package.json' with { type: 'json' };
import { NO_OFF_HOST_APPROVAL_ROUTE_NOTICE } from '@stendar/control/authority/proposals';
import {
  setupReleaseRecordPath,
  setupReleaseRecordText,
  SYSTEM_INSTALLATION,
} from '@stendar/control/lifecycle';
import { composedDaemonStartLockPath } from '../src/integration/child-env.js';
import type { SpawnDaemon } from '../src/integration/daemon-launch.js';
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
import { lockHelper, recordCustody, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock, type LockHolder } from './daemon-lock-holder.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';
import { treeSnapshot } from './file-tree.js';
import { standInDaemon, type StandIn } from './stand-in-daemon.js';
import { heldLock, heldStartLock } from './start-lock.js';
import { promptedTerminal } from './passphrase-terminal-harness.js';
import { matching } from '../../../tests/matchers.js';

vi.setConfig({ testTimeout: 20_000 });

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

interface ServiceStep {
  readonly line: string;
  readonly lock: 'free' | 'held';
  readonly credential: string | undefined;
}

interface FakeSystem {
  readonly host: SystemHost;
  readonly paths: SystemPaths;
  readonly calls: string[];
  readonly owners: Map<string, readonly [number, number]>;
  readonly inputs: { readonly line: string; readonly input: string }[];
  readonly credentialsAtStart: (string | undefined)[];
  readonly steps: ServiceStep[];
  readonly begin: () => Promise<void>;
  readonly halt: () => Promise<void>;
  contacts: number;
  before: (line: string) => Promise<void> | void;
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
const fakeRoot = testRunner + 1;
const settleMilliseconds = 300;

const lockStateOf = (stateDirectory: string): ServiceStep['lock'] => {
  const file = path.join(stateDirectory, 'occupancy.sqlite');
  if (!existsSync(file)) return 'free';
  const database = new DatabaseSync(file, { readOnly: true, timeout: 0 });
  try {
    database.exec('SELECT count(*) FROM sqlite_schema');
    return 'free';
  } catch {
    return 'held';
  } finally {
    database.close();
  }
};

const fakeSystem = (
  options: {
    readonly asRoot?: boolean;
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
  const credentialNow = (): string | undefined =>
    existsSync(credentialFile) ? readFileSync(credentialFile, 'utf8') : undefined;
  let serviceDaemon: LockHolder | undefined;
  const halt = async (): Promise<void> => {
    await serviceDaemon?.end();
    serviceDaemon = undefined;
    system.service = system.stopsTo;
  };
  const startService = async (): Promise<void> => {
    const credential = credentialNow();
    rmSync(paths.runtimeDirectory, { recursive: true, force: true });
    const result =
      lockStateOf(paths.stateDirectory) === 'held' ? 'failed' : system.starts(credential);
    if (result === 'failed') {
      system.service = 'failed';
      return;
    }
    serviceDaemon = await holdDaemonLock(paths.stateDirectory);
    mkdirSync(paths.runtimeDirectory, { recursive: true, mode: 0o750 });
    system.service = 'active';
    if (result === 'locked') {
      writeFileSync(paths.lockMarkerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
      return;
    }
    writeFileSync(paths.trustRecordPath, '{}\n', { mode: 0o640 });
    const server = createServer((socket) => {
      system.contacts += 1;
      socket.destroy();
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(paths.socketPath, resolve);
    });
    chmodSync(paths.socketPath, 0o660);
  };
  const system: FakeSystem = {
    paths,
    calls,
    owners,
    inputs: [],
    credentialsAtStart: [],
    steps: [],
    begin: startService,
    halt,
    contacts: 0,
    before: () => undefined,
    service: 'inactive',
    accountUid: serviceUid,
    systemdRuns: true,
    stopsTo: 'inactive',
    installed: false,
    starts: () => 'ready',
    host: {
      systemdRuns: () => system.systemdRuns,
      installed: () => system.installed,
      uid: () => (options.asRoot === false ? fakeRoot + 1 : fakeRoot),
      superuser: fakeRoot,
      arch: options.arch ?? 'x64',
      glibc: true,
      paths,
      chown: (entry, uid, gid) => {
        owners.set(entry, [uid, gid]);
      },
      lockHelper,
      settleMilliseconds,
      run: async (command, args, input) => {
        const line = [command, ...args].join(' ');
        await system.before(line);
        calls.push(line);
        if (/^systemctl (?:stop|reset-failed|start|enable) /u.test(line)) {
          system.steps.push({
            line,
            lock: lockStateOf(paths.stateDirectory),
            credential: credentialNow(),
          });
        }
        if (input !== undefined) system.inputs.push({ line, input: input.toString('utf8') });
        if (command === 'systemd-creds' && args[0] === 'encrypt') {
          writeFileSync(args.at(-1) ?? '', 'sealed');
          return { code: 0, stdout: '' };
        }
        if (line === 'systemctl start stendar.service') {
          system.credentialsAtStart.push(credentialNow());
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
          await halt();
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

const hostFor = (argv: readonly string[], { host }: FakeSystem): SystemHost =>
  argv[0] === 'install' && host.uid() === host.superuser
    ? { ...host, uid: () => testRunner, superuser: testRunner }
    : host;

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
    systemHost: hostFor(argv, input.system),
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
    ['a user who is not root', { asRoot: false }, undefined, 'not-root'],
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

  it('gives the service the lock file that the install made as root, before the directory around it', async () => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    const given: string[] = [];
    const host: SystemHost = {
      ...system.host,
      chown: (entry, uid, gid) => {
        given.push(entry);
        system.host.chown(entry, uid, gid);
      },
    };

    expect(
      (await run(['install', '--system'], { system: { ...system, host }, release })).code,
    ).toBe(0);

    expect(
      given.filter((entry) => entry.startsWith(system.paths.stateDirectory)).slice(0, 2),
    ).toEqual([lockFileOf(system), system.paths.stateDirectory]);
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

const outsideHolder = (system: FakeSystem): string =>
  `a process outside the service holds the daemon lock ${lockFileOf(system)}`;

const findHolder = (system: FakeSystem): string =>
  `Find that process with \`sudo fuser ${lockFileOf(system)}\`. If no other stendar command runs, end it`;

const leftoverHolds = {
  'a daemon that an earlier setup left running still runs': {
    hold: async (system: FakeSystem) => {
      const daemon = await holdDaemonLock(system.paths.stateDirectory);
      return {
        release: daemon.end,
        refusal: {
          reason: 'daemon-lock-held',
          path: lockFileOf(system),
        },
        advice: `${outsideHolder(system)}. ${findHolder(system)}`,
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

const lockedSystem = async (): Promise<FakeSystem> => {
  const system = installedSystem();
  system.starts = () => 'locked';
  await system.begin();
  system.starts = () => 'ready';
  return system;
};

const startCalls = (system: FakeSystem): string[] =>
  system.calls.filter((call) => /^systemctl (?:re)?start/u.test(call));

const onLook = (look: number, change: () => Promise<void> | void): FakeSystem['before'] => {
  let looks = 0;
  return async (line) => {
    if (line !== 'systemctl is-active stendar.service') return;
    looks += 1;
    if (looks === look) await change();
  };
};

const onFirst = (command: string, change: () => Promise<void> | void): FakeSystem['before'] => {
  let changed = false;
  return async (line) => {
    if (changed || line !== command) return;
    changed = true;
    await change();
  };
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

  it('gives the command that finds the process when another one takes the lock just as the service starts', async () => {
    const system = installedSystem();
    system.before = onFirst('systemctl start stendar.service', async () => {
      await holdDaemonLock(system.paths.stateDirectory);
    });

    const outcome = await run(['daemon', 'start'], { system });

    expect(outcome).toMatchObject({
      code: 3,
      result: { kind: 'system-start-failed', state: 'failed' },
    });
    expect(outcome.stderr).toContain(
      `A process outside the service holds the daemon lock ${lockFileOf(system)}. ${findHolder(system)}.`,
    );
  });

  it('gives the service its files while it holds the lock, and lets go of the lock before it asks systemd to start', async () => {
    const system = installedSystem();
    const owned: ServiceStep['lock'][] = [];
    const host: SystemHost = {
      ...system.host,
      chown: () => {
        owned.push(lockStateOf(system.paths.stateDirectory));
      },
    };

    const outcome = await run(['daemon', 'start'], { system: { ...system, host } });

    expect(outcome.result).toEqual({ kind: 'system-started' });
    expect(owned.length).toBeGreaterThan(0);
    expect(new Set(owned)).toEqual(new Set(['held']));
    expect(system.steps).toEqual([
      { line: 'systemctl reset-failed stendar.service', lock: 'held', credential: undefined },
      { line: 'systemctl start stendar.service', lock: 'free', credential: undefined },
    ]);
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

  it.each([
    [
      'a link to the real one',
      (state: string) => {
        renameSync(state, `${state}-moved`);
        symlinkSync(`${state}-moved`, state);
      },
    ],
    [
      'a file',
      (state: string) => {
        rmSync(state, { recursive: true });
        writeFileSync(state, '');
      },
    ],
  ])(
    'names the state directory in each answer, and starts nothing, when %s is at its path',
    async (_label, change) => {
      const system = installedSystem();
      const { stateDirectory } = system.paths;
      change(stateDirectory);
      const step = `ut the real directory at ${stateDirectory}, with no link in its place`;

      const status = await run(['daemon', 'status'], { system });
      const stopped = await run(['daemon', 'stop'], { system });
      const started = await run(['daemon', 'start'], { system });

      expect([status.code, stopped.code, started.code]).toEqual([3, 3, 2]);
      expect(status.stderr).toContain(step);
      expect(stopped.stderr).toContain(step);
      expect(started.stderr).toContain(step);
      expect(system.calls.some((call) => call.startsWith('systemctl start'))).toBe(false);
    },
  );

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
    { state: 'reloading', result: { service: 'unknown', runState: 'unknown' }, code: 3 },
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

  it.each([
    { state: 'activating', reported: 'activating' },
    { state: 'deactivating', reported: 'deactivating' },
    { state: 'reloading', reported: 'unknown' },
    { state: 'active', reported: 'active' },
  ])(
    'daemon start waits, then refuses and starts nothing when systemd still reports $state at the limit without a daemon that is locked or ready, and starts after daemon stop',
    async ({ state, reported }) => {
      const system = installedSystem();
      system.service = state;
      const began = performance.now();

      const refused = await run(['daemon', 'start'], { system });

      expect(performance.now() - began).toBeGreaterThanOrEqual(settleMilliseconds);
      expect(refused).toMatchObject({
        code: 2,
        result: {
          kind: 'system-daemon-start-refused',
          reason: 'service-unsettled',
          state: reported,
        },
      });
      expect(refused.stderr).toContain(
        `systemd reports the Stendar service as ${reported}. Stendar waits up to 0.3 seconds for it to start or stop.`,
      );
      expect(refused.stderr).toContain('Stendar started nothing');
      expect(refused.stderr).toContain('Run `sudo stendar daemon stop`');
      expect(system.steps).toEqual([]);

      expect((await run(['daemon', 'stop'], { system })).code).toBe(0);
      expect((await run(['daemon', 'start'], { system })).result).toEqual({
        kind: 'system-started',
      });
    },
  );

  it.each(['inactive', 'failed'])(
    'daemon start takes the lock and starts the service once when systemd settles from activating to %s',
    async (settled) => {
      const system = installedSystem();
      system.service = 'activating';
      system.before = onLook(2, () => {
        system.service = settled;
      });

      const outcome = await run(['daemon', 'start'], { system });

      expect(outcome).toMatchObject({ code: 0, result: { kind: 'system-started' } });
      expect(system.steps.map(({ line, lock }) => [line, lock])).toEqual([
        ['systemctl reset-failed stendar.service', 'held'],
        ['systemctl start stendar.service', 'free'],
      ]);
    },
  );

  it.each([
    { result: 'ready', locked: false },
    { result: 'locked', locked: true },
  ] as const)(
    'daemon start says that the service already runs when it settles as $result, and starts nothing',
    async ({ result, locked }) => {
      const system = installedSystem();
      system.service = 'activating';
      system.starts = () => result;
      system.before = onLook(2, system.begin);

      const outcome = await run(['daemon', 'start'], { system });

      expect(outcome).toMatchObject({
        code: 0,
        result: { kind: 'system-already-running', locked },
      });
      expect(startCalls(system)).toEqual([]);
    },
  );

  it.each([
    { result: 'ready', entry: 'socket' },
    { result: 'locked', entry: 'lock marker' },
  ] as const)(
    'daemon start waits on when the $entry is not one that the service made',
    async ({ result }) => {
      const system = installedSystem();
      system.starts = () => result;
      await system.begin();
      const host: SystemHost = {
        ...system.host,
        uid: () => testRunner,
        superuser: testRunner,
      };

      const outcome = await run(['daemon', 'start'], { system: { ...system, host } });

      expect(outcome).toMatchObject({
        code: 2,
        result: { reason: 'service-unsettled', state: 'active' },
      });
      expect(system.contacts).toBe(0);
      expect(startCalls(system)).toEqual([]);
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

describe('system commands while a daemon runs outside the service', () => {
  it.each([
    { command: ['install', '--system'], kind: 'system-install-refused', code: 2 },
    { command: ['uninstall', '--system'], kind: 'system-uninstall-refused', code: 2 },
    { command: ['daemon', 'start'], kind: 'system-daemon-start-refused', code: 2 },
    { command: ['daemon', 'unlock'], kind: 'system-daemon-unlock-refused', code: 2 },
    { command: ['daemon', 'stop'], kind: 'command-failed', code: 3 },
  ])(
    'gives the command that finds it, signals nothing and starts nothing for $command, even when the run record names it, and goes on once it has ended',
    async ({ command, kind, code }) => {
      const system = fakeSystem();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      await run(['install', '--system'], { system, release });
      system.installed = true;
      const outside = await holdDaemonLock(system.paths.stateDirectory);
      writeRunRecord(system.paths.stateDirectory, {
        version: 'daemon-process.v2',
        boot: { kind: 'unknown' },
        pid: outside.pid,
        startTimeTicks: readProcessStartTime(outside.pid) ?? '',
        startedAt: '2026-11-15T06:00:00.000Z',
        end: { kind: 'started' },
      });
      const typed = command.includes('unlock') ? { typed: [fixturePassphrase] } : {};

      const refused = await run(command, { system, release, ...typed });

      expect(refused).toMatchObject({ code, result: { kind } });
      expect(refused.stderr).toContain(outsideHolder(system));
      expect(refused.stderr).toContain(findHolder(system));
      expect(startCalls(system)).toEqual([]);
      expect(outside.runs()).toBe(true);

      await outside.end();
      expect((await run(command, { system, release, ...typed })).code).toBe(0);
    },
  );

  it('daemon start does not ask systemd to start the service when another process takes the lock while systemd settles', async () => {
    const system = installedSystem();
    system.service = 'activating';
    system.before = onLook(2, async () => {
      await holdDaemonLock(system.paths.stateDirectory);
      system.service = 'inactive';
    });

    const refused = await run(['daemon', 'start'], { system });

    expect(refused.result).toEqual({
      kind: 'system-daemon-start-refused',
      reason: 'daemon-lock-held',
      path: lockFileOf(system),
    });
    expect(startCalls(system)).toEqual([]);
  });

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
    await holdDaemonLock(system.paths.stateDirectory);

    const status = await run(['daemon', 'status'], { system });
    const doctor = await run(['doctor'], { system });

    expect(status).toMatchObject({
      code: 3,
      result: { service: 'inactive', runState: 'unknown' },
    });
    expect(status.stderr).toContain(outsideHolder(system));
    expect(doctor.result?.parts).toContainEqual(
      matching.objectContaining({ kind: 'service', cause: 'service_unknown' }),
    );
  });

  it('daemon status without root reports the unit alone and names the command that sees more', async () => {
    const system = fakeSystem({ asRoot: false });
    system.installed = true;
    mkdirSync(system.paths.stateDirectory, { recursive: true });
    await holdDaemonLock(system.paths.stateDirectory);

    const status = await run(['daemon', 'status'], { system });

    expect(status).toMatchObject({
      code: 3,
      result: { service: 'inactive', runState: 'unknown' },
    });
    expect(status.stderr).toContain('Run `sudo stendar daemon status` to check.');
  });

  it('goes on after the step it names when a link is at the path of the lock', async () => {
    const system = installedSystem();
    const target = path.join(path.dirname(system.paths.stateDirectory), 'elsewhere');
    writeFileSync(target, 'kept');
    symlinkSync(target, lockFileOf(system));

    const refused = await run(['uninstall', '--system'], { system });
    expect(refused.stderr).toContain(
      `Remove ${lockFileOf(system)}, which is not a lock file that Stendar made, then run sudo stendar uninstall --system again`,
    );
    expect(readFileSync(target, 'utf8')).toBe('kept');
    rmSync(lockFileOf(system));

    expect((await run(['uninstall', '--system'], { system })).code).toBe(0);
  });
});

describe('sudo stendar daemon unlock', () => {
  it('names no process to end while another system command runs, because that command may hold the lock', async () => {
    const system = installedSystem();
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

  it('takes the lock after the passphrase, starts nothing when another process took it meanwhile, and gives that reason for the unlock and for the relock', async () => {
    const system = await lockedSystem();
    system.before = onLook(3, async () => {
      await holdDaemonLock(system.paths.stateDirectory);
    });

    const refused = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    expect(refused.code).toBe(2);
    expect(refused.result).toEqual({
      kind: 'system-unlock-failed',
      detail: outsideHolder(system),
      relocked: false,
      relockDetail: outsideHolder(system),
    });
    expect(refused.stderr).toContain(findHolder(system));
    expect(startCalls(system)).toEqual([]);
    expect(existsSync(credentialPath(system))).toBe(false);
  });

  it('refuses a piped passphrase and leaves the service locked', async () => {
    const system = await lockedSystem();

    const outcome = await run(['daemon', 'unlock'], { system });

    expect(outcome.result).toMatchObject({ code: 'UNLOCK_PASSPHRASE_REFUSED' });
    expect(system.steps).toEqual([]);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(existsSync(system.paths.lockMarkerPath)).toBe(true);
  });

  it.each(['inactive', 'activating', 'deactivating', 'reloading', 'active'])(
    'stops the service first and starts it with the passphrase while systemd reports %s and no daemon is locked or ready',
    async (state) => {
      const system = installedSystem();
      system.service = state;

      const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(outcome.result).toEqual({ kind: 'system-unlocked' });
      expect(system.steps).toEqual([
        { line: 'systemctl stop stendar.service', lock: 'free', credential: undefined },
        {
          line: 'systemctl reset-failed stendar.service',
          lock: 'held',
          credential: undefined,
        },
        { line: 'systemctl start stendar.service', lock: 'free', credential: fixturePassphrase },
      ]);
    },
  );

  it.each(['active', 'activating'])(
    'still unlocks a service that holds the lock marker while systemd reports %s',
    async (state) => {
      const system = await lockedSystem();
      system.service = state;

      const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(outcome.result).toEqual({ kind: 'system-unlocked' });
    },
  );

  it('says that a service which answers already runs, reads no passphrase and stops nothing', async () => {
    const system = installedSystem();
    await system.begin();

    const outcome = await run(['daemon', 'unlock'], { system });

    expect(outcome).toMatchObject({
      code: 0,
      result: { kind: 'system-already-running', locked: false },
    });
    expect(system.steps).toEqual([]);
  });

  it('refuses on an install that starts unattended', async () => {
    const system = await lockedSystem();
    sealUnlockKey(system);

    const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    expect(outcome.result).toEqual({ kind: 'system-daemon-unlock-refused', reason: 'unattended' });
    expect(system.steps).toEqual([]);
  });

  it('hands the typed passphrase to the started unit through the root-only credential, then removes it', async () => {
    const system = await lockedSystem();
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

  it('stops the service and takes the lock again to start it locked, without the credential, when the passphrase does not open custody', async () => {
    const system = await lockedSystem();
    const wrong = 'fixture-unlock-passphrase-wrong';
    system.starts = (credential) => (credential === undefined ? 'locked' : 'failed');

    const outcome = await run(['daemon', 'unlock'], { system, typed: [wrong] });

    expect(outcome.code).toBe(2);
    expect(outcome.result).toEqual({
      kind: 'system-unlock-failed',
      state: 'failed',
      detail: 'the service did not become ready, and systemd reports it as failed',
      relocked: true,
    });
    expect(`${JSON.stringify(outcome.result)}${outcome.stderr}`).not.toContain(wrong);
    expect(system.steps).toEqual([
      { line: 'systemctl stop stendar.service', lock: 'held', credential: undefined },
      { line: 'systemctl reset-failed stendar.service', lock: 'held', credential: undefined },
      { line: 'systemctl start stendar.service', lock: 'free', credential: wrong },
      { line: 'systemctl stop stendar.service', lock: 'free', credential: undefined },
      { line: 'systemctl reset-failed stendar.service', lock: 'held', credential: undefined },
      { line: 'systemctl start stendar.service', lock: 'free', credential: undefined },
    ]);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(existsSync(system.paths.lockMarkerPath)).toBe(true);
    expect(outcome.stderr).toContain('locked again');
  });

  it('reports why the unlock failed and why the service did not come back locked, each with its own reason', async () => {
    const system = await lockedSystem();
    system.starts = () => 'failed';
    let stops = 0;
    system.before = async (line) => {
      if (line !== 'systemctl stop stendar.service') return;
      stops += 1;
      if (stops === 2) await holdDaemonLock(system.paths.stateDirectory);
    };

    const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    const failed = 'the service did not become ready, and systemd reports it as failed';
    expect(outcome.code).toBe(2);
    expect(outcome.result).toEqual({
      kind: 'system-unlock-failed',
      state: 'failed',
      detail: failed,
      relocked: false,
      relockDetail: outsideHolder(system),
    });
    expect(outcome.stderr).toContain(
      `Stendar did not unlock (${failed}), and the service did not come back locked either (${outsideHolder(system)}).`,
    );
    expect(outcome.stderr).toContain(findHolder(system));
    expect(startCalls(system)).toHaveLength(1);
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
      const system = await prepared();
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
  options: {
    readonly daemon?: StandIn;
    readonly exitWaitMs?: number;
    readonly codesNotShown?: boolean;
    readonly afterCeremony?: (daemon: ChildProcess) => void;
  } = {},
) => {
  const daemon = standInDaemon(options.daemon);
  const { runtime, stderr } = systemSetupRuntime(system, daemon.spawnDaemon, options.exitWaitMs);
  const finished = Effect.runPromise(
    executeSystemSetup(
      runtime,
      (setupRuntime) =>
        Effect.gen(function* () {
          const spawnDaemon = setupRuntime.spawnSetupDaemon;
          if (spawnDaemon === undefined) return stopped(integrationExitCodes.protocolError);
          const { child, startup } = yield* spawnDaemon({
            env: {},
            stateDirectory: system.paths.stateDirectory,
            logDescriptor: process.stderr.fd,
            unlockPassphrase: Buffer.from(fixturePassphrase),
          });
          yield* startup;
          options.afterCeremony?.(child);
          return options.codesNotShown === true ? completedWithoutCodes(setupRuntime) : completed();
        }),
      { requested: 'passphrase', choose: Effect.succeed('passphrase') },
    ),
  );
  return { finished, stderr, children: daemon.children };
};

const runRecordPath = (system: FakeSystem): string =>
  path.join(system.paths.stateDirectory, 'daemon-process.json');

const serviceTurnedOn = (system: FakeSystem): string[] =>
  system.calls.filter(
    (call) => call.startsWith('systemctl enable') || call.startsWith('systemctl start'),
  );

describe('sudo stendar setup --system once the setup ceremony finishes', () => {
  it('stops the daemon that setup started, takes the lock to enable the service, starts it, and leaves the run record as the daemon wrote it', async () => {
    const system = installedSystem();
    let record: string | undefined;

    const setup = setUpSystem(system, {
      afterCeremony: () => {
        record = readFileSync(runRecordPath(system), 'utf8');
      },
    });

    expect(await setup.finished).toBe(integrationExitCodes.success);
    expect(setup.children.map(({ signalCode }) => signalCode)).toEqual(['SIGTERM']);
    expect(record).toContain('"version":"daemon-process.v2"');
    expect(readFileSync(runRecordPath(system), 'utf8')).toBe(record);
    expect(system.steps).toEqual([
      { line: 'systemctl enable stendar.service', lock: 'held', credential: undefined },
      {
        line: 'systemctl reset-failed stendar.service',
        lock: 'held',
        credential: undefined,
      },
      { line: 'systemctl start stendar.service', lock: 'free', credential: fixturePassphrase },
    ]);
    expect(existsSync(credentialPath(system))).toBe(false);
    expect(setup.stderr()).toContain(systemSetupFinishedMessage('passphrase'));
  });

  it('stops the daemon that setup started, enables and starts the service, and only then reports the exit and message of an enrollment that finished without showing its recovery codes', async () => {
    const system = installedSystem();

    const setup = setUpSystem(system, { codesNotShown: true });

    expect(await setup.finished).toBe(integrationExitCodes.rejection);
    expect(setup.children.map(({ signalCode }) => signalCode)).toEqual(['SIGTERM']);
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

    const setup = setUpSystem(system, { codesNotShown: true });

    await expect(setup.finished).rejects.toThrow(
      'Starting the Stendar service failed: systemctl is not responding',
    );
    expect(timesIn(setup.stderr(), codesNotShown)).toBe(1);
    expect(serviceTurnedOn(installed)).toEqual([]);
  });

  it('exits as a protocol error and says once each that the service did not become ready and that the recovery codes were never shown, when the service fails to start after an enrollment that never showed them', async () => {
    const system = installedSystem();
    system.starts = () => 'failed';

    const setup = setUpSystem(system, { codesNotShown: true });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(timesIn(setup.stderr(), codesNotShown)).toBe(1);
    expect(timesIn(setup.stderr(), 'the Stendar service did not become ready')).toBe(1);
  });

  it('neither enables nor starts the service, names the process and says how to stop it, when the daemon that setup started still runs after the stop wait', async () => {
    const system = installedSystem();

    const setup = setUpSystem(system, { daemon: { exits: 'on-sigkill' }, exitWaitMs: 200 });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    const [daemon] = setup.children;
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(daemon).toMatchObject({ exitCode: null, signalCode: null, killed: true });
    expect(setup.stderr()).toContain(
      `the daemon it started, process ${String(daemon?.pid)}, still ran 0.2 seconds after SIGTERM`,
    );
    expect(setup.stderr()).toContain(
      `stop it with sudo kill ${String(daemon?.pid)}, then run sudo stendar setup --system again`,
    );
  });

  it('neither enables nor starts the service while another daemon runs, and gives the command that finds it', async () => {
    const system = installedSystem();
    await holdDaemonLock(system.paths.stateDirectory);

    const setup = setUpSystem(system, {
      daemon: { takesLock: false, recordsItself: false },
      exitWaitMs: 200,
    });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(setup.stderr()).toContain(
      `Setup finished, but ${outsideHolder(system)}, so setup did not enable or start the service. ${findHolder(system)}, then run sudo stendar setup --system again.`,
    );
  });

  it('neither enables nor starts the service and says the start lock stayed, not that the daemon could not be stopped, when the start lock cannot be released after the daemon stopped', async () => {
    const system = installedSystem();
    const lock = composedDaemonStartLockPath(system.paths.stateDirectory);

    const setup = setUpSystem(system, {
      afterCeremony: (daemon) => {
        daemon.once('exit', () => {
          rmSync(lock);
          mkdirSync(lock);
        });
      },
    });

    expect(await setup.finished).toBe(integrationExitCodes.protocolError);
    expect(serviceTurnedOn(system)).toEqual([]);
    expect(setup.children.map(({ signalCode }) => signalCode)).toEqual(['SIGTERM']);
    expect(setup.stderr()).toContain(
      `The daemon that setup started no longer runs, but setup could not release the daemon start lock ${lock} (is a directory, not a regular file)`,
    );
    expect(setup.stderr()).toContain(
      'sudo stendar setup --system, sudo stendar install --system and sudo stendar uninstall --system refuse while that path is there. Remove it once no sudo stendar command runs. Then run sudo stendar setup --system again.',
    );
    expect(setup.stderr()).not.toContain('could not be stopped');
  });

  it.each([
    ['cannot be read', () => 'not a run record\n'],
    [
      'names another process that runs',
      (bystander: LockHolder) =>
        `${JSON.stringify({
          version: 'daemon-process.v2',
          boot: { kind: 'unknown' },
          pid: bystander.pid,
          startTimeTicks: readProcessStartTime(bystander.pid),
          startedAt: '2026-11-15T06:00:00.000Z',
          end: { kind: 'started' },
        })}\n`,
    ],
  ])(
    'stops the daemon it started, and nothing else, when the run record %s',
    async (_label, contentsFor) => {
      const system = installedSystem();
      const bystander = await holdDaemonLock(path.dirname(system.paths.stateDirectory));
      const contents = contentsFor(bystander);

      const setup = setUpSystem(system, {
        afterCeremony: () => {
          writeFileSync(runRecordPath(system), contents);
        },
      });

      expect(await setup.finished).toBe(integrationExitCodes.success);
      expect(setup.children.map(({ signalCode }) => signalCode)).toEqual(['SIGTERM']);
      expect(bystander.runs()).toBe(true);
      expect(serviceTurnedOn(system)).toHaveLength(2);
      expect(readFileSync(runRecordPath(system), 'utf8')).toBe(contents);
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
            recordCustody(system.paths.configDirectory);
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

  it.each(combinations)('unit $unit, lock $lock', { timeout: 60_000 }, async ({ unit, lock }) => {
    const system = fakeSystem();
    const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
    expect((await run(['install', '--system'], { system, release })).code).toBe(0);
    system.installed = true;
    units[unit]?.(system);
    await locks[lock]?.(system);
    system.service = system.stopsTo;
    const clear = noUnit.includes(unit) && lock === 'free';

    const status = await run(['daemon', 'status'], { system });
    const start = await run(['daemon', 'start'], { system });
    const stop = await run(['daemon', 'stop'], { system });
    const unlock = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });
    const startedBySystemCommands = startCalls(system).length;
    await system.halt();
    const install = await run(['install', '--system'], { system, release });
    const turnedOnBefore = serviceTurnedOn(system).length;
    const setup = setUpSystem(system, {
      daemon: { takesLock: lock === 'free', recordsItself: false },
      exitWaitMs: 200,
    });
    const setupCode = await setup.finished;
    const turnedOn = serviceTurnedOn(system).length - turnedOnBefore;
    await system.halt();
    const uninstall = await run(['uninstall', '--system'], { system });

    expect(start.code).toBe(clear ? 0 : 2);
    expect(unlock.code).toBe(clear ? 0 : 2);
    expect(startedBySystemCommands).toBe(clear ? 2 : 0);
    expect(stop.code).toBe(clear ? 0 : 3);
    expect(stop.result?.kind === 'system-stopped').toBe(clear);
    expect(install.code).toBe(clear ? 0 : 2);
    expect(setupCode).toBe(clear ? 0 : integrationExitCodes.protocolError);
    expect(turnedOn > 0).toBe(clear);
    expect(uninstall.code).toBe(clear ? 0 : 2);
    expect(existsSync(path.join(system.paths.programDirectory, 'current'))).toBe(!clear);
    if (clear) return;
    const wordsOf = (outcomes: readonly { readonly stderr: string }[]): string =>
      outcomes.map(({ stderr }) => stderr).join('');
    const told = wordsOf([status, stop, install, uninstall]) + setup.stderr();
    expect(told).not.toMatch(/stendar daemon start/u);
    expect(told + wordsOf([start, unlock])).not.toMatch(/nothing runs|service stopped/iu);
    const settling = unsettled.includes(unit);
    expect(status.code).toBe(settling ? 0 : 3);
  });

  it.each([
    { command: ['daemon', 'start'], look: 2, code: 2 },
    { command: ['daemon', 'stop'], look: 2, code: 3 },
    { command: ['install', '--system'], look: 2, code: 2 },
    { command: ['uninstall', '--system'], look: 2, code: 2 },
  ])(
    '$command holds the lock while it asks systemd, and refuses when the service became active meanwhile',
    async ({ command, look, code }) => {
      const system = fakeSystem();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      await run(['install', '--system'], { system, release });
      system.installed = true;
      const locks: ServiceStep['lock'][] = [];
      system.before = onLook(look, () => {
        locks.push(lockStateOf(system.paths.stateDirectory));
        system.service = 'active';
      });

      const refused = await run(command, { system, release });

      expect(locks).toEqual(['held']);
      expect(refused.code).toBe(code);
      expect(refused.stderr).toContain('systemd reports the Stendar service as active');
      expect(startCalls(system)).toEqual([]);
      expect(lockStateOf(system.paths.stateDirectory)).toBe('free');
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

const lossOfTheLock = {
  'the file of the daemon lock is replaced': {
    lose: async (system: FakeSystem) => {
      rmSync(lockFileOf(system));
      writeFileSync(lockFileOf(system), '', { mode: 0o600 });
    },
    reason: 'its file was removed or replaced',
  },
  'the process that holds the lock is killed': {
    lose: async (_system: FakeSystem, helper: number) => {
      const startTime = readProcessStartTime(helper);
      if (startTime === undefined) throw new Error('the lock helper does not run');
      signalProcess({ pid: helper, startTime }, 'SIGKILL');
      await vi.waitFor(() => {
        expect(readProcessStartTime(helper)).toBeUndefined();
      });
    },
    reason: 'the process that held it ended',
  },
} as const;

const lossRows = Object.entries(lossOfTheLock);

const notingItsHelpers = (system: FakeSystem) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-lock-helpers-'));
  roots.push(directory);
  const file = path.join(directory, 'helpers');
  const note = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(file)}, process.pid + '\\n');`;
  const host: SystemHost = {
    ...system.host,
    lockHelper: () => {
      const { command, args } = lockHelper();
      return {
        command,
        args: ['--import', `data:text/javascript,${encodeURIComponent(note)}`, ...args],
      };
    },
  };
  return {
    system: { ...system, host },
    latest: (): number => Number(readFileSync(file, 'utf8').trim().split('\n').at(-1)),
  };
};

const installationTree = (system: FakeSystem): string[] =>
  [
    system.paths.programDirectory,
    system.paths.launcherDirectory,
    system.paths.configDirectory,
    path.dirname(system.paths.unitPath),
  ].flatMap((directory) => treeSnapshot(directory).map((entry) => `${directory}: ${entry}`));

describe('a system service command that loses the daemon lock while it works', () => {
  it('daemon start gives the service no further directory once the lock is lost', async () => {
    const system = installedSystem();
    const given: string[] = [];
    const host: SystemHost = {
      ...system.host,
      chown: (entry) => {
        if (given.length === 0) {
          rmSync(lockFileOf(system));
          writeFileSync(lockFileOf(system), '', { mode: 0o600 });
        }
        given.push(entry);
      },
    };

    const failed = await run(['daemon', 'start'], { system: { ...system, host } });

    expect(failed.code).toBe(3);
    expect(given).toContain(system.paths.configDirectory);
    expect(given).not.toContain(system.paths.stateDirectory);
    expect(startCalls(system)).toEqual([]);
  });

  it.each(
    lossRows.flatMap(([loss, how]) =>
      (
        [
          ['install', 'getent group stendar-clients'],
          ['uninstall', 'systemctl disable stendar.service'],
        ] as const
      ).map(([command, during]) => ({ command, during, loss, how })),
    ),
  )(
    '$command --system stops before its next change when $loss, and goes on when it runs again',
    async ({ command, during, how }) => {
      const system = fakeSystem();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      await run(['install', '--system'], { system, release });
      system.installed = true;
      rmSync(path.join(system.paths.launcherDirectory, 'stendar'));
      const before = installationTree(system);
      const noting = notingItsHelpers(system);
      system.before = onFirst(during, () => how.lose(system, noting.latest()));

      const refused = await run([command, '--system'], { system: noting.system, release });

      expect(refused).toMatchObject({
        code: 2,
        result: { kind: `system-${command}-refused`, reason: 'daemon-lock-lost' },
      });
      expect(refused.stderr).toContain(
        `Stendar no longer holds the daemon lock ${lockFileOf(system)}, because ${how.reason}.`,
      );
      expect(refused.stderr).toContain(`Run sudo stendar ${command} --system again.`);
      expect(installationTree(system)).toEqual(before);
      expect((await run([command, '--system'], { system, release })).code).toBe(0);
    },
  );

  it.each(lossRows)(
    'uninstall --system keeps the program files that it has not removed yet when %s',
    async (_loss, how) => {
      const system = fakeSystem();
      const release = unpackedRelease(path.dirname(system.paths.programDirectory), 1);
      await run(['install', '--system'], { system, release });
      system.installed = true;
      const programFiles = treeSnapshot(system.paths.programDirectory);
      const commands = treeSnapshot(system.paths.launcherDirectory);
      const noting = notingItsHelpers(system);
      system.before = onFirst('systemctl daemon-reload', () => how.lose(system, noting.latest()));

      const refused = await run(['uninstall', '--system'], { system: noting.system });

      expect(refused.result).toEqual({
        kind: 'system-uninstall-refused',
        reason: 'daemon-lock-lost',
      });
      expect(existsSync(system.paths.unitPath)).toBe(false);
      expect(treeSnapshot(system.paths.programDirectory)).toEqual(programFiles);
      expect(treeSnapshot(system.paths.launcherDirectory)).toEqual(commands);
    },
  );

  it.each(lossRows)(
    'daemon stop says that a daemon may still run when %s while systemd is asked, and works when it runs again',
    async (_loss, how) => {
      const system = installedSystem();
      const noting = notingItsHelpers(system);
      system.before = onLook(2, () => how.lose(system, noting.latest()));

      const failed = await run(['daemon', 'stop'], { system: noting.system });

      expect(failed).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
      expect(failed.stderr).toContain(`${lockFileOf(system)} (${how.reason})`);
      expect((await run(['daemon', 'stop'], { system })).code).toBe(0);
    },
  );

  it.each(lossRows)(
    'daemon start does not ask systemd to start the service when %s',
    async (_loss, how) => {
      const system = installedSystem();
      const noting = notingItsHelpers(system);
      system.before = onFirst('systemctl reset-failed stendar.service', () =>
        how.lose(system, noting.latest()),
      );

      const failed = await run(['daemon', 'start'], { system: noting.system });

      expect(failed.code).toBe(3);
      expect(failed.stderr).toContain(
        `Stendar no longer holds the daemon lock ${lockFileOf(system)}, because ${how.reason}.`,
      );
      expect(startCalls(system)).toEqual([]);
    },
  );

  it.each(lossRows)(
    'daemon unlock does not start the service with the passphrase when %s, and takes the lock again to start it locked',
    async (_loss, how) => {
      const system = await lockedSystem();
      system.starts = (credential) => (credential === undefined ? 'locked' : 'ready');
      const noting = notingItsHelpers(system);
      system.before = onFirst('systemctl reset-failed stendar.service', () =>
        how.lose(system, noting.latest()),
      );

      const failed = await run(['daemon', 'unlock'], {
        system: noting.system,
        typed: [fixturePassphrase],
      });

      expect(failed.code).toBe(2);
      expect(failed.result).toEqual({
        kind: 'system-unlock-failed',
        detail: `Stendar no longer holds the daemon lock ${lockFileOf(system)}, because ${how.reason}.`,
        relocked: true,
      });
      expect(failed.stderr).not.toContain('passphrase may be wrong');
      expect(system.credentialsAtStart).toEqual([undefined]);
      expect(existsSync(credentialPath(system))).toBe(false);
    },
  );

  it.each(lossRows)(
    'setup --system does not start the service when %s after the ceremony',
    async (_loss, how) => {
      const system = installedSystem();
      const noting = notingItsHelpers(system);
      system.before = onFirst('systemctl enable stendar.service', () =>
        how.lose(system, noting.latest()),
      );

      const setup = setUpSystem(noting.system);

      await expect(setup.finished).rejects.toThrow(
        `Stendar no longer holds the daemon lock ${lockFileOf(system)}, because ${how.reason}.`,
      );
      expect(startCalls(system)).toEqual([]);
      expect(existsSync(credentialPath(system))).toBe(false);
    },
  );
});
