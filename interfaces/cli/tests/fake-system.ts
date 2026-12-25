import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import { readProcessStartTime } from '@stendar/client-protocol/installation';
import { Effect } from 'effect';
import { onTestFinished } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { prepareDaemonAdmission, type SpawnDaemon } from '../src/integration/daemon-launch.js';
import { occupiedCommandMessage } from '../src/integration/daemon-occupied.js';
import { integrationExitCodes, type IntegrationRuntime } from '../src/integration/execute.js';
import type { HostFacts } from '../src/integration/host-platform.js';
import { SystemComputer, type SystemTools } from '../src/integration/installation-changes.js';
import {
  resolveIntegrationRuntime,
  runIntegrationArgv,
  type ReleaseStamp,
  type SecretInputStream,
} from '../src/integration/index.js';
import {
  executeSystemSetup,
  type SetupRun,
  type SystemHost,
  type SystemPaths,
} from '../src/integration/system-install.js';
import { lockHelper } from './daemon-fixtures.js';
import { holdDaemonLock, type LockHolder } from './daemon-lock-holder.js';
import { promptedTerminal } from './passphrase-terminal-harness.js';
import { standInDaemon, type StandIn } from './stand-in-daemon.js';
import { releaseSourceAt, unpackedReleaseTree } from './unpacked-release.js';

const commit = '0123456789abcdef0123456789abcdef01234567';
export const serviceUid = 991;
export const serviceGid = 991;
const clientGid = 992;

export const unpackedRelease = (root: string, beta: number) => {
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

type StartResult = 'ready' | 'ready later' | 'locked' | 'failed';

export const systemctlFaults = ['refuses', 'is cut off', 'works but is cut off'] as const;

type SystemctlFault = (typeof systemctlFaults)[number];

const faultCodes: Readonly<Record<SystemctlFault, number>> = {
  refuses: 1,
  'is cut off': 127,
  'works but is cut off': 127,
};

export interface ServiceStep {
  readonly line: string;
  readonly lock: 'free' | 'held';
  readonly credential: string | undefined;
}

export interface FakeSystem {
  readonly host: SystemHost;
  readonly tools: SystemTools;
  readonly paths: SystemPaths;
  readonly calls: string[];
  readonly commands: { readonly line: string; readonly code: number }[];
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
  systemctl: (line: string) => SystemctlFault | undefined;
  starts: (credential: string | undefined) => StartResult;
}

const isActiveCall = 'systemctl is-active stendar.service';

export const testRunner = process.getuid?.() ?? 0;
const fakeRoot = testRunner + 1;
export const settleMilliseconds = 300;

export const lockStateOf = (stateDirectory: string): ServiceStep['lock'] => {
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

export const fakeSystem = (
  options: {
    readonly asRoot?: boolean;
    readonly arch?: string;
    readonly systemd?: number;
    readonly accounts?: boolean;
  } = {},
): FakeSystem => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-system-install-'));
  const servers: Server[] = [];
  const stopListening = async (): Promise<void> => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise((resolve) => {
            server.close(resolve);
          }),
      ),
    );
  };
  onTestFinished(async () => {
    clearImmediate(opening);
    await stopListening();
    rmSync(root, { recursive: true, force: true });
  });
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
  let opening: NodeJS.Immediate | undefined;
  const halt = async (): Promise<void> => {
    await serviceDaemon?.end();
    serviceDaemon = undefined;
    await stopListening();
    clearImmediate(opening);
    if (!['inactive', 'failed'].includes(system.service)) {
      rmSync(paths.runtimeDirectory, { recursive: true, force: true });
    }
    system.service = system.stopsTo;
  };
  const listen = async (): Promise<void> => {
    rmSync(paths.lockMarkerPath, { force: true });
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
  const startService = async (): Promise<void> => {
    const credential = credentialNow();
    const result =
      lockStateOf(paths.stateDirectory) === 'held' ? 'failed' : system.starts(credential);
    if (result === 'failed') {
      rmSync(paths.runtimeDirectory, { recursive: true, force: true });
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
    if (result === 'ready later') {
      opening = setImmediate(() => void listen());
      return;
    }
    await listen();
  };
  const answerTo: SystemTools['run'] = async (command, args, input) => {
    const line = [command, ...args].join(' ');
    await system.before(line);
    calls.push(line);
    const fault = line === isActiveCall ? undefined : system.systemctl(line);
    if (fault === 'refuses' || fault === 'is cut off') {
      return { code: faultCodes[fault], stdout: '' };
    }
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
  };
  const tools: SystemTools = {
    chown: (entry, uid, gid) => {
      owners.set(entry, [uid, gid]);
    },
    run: async (command, args, input) => {
      const line = [command, ...args].join(' ');
      const outcome = await answerTo(command, args, input);
      const fault = line === isActiveCall ? undefined : system.systemctl(line);
      const code = fault === undefined ? outcome.code : faultCodes[fault];
      system.commands.push({ line, code });
      return { ...outcome, code };
    },
  };
  const system: FakeSystem = {
    tools,
    paths,
    calls,
    commands: [],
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
    systemctl: () => undefined,
    starts: () => 'ready',
    host: {
      systemdRuns: () => system.systemdRuns,
      installed: () => system.installed,
      uid: () => (options.asRoot === false ? fakeRoot + 1 : fakeRoot),
      superuser: fakeRoot,
      arch: options.arch ?? 'x64',
      glibc: true,
      paths,

      lockHelper,
      settleMilliseconds,
      computer: new SystemComputer(tools),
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

export const run = async (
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

export const lockFileOf = (system: FakeSystem): string =>
  path.join(system.paths.stateDirectory, 'occupancy.sqlite');

export const installedSystem = (): FakeSystem => {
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

export const lockedSystem = async (): Promise<FakeSystem> => {
  const system = installedSystem();
  system.starts = () => 'locked';
  await system.begin();
  system.starts = () => 'ready';
  return system;
};

export const leaveLockMarker = ({ paths }: FakeSystem): void => {
  mkdirSync(paths.runtimeDirectory, { recursive: true, mode: 0o750 });
  writeFileSync(paths.lockMarkerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
};

export const leavesItsMarker = (system: FakeSystem): FakeSystem => {
  system.before = (line) => {
    if (line === 'systemctl reset-failed stendar.service') leaveLockMarker(system);
  };
  return system;
};

export const startCalls = (system: FakeSystem): string[] =>
  system.calls.filter((call) => /^systemctl (?:re)?start/u.test(call));

export const onLook = (look: number, change: () => Promise<void> | void): FakeSystem['before'] => {
  let looks = 0;
  return async (line) => {
    if (line !== 'systemctl is-active stendar.service') return;
    looks += 1;
    if (looks === look) await change();
  };
};

export const onFirst = (
  command: string,
  change: () => Promise<void> | void,
): FakeSystem['before'] => {
  let changed = false;
  return async (line) => {
    if (changed || line !== command) return;
    changed = true;
    await change();
  };
};

export const credentialPath = (system: FakeSystem): string =>
  path.join(system.paths.credentialDirectory, 'stendar.unlock-passphrase');

export const fixturePassphrase = 'fixture-unlock-passphrase-correct';

export const systemSetupRuntime = (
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

export const stopped = (exitCode: number): SetupRun => ({ kind: 'stopped', exitCode });

export const completed = (): SetupRun => ({
  kind: 'completed',
  finish: () => integrationExitCodes.success,
  beforeFailure: () => undefined,
});

export const codesNotShown = 'Enrollment completed, but its recovery codes were never shown.';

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

const admittedByDaemon = JSON.stringify({
  version: 'enrollment-admission.v1',
  kind: 'admitted',
  attemptId: 'attempt-1',
});

export const timesIn = (text: string, part: string): number => text.split(part).length - 1;

export const setUpSystem = (
  system: FakeSystem,
  options: {
    readonly daemon?: StandIn;
    readonly exitWaitMs?: number;
    readonly codesNotShown?: boolean;
    readonly afterCeremony?: (daemon: ChildProcess) => unknown;
  } = {},
) => {
  const daemon = standInDaemon({ admission: admittedByDaemon, ...options.daemon });
  const { runtime, stderr } = systemSetupRuntime(system, daemon.spawnDaemon, options.exitWaitMs);
  const finished = Effect.runPromise(
    executeSystemSetup(
      runtime,
      (setupRuntime) =>
        Effect.gen(function* () {
          const { admission, child } = yield* prepareDaemonAdmission({
            hold: setupRuntime.holdSetupDaemon,
            prepareLaunch: setupRuntime.prepareSetupLaunch,
            recordRelease: () => undefined,
            platform: 'linux',
            env: {
              STENDAR_LOCAL_RUNTIME_CONFIG_DIR: system.paths.configDirectory,
              STENDAR_LOCAL_RUNTIME_STATE_DIR: system.paths.stateDirectory,
            },
            readUnlockPassphrase: Effect.sync(() => ({
              kind: 'unlock' as const,
              bytes: Buffer.from(fixturePassphrase),
            })),
            publicKey: new Uint8Array(32),
            dependencies: { spawnDaemon: setupRuntime.spawnSetupDaemon ?? daemon.spawnDaemon },
          });
          if (admission.kind === 'occupied') {
            setupRuntime.stderr.write(
              `${occupiedCommandMessage({
                answer: admission,
                command: 'setup',
                again: 'run setup again',
                platform: 'linux',
              })}\n`,
            );
          }
          if (admission.kind !== 'admitted' || child === undefined) {
            return stopped(integrationExitCodes.connectionFailure);
          }
          yield* Effect.promise(async () => options.afterCeremony?.(child));
          return options.codesNotShown === true ? completedWithoutCodes(setupRuntime) : completed();
        }),
      { requested: 'passphrase', choose: Effect.succeed('passphrase') },
    ),
  );
  return { finished, stderr, children: daemon.children };
};
