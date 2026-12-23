import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { EventEmitter, once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, Socket, type Server } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  daemonStartupFailureByteLimit,
  daemonStartupFailureFrame,
  daemonStartupFailureReasons,
  type DaemonStartupFailureReason,
  enrollmentAdmissionResponseTimeoutMilliseconds,
  readDaemonRunRecord,
  readHostBootIdentity,
  readProcessStartTime,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { internalProgramLaunchIn, ReleaseFilesMissing } from '../src/release/internal-program.js';
import {
  startCollectingStartupFailure,
  prepareDaemonAdmission,
  spawnEnrollmentDaemonAs,
  startRecordedDaemon,
  stopRecordedDaemon,
  type SpawnedDaemon,
  type StopDaemonDependencies,
} from '../src/integration/daemon-launch.js';
import { requireLane } from '../../../tests/applicability.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { matching } from '../../../tests/matchers.js';
import { processStat } from '@stendar/control/resources/process-signal';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
import { UserInstallation, type ObserveListener } from '../src/integration/daemon-presence.js';
import { attemptComposedDaemonStartLock } from '../src/integration/child-env.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { whileStartLockHeld } from './start-lock.js';
import { refusedWithoutAPrompt } from './settled-refusals.ts';

const roots: string[] = [];

const childOnceExecuted = async (parentPid: number | undefined): Promise<number> => {
  if (parentPid === undefined) throw new Error('the parent shell did not start');
  const executed = (): number | undefined => {
    const command = readFileSync(`/proc/${String(parentPid)}/cmdline`, 'utf8');
    const children = readFileSync(
      `/proc/${String(parentPid)}/task/${String(parentPid)}/children`,
      'utf8',
    )
      .trim()
      .split(' ')
      .filter((child) => child !== '');
    const [child] = children;
    if (!command.startsWith('sleep\0') || children.length !== 1 || child === undefined)
      return undefined;
    return readFileSync(`/proc/${child}/cmdline`, 'utf8').startsWith('sleep\0')
      ? Number(child)
      : undefined;
  };
  await expect.poll(executed, { timeout: 10_000, interval: 5 }).toBeDefined();
  const pid = executed();
  if (pid === undefined) throw new Error('the parent shell has no child after its exec');
  return pid;
};

const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';
const laterBoot = '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3';

const unwritableRunRecord = (): void => {
  throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
};

const linuxHost = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
  processStartTime: (pid) => (pid === 4321 ? '100' : undefined),
  ...overrides,
});

const wslHost = (table: string): HostFacts =>
  linuxHost({
    kernelRelease: () => '5.15.167.4-microsoft-standard-WSL2',
    mountTable: () => table,
  });

const plan9Drive = (mountPoint: string): string =>
  `C:\\134 ${mountPoint} 9p rw,noatime,aname=drvfs;path=C:\\134;uid=1000;gid=1000 0 0`;

const state = async (startTimeTicks: string, end: unknown = { kind: 'started' }) => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-curated-daemon-'));
  roots.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, 'daemon-process.json'),
    `${JSON.stringify({
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: recordedBoot },
      pid: 4321,
      startTimeTicks,
      startedAt: '2026-09-26T12:00:00.000Z',
      end,
    })}\n`,
  );
  return root;
};

const installationEnv = (root: string): NodeJS.ProcessEnv => ({
  HOME: root,
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
  STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
});

const enrolledEnv = (root: string): NodeJS.ProcessEnv => {
  writeEnrollmentClient(join(root, 'config'), {
    version: 'enrollment-client.v1',
    attemptId: 'enr_curated_daemon',
    receipt: { kind: 'enrolled' },
  });
  return installationEnv(root);
};

const unlockPassphraseText = 'curated-daemon-unlock-passphrase';

const unlocked = Effect.sync(() => ({
  kind: 'unlock' as const,
  bytes: Buffer.from(unlockPassphraseText),
}));

const custodyRecordPath = (root: string): string => join(root, 'config', 'custody.json');

const installationAt = (root: string): UserInstallation => {
  const installation = UserInstallation.of({
    profile: 'same-user',
    stateDirectory: root,
    socketPath: join(root, 'daemon.sock'),
  });
  if (installation === undefined) throw new Error('the test installation belongs to this user');
  return installation;
};

const noListener: ObserveListener = async () => ({ kind: 'absent' });

const answeringListener: ObserveListener = async () => ({ kind: 'answers' });

const launchedChild = (): ChildProcess => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn((signal: NodeJS.Signals) => {
      setImmediate(() => {
        Object.assign(child, { signalCode: signal });
        child.emit('exit', null, signal);
      });
      return true;
    }),
  });
  return child as unknown as ChildProcess;
};

type AfterSigkill =
  | { readonly kind: 'exits'; readonly afterMs: number }
  | { readonly kind: 'never' };

const childIgnoringSigterm = (afterSigkill: AfterSigkill): ChildProcess => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn((signal: NodeJS.Signals) => {
      if (signal === 'SIGKILL' && afterSigkill.kind === 'exits') {
        setTimeout(() => {
          Object.assign(child, { signalCode: 'SIGKILL' });
          child.emit('exit', null, 'SIGKILL');
        }, afterSigkill.afterMs);
      }
      return true;
    }),
  });
  return child as unknown as ChildProcess;
};

const afterSigkillCases = [
  ['exits five seconds after SIGKILL', { kind: 'exits', afterMs: 5_000 }, 5_000],
  ['never exits after SIGKILL', { kind: 'never' }, 10_000],
] as const;

const sentSignals = (child: ChildProcess): readonly NodeJS.Signals[] =>
  vi.mocked(child.kill).mock.calls.map(([signal]) => signal as NodeJS.Signals);

const concurrentStart = async (root: string) => {
  const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));
  const result = await Effect.runPromise(
    startRecordedDaemon({
      readUnlockPassphrase: unlocked,
      platform: 'linux',
      env: enrolledEnv(root),
      host: linuxHost(),
      dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(false) },
    }),
  );
  return { result, spawned: spawnDaemon.mock.calls.length };
};

const startLockAfterStop = async (stateDirectory: string): Promise<'free' | 'held'> => {
  const attempt = await attemptComposedDaemonStartLock(stateDirectory);
  if (attempt.kind === 'busy') return 'held';
  if (attempt.kind !== 'held') throw new Error(attempt.detail);
  await attempt.lock.release();
  return 'free';
};

const observeStop = async <A>(input: {
  readonly root: string;
  readonly child: ChildProcess;
  readonly resultDueAfterSigkillMs: number;
  readonly launch: () => Promise<A>;
}) => {
  const stateDirectory = join(input.root, 'state');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let reported = false;
  const pending = input.launch().finally(() => {
    reported = true;
  });
  const untilTimerPendingAfter = async (signal: NodeJS.Signals): Promise<void> => {
    const deadline = Date.now() + 2_000;
    while (!(sentSignals(input.child).includes(signal) && vi.getTimerCount() > 0)) {
      if (reported || Date.now() > deadline) {
        throw new Error(`no timer was pending after ${signal} before the launch reported`);
      }
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
  };
  await untilTimerPendingAfter('SIGTERM');
  await vi.advanceTimersByTimeAsync(10_000);
  await untilTimerPendingAfter('SIGKILL');
  await vi.advanceTimersByTimeAsync(input.resultDueAfterSigkillMs - 1);
  const concurrentStartDuringStop = await concurrentStart(input.root);
  const recordDuringStop = readDaemonRunRecord(stateDirectory);
  const reportedDuringStop = reported;
  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;
  return {
    concurrentStartDuringStop,
    recordDuringStop,
    reportedDuringStop,
    signals: sentSignals(input.child),
    result,
    recordAfterStop: readDaemonRunRecord(stateDirectory),
    startLockAfterStop: await startLockAfterStop(stateDirectory),
  };
};

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const realChildren: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(
    realChildren.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }),
  );
});

const daemonLikeChild = async (input: {
  readonly onSigterm: 'ignore' | 'exit';
  readonly admission?: 'malformed';
}): Promise<{ readonly child: ChildProcess; readonly sigtermReceived: Promise<void> }> => {
  const script = [
    "process.on('SIGTERM', () => {",
    "  process.stdout.write('sigterm\\n');",
    input.onSigterm === 'exit' ? '  setTimeout(() => process.exit(0), 50);' : '',
    '});',
    input.admission === 'malformed'
      ? "const admission = new (require('node:net').Socket)({ fd: 3, readable: true, writable: true }); admission.once('data', () => admission.write('not-json\\n'));"
      : '',
    "process.stdout.write('ready\\n');",
    'setInterval(() => undefined, 1000);',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    stdio:
      input.admission === undefined
        ? ['ignore', 'pipe', 'ignore']
        : ['ignore', 'pipe', 'ignore', 'pipe'],
  });
  realChildren.push(child);
  let output = '';
  const stdout = new EventEmitter();
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    stdout.emit('data');
  });
  const printed = (line: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const detach = (): void => {
        stdout.off('data', check);
        child.off('exit', onExit);
      };
      const check = (): void => {
        if (!output.split('\n').includes(line)) return;
        detach();
        resolve();
      };
      const onExit = (): void => {
        detach();
        reject(new Error(`child exited before printing ${line}`));
      };
      stdout.on('data', check);
      child.once('exit', onExit);
      check();
    });
  const sigtermReceived = printed('sigterm');
  sigtermReceived.catch(() => undefined);
  await printed('ready');
  return { child, sigtermReceived };
};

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
});

const admissionChannel = async (
  root: string,
  onRequest: (peer: Socket, client: Socket) => void,
): Promise<Socket> => {
  const socketPath = join(root, 'admission.sock');
  const client = new Socket();
  const server = createServer((peer) => {
    peer.on('error', () => undefined);
    peer.once('data', () => onRequest(peer, client));
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
  client.on('error', () => undefined);
  await new Promise<void>((resolve) => {
    client.connect(socketPath, resolve);
  });
  return client;
};

const admissionDescriptor = (root: string, answer: string | undefined): Promise<Socket> =>
  admissionChannel(root, (peer) => {
    if (answer !== undefined) peer.write(`${answer}\n`);
  });

const blockRunRecord = (stateDirectory: string): void => {
  rmSync(join(stateDirectory, 'daemon-process.json'), { force: true });
  mkdirSync(join(stateDirectory, 'daemon-process.json', 'occupied'), { recursive: true });
};

const spawningOntoBlockedRecord = (root: string, child: ChildProcess) => () =>
  Effect.sync(() => {
    blockRunRecord(join(root, 'state'));
    return startCollectingStartupFailure(child);
  });

const setupChild = (descriptor: Socket): ChildProcess =>
  Object.assign(launchedChild(), { stdio: [null, null, null, descriptor] });

const startupFailureSlot = 5;

const exitingDaemon = (handoff: Buffer | undefined): SpawnedDaemon => {
  const script = [
    "const { writeSync } = require('node:fs');",
    handoff === undefined
      ? ''
      : `writeSync(${String(startupFailureSlot)}, Buffer.from(${JSON.stringify(handoff.toString('base64'))}, 'base64'));`,
    'setTimeout(() => process.exit(1), 100);',
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });
  realChildren.push(child);
  return startCollectingStartupFailure(child);
};

const anyProcessHost = (): HostFacts => linuxHost({ processStartTime: () => '100' });

const answeringSetupChild = async (handedOff: DaemonStartupFailureReason) => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-setup-exit-after-admission-'));
  roots.push(root);
  const stdio: unknown[] = [];
  const child = Object.assign(launchedChild(), { stdio });
  stdio[3] = await admissionDescriptor(
    root,
    JSON.stringify({
      version: 'enrollment-admission.v1',
      kind: 'admitted',
      attemptId: 'attempt-1',
    }),
  );
  const handoff = new PassThrough();
  child.once('exit', () => {
    handoff.end(daemonStartupFailureFrame(handedOff));
  });
  stdio[startupFailureSlot] = handoff;
  return { root, child };
};

const listenOn = async (socketPath: string): Promise<void> => {
  await mkdir(dirname(socketPath), { recursive: true });
  const server = createServer((socket) => {
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
};

const missingNodeHarness = fileURLToPath(new URL('./missing-node-harness.ts', import.meta.url));
const daemonDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));

const runCliWithoutNodeExecutable = async (argv: readonly string[], stdin: string) => {
  const unlocking = [...argv, '--unlock-secret-fd', '3', '--automation'];
  const root = await mkdtemp(join(tmpdir(), 'stendar-curated-missing-node-'));
  roots.push(root);
  const state = join(root, 'state');
  await Promise.all(
    ['config', 'state', 'home', 'tmp'].map((name) => mkdir(join(root, name), { mode: 0o700 })),
  );
  if (argv[0] === 'daemon') enrolledEnv(root);
  const cli = spawn(process.execPath, ['--import', 'tsx', missingNodeHarness], {
    cwd: daemonDirectory,
    env: {
      PATH: process.env.PATH,
      HOME: join(root, 'home'),
      TMPDIR: join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: join(state, 'protected-secrets.enc.json'),
      STENDAR_INTEGRATION_ARGV: JSON.stringify(unlocking),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  let stdout = '';
  let stderr = '';
  cli.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  cli.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  cli.stdin.end(stdin);
  const unlock = cli.stdio[3];
  if (unlock === null || unlock === undefined || !('end' in unlock)) {
    throw new Error('the CLI child has no unlock descriptor');
  }
  unlock.on('error', () => undefined);
  unlock.end(unlockPassphraseText);
  const ended = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      cli.once('error', reject);
      cli.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { ...ended, stdout, stderr };
};

describe('curated daemon lifecycle', () => {
  it('sends no signal and reports not-running for a recorded process ID that another process now holds', async () => {
    const root = await state('100');
    const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => '101',
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
      }),
    );

    expect(result).toEqual({ kind: 'not-running' });
    expect(signal).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
  });

  it('sends no signal and reports not-running for a daemon recorded under an earlier boot whose process ID and start ticks match again', async () => {
    const root = await state('100');
    const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: laterBoot }),
          processStartTime: () => '100',
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
      }),
    );

    expect(result).toEqual({ kind: 'not-running' });
    expect(signal).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
  });

  it('sends SIGTERM to the recorded daemon when the host boot ID cannot be read and the process identity matches', async () => {
    const root = await state('100');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'unknown' }),
          processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
      }),
    );

    expect(result).toEqual({ kind: 'stopped', pid: 4321 });
    expect(signal).toHaveBeenCalledWith({ pid: 4321, startTime: '100' }, 'SIGTERM');
  });

  it.each([{ kind: 'stopped' }, { kind: 'failed_to_start', reason: 'untyped' }])(
    'stops a daemon that still runs although its run record says that it ended as $kind, and keeps that record',
    async (end) => {
      const root = await state('100', end);
      const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
      const signal = vi.fn<StopDaemonDependencies['signal']>();

      const result = await Effect.runPromise(
        stopRecordedDaemon({
          installation: installationAt(root),
          host: {
            bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
            processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
          },

          dependencies: {
            signal,
            sleep: () => Effect.void,
          },
        }),
      );

      expect(result).toEqual({ kind: 'stopped', pid: 4321 });
      expect(signal).toHaveBeenCalledExactlyOnceWith({ pid: 4321, startTime: '100' }, 'SIGTERM');
      expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
    },
  );

  it('sends SIGTERM once to the recorded daemon and records that it stopped', async () => {
    const root = await state('100');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
      }),
    );

    expect(result).toEqual({ kind: 'stopped', pid: 4321 });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledWith({ pid: 4321, startTime: '100' }, 'SIGTERM');
    expect(readDaemonRunRecord(root)).toEqual({
      kind: 'present',
      record: {
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: recordedBoot },
        pid: 4321,
        startTimeTicks: '100',
        startedAt: '2026-09-26T12:00:00.000Z',
        end: { kind: 'stopped' },
      },
    });
  });

  it('claims no exit and records no stop while the process that it signalled still holds the lock', async () => {
    const root = await state('100');
    const holder = await holdDaemonLock(root);
    const recordPath = join(root, 'daemon-process.json');
    const written = (await readFile(recordPath, 'utf8')).replace('4321', String(holder.pid));
    await writeFile(recordPath, written);
    const signal = vi.fn<StopDaemonDependencies['signal']>();
    const stopWhere = (startTimeAfterSignal: () => string | undefined) =>
      Effect.runPromise(
        stopRecordedDaemon({
          installation: installationAt(root),
          host: {
            bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
            processStartTime: () =>
              signal.mock.calls.length === 0 ? '100' : startTimeAfterSignal(),
          },
          waitMilliseconds: 60,
          dependencies: { signal },
        }),
      );

    const unlisted = await stopWhere(() => undefined);
    signal.mockClear();
    const unreadable = await stopWhere(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(unlisted).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'lock-held', holders: { processes: [holder.pid] } },
    });
    expect(unreadable).toEqual({ kind: 'exit-timeout', pid: holder.pid });
    expect(await readFile(recordPath, 'utf8')).toBe(written);
  });

  it('reports stopped when the recorded process ID is taken by a new process while stop waits, and signals only the recorded daemon', async () => {
    const root = await state('100');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
        waitMilliseconds: 5_000,
      }),
    );

    expect(result).toEqual({ kind: 'stopped', pid: 4321 });
    expect(signal).toHaveBeenCalledTimes(1);
    expect(signal).toHaveBeenCalledWith({ pid: 4321, startTime: '100' }, 'SIGTERM');
  });

  it('reports stopped and records it when the recorded daemon exits on SIGTERM but stays an unreaped zombie', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the recorded daemon is a Linux process whose state stop reads from /proc',
    });
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-zombie-'));
    roots.push(root);
    const parent = spawn('/bin/sh', ['-c', 'sleep 300 & exec sleep 300'], {
      stdio: 'ignore',
    });
    try {
      const pid = await childOnceExecuted(parent.pid);
      const startTimeTicks = readProcessStartTime(pid);
      if (startTimeTicks === undefined) throw new Error('the recorded daemon has no start time');
      const recorded = {
        version: 'daemon-process.v1',
        boot: readHostBootIdentity(),
        pid,
        startTimeTicks,
        startedAt: '2026-09-26T12:00:00.000Z',
      };
      await writeFile(
        join(root, 'daemon-process.json'),
        `${JSON.stringify({ ...recorded, end: { kind: 'started' } })}\n`,
      );

      const result = await Effect.runPromise(
        stopRecordedDaemon({
          installation: installationAt(root),
          host: defaultHostFacts,
          waitMilliseconds: 5_000,
        }),
      );

      expect(processStat(pid)?.state).toBe('Z');
      expect(result).toEqual({ kind: 'stopped', pid });
      expect(readDaemonRunRecord(root)).toEqual({
        kind: 'present',
        record: { ...recorded, end: { kind: 'stopped' } },
      });
    } finally {
      parent.kill('SIGKILL');
    }
  }, 15_000);

  it('keeps the run record that another launch wrote while stop waited for the recorded daemon to exit', async () => {
    const root = await state('100');
    const replacement = `${JSON.stringify({
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: recordedBoot },
      pid: 5555,
      startTimeTicks: '200',
      startedAt: '2026-09-26T12:05:00.000Z',
      end: { kind: 'started' },
    })}\n`;
    let replaced = false;

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => (replaced ? '101' : '100'),
        },

        dependencies: {
          signal: vi.fn<StopDaemonDependencies['signal']>(),
          sleep: () =>
            Effect.promise(async () => {
              await writeFile(join(root, 'daemon-process.json'), replacement);
              replaced = true;
            }),
        },
      }),
    );

    expect(result).toEqual({ kind: 'stopped', pid: 4321 });
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(replacement);
  });

  it('reports unavailable after stopping the recorded daemon when the stopped record cannot be written', async () => {
    const root = await state('100');
    const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
          writeRunRecord: unwritableRunRecord,
        },
      }),
    );

    expect(result).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
    expect(signal).toHaveBeenCalledWith({ pid: 4321, startTime: '100' }, 'SIGTERM');
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
  });

  it('sends no signal and reports unavailable while a daemon start holds the start lock', async () => {
    const root = await state('100');
    const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const result = await whileStartLockHeld(root, () =>
      Effect.runPromise(
        stopRecordedDaemon({
          installation: installationAt(root),
          host: {
            bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
            processStartTime: () => '100',
          },

          dependencies: {
            signal,
            sleep: () => Effect.void,
          },
        }),
      ),
    );

    expect(result).toEqual({
      kind: 'unavailable',
      detail: 'another daemon start is in progress',
    });
    expect(signal).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
  });

  it('reports the start lock as unavailable with its parse error and sends no signal, instead of reporting a start in progress, when the start lock file is not valid JSON', async () => {
    const root = await state('100');
    await writeFile(join(root, 'composed-daemon-start.lock'), 'not-json');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const stopped = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => '100',
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
        },
      }),
    );

    expect(stopped).toEqual({
      kind: 'start-lock-unavailable',
      detail: matching.stringContaining('is not valid JSON'),
    });
    expect(signal).not.toHaveBeenCalled();
  });

  it('releases the start lock after stopping the recorded daemon even when the stopped record cannot be written', async () => {
    const root = await state('100');
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(root),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => (signal.mock.calls.length === 0 ? '100' : '101'),
        },

        dependencies: {
          signal,
          sleep: () => Effect.void,
          writeRunRecord: unwritableRunRecord,
        },
      }),
    );

    const reacquired = await attemptComposedDaemonStartLock(root, { isProcessAlive: () => true });

    expect(reacquired.kind).toBe('held');
    if (reacquired.kind === 'held') await reacquired.lock.release();
  });

  it('refuses to start before setup without reading the unlock passphrase, spawning, or writing a run record', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-before-setup-'));
    roots.push(root);
    const readUnlockPassphrase = vi.fn(() => ({ kind: 'unlock' as const, bytes: Buffer.alloc(1) }));
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: Effect.sync(readUnlockPassphrase),
        platform: 'linux',
        env: installationEnv(root),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(result).toEqual({
      kind: 'not-set-up',
      reason: 'no_enrollment_receipt',
      recordPath: join(root, 'config', 'enrollment-receipt.json'),
    });
    expect(readUnlockPassphrase).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('terminates a child that never becomes reachable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-'));
    roots.push(root);
    const child = launchedChild();

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'start-failed',
      reason: 'readiness_timeout',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reports a daemon that never becomes reachable only after the daemon it spawned has exited on SIGTERM, without a SIGKILL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-graceful-'));
    roots.push(root);
    const { child } = await daemonLikeChild({ onSigterm: 'exit' });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost({ processStartTime: readProcessStartTime }),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'start-failed',
      reason: 'readiness_timeout',
    });
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({
      exitCode: 0,
      signalCode: null,
    });
  });

  it.each([
    [
      'never becomes reachable',
      readProcessStartTime,
      { kind: 'start-failed', reason: 'readiness_timeout' },
    ],
    [
      'has no readable process identity',
      () => undefined,
      { kind: 'unavailable', detail: 'daemon process identity is unavailable' },
    ],
  ] as const)(
    'gives a spawned daemon that %s ten seconds after SIGTERM, then kills it with SIGKILL before start reports it',
    async (_failure, processStartTime, expected) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-escalate-'));
      roots.push(root);
      const { child, sigtermReceived } = await daemonLikeChild({ onSigterm: 'ignore' });
      const kill = vi.spyOn(child, 'kill');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const pending = Effect.runPromise(
        startRecordedDaemon({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: enrolledEnv(root),
          host: linuxHost({ processStartTime }),
          dependencies: {
            spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
            waitForReady: () => Effect.succeed(false),
          },
        }),
      );
      await sigtermReceived;
      await vi.advanceTimersByTimeAsync(9_999);
      const signalsBeforeBound = kill.mock.calls.map(([signal]) => signal);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;

      expect(signalsBeforeBound).toEqual(['SIGTERM']);
      expect(result).toEqual(expected);
      expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(child.signalCode).toBe('SIGKILL');
    },
  );

  it.each(afterSigkillCases)(
    'holds the start lock and records no failed_to_start until it has stopped a never-reachable daemon that ignores SIGTERM and %s',
    async (_afterSigkill, afterSigkill, resultDueAfterSigkillMs) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-stop-wait-'));
      roots.push(root);
      const child = childIgnoringSigterm(afterSigkill);

      const observed = await observeStop({
        root,
        child,
        resultDueAfterSigkillMs,
        launch: () =>
          Effect.runPromise(
            startRecordedDaemon({
              readUnlockPassphrase: unlocked,
              platform: 'linux',
              env: enrolledEnv(root),
              host: linuxHost(),
              dependencies: {
                spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
                waitForReady: () => Effect.succeed(false),
              },
            }),
          ),
      });

      expect(observed).toEqual({
        concurrentStartDuringStop: {
          result: { kind: 'start-failed', reason: 'start_in_progress' },
          spawned: 0,
        },
        recordDuringStop: {
          kind: 'present',
          record: matching.objectContaining({ pid: 4321, end: { kind: 'started' } }),
        },
        reportedDuringStop: false,
        signals: ['SIGTERM', 'SIGKILL'],
        result: { kind: 'start-failed', reason: 'readiness_timeout' },
        recordAfterStop: {
          kind: 'present',
          record: matching.objectContaining({
            pid: 4321,
            end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
          }),
        },
        startLockAfterStop: 'free',
      });
    },
  );

  it('records failed_to_start with the readiness_timeout reason for a child that never becomes reachable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-record-'));
    roots.push(root);

    await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(launchedChild())),
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        boot: { kind: 'known', id: recordedBoot },
        pid: 4321,
        startTimeTicks: '100',
        end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
      },
    });
  });

  it('replaces the previous run record with a started record when the daemon becomes reachable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-ready-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(
      join(root, 'state', 'daemon-process.json'),
      `${JSON.stringify({
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3' },
        pid: 77,
        startTimeTicks: '5',
        startedAt: '2026-09-26T12:00:00.000Z',
        end: { kind: 'failed_to_start', reason: 'untyped' },
      })}\n`,
    );

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(launchedChild())),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toEqual({ kind: 'started', pid: 4321 });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        boot: { kind: 'known', id: recordedBoot },
        pid: 4321,
        startTimeTicks: '100',
        end: { kind: 'started' },
      },
    });
  });

  it('starts an unlocked daemon without the marker that a killed locked one left, so that nothing calls it locked', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-marker-'));
    roots.push(root);
    const marker = join(root, 'state', 'ipc', 'runtime-locked');
    await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
    await writeFile(marker, '', { mode: 0o600 });
    const markerAtSpawn: boolean[] = [];

    await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () =>
            Effect.sync(() => {
              markerAtSpawn.push(existsSync(marker));
              return startCollectingStartupFailure(launchedChild());
            }),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(markerAtSpawn).toEqual([false]);
  });

  it('starts the daemon and records an unknown boot identity when the host boot ID cannot be read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-boot-'));
    roots.push(root);

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost({ bootIdentity: () => ({ kind: 'unknown' }) }),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(launchedChild())),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toEqual({ kind: 'started', pid: 4321 });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { boot: { kind: 'unknown' }, end: { kind: 'started' } },
    });
  });

  it('reads the unlock passphrase only when it spawns, hands the spawned daemon those bytes, and wipes its own copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-unlock-'));
    roots.push(root);
    const read = Buffer.from(unlockPassphraseText);
    const handed: string[] = [];

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: Effect.succeed({ kind: 'unlock', bytes: read }),
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: (input) => {
            handed.push(input.unlockPassphrase.toString('utf8'));
            return Effect.succeed(startCollectingStartupFailure(launchedChild()));
          },
          observeListener: noListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toEqual({ kind: 'started', pid: 4321 });
    expect(handed).toEqual([unlockPassphraseText]);
    expect(read.every((byte) => byte === 0)).toBe(true);
  });

  it('reports a refused unlock passphrase without spawning or recording a daemon', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-refused-'));
    roots.push(root);
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('refused unlock')),
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: { spawnDaemon, observeListener: noListener },
      }),
    );

    expect(result).toEqual({ kind: 'rejected', message: 'refused unlock' });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('reads no unlock passphrase when the recorded daemon already runs', async () => {
    const root = await state('100');
    const readUnlockPassphrase = vi.fn(() => ({ kind: 'unlock' as const, bytes: Buffer.alloc(1) }));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: Effect.sync(readUnlockPassphrase),
        platform: 'linux',
        env: { HOME: root, STENDAR_LOCAL_RUNTIME_STATE_DIR: root },
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(launchedChild())),
          observeListener: noListener,
        },
      }),
    );

    expect(result).toEqual({ kind: 'already-running', pid: 4321 });
    expect(readUnlockPassphrase).not.toHaveBeenCalled();
  });

  it('reports the recorded daemon as already running without spawning or rewriting its record', async () => {
    const root = await state('100');
    const before = await readFile(join(root, 'daemon-process.json'), 'utf8');
    const spawnDaemon = vi.fn(() => {
      throw new Error('spawnDaemon must not run while the recorded daemon runs');
    });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: { HOME: root, STENDAR_LOCAL_RUNTIME_STATE_DIR: root },
        host: linuxHost(),
        dependencies: { spawnDaemon, observeListener: noListener },
      }),
    );

    expect(result).toEqual({ kind: 'already-running', pid: 4321 });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(await readFile(join(root, 'daemon-process.json'), 'utf8')).toBe(before);
  });

  it('starts a new daemon instead of answering already-running when the recorded daemon ran under an earlier boot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-reboot-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(
      join(root, 'state', 'daemon-process.json'),
      `${JSON.stringify({
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: laterBoot },
        pid: 77,
        startTimeTicks: '5',
        startedAt: '2026-09-26T12:00:00.000Z',
        end: { kind: 'started' },
      })}\n`,
    );
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost({
          processStartTime: (pid) => (pid === 77 ? '5' : pid === 4321 ? '100' : undefined),
        }),
        dependencies: {
          spawnDaemon,
          observeListener: noListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toEqual({ kind: 'started', pid: 4321 });
    expect(spawnDaemon).toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { boot: { kind: 'known', id: recordedBoot }, pid: 4321, end: { kind: 'started' } },
    });
  });

  it('answers already-running for a recorded daemon with no boot ID whose process identity still matches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-unknown-boot-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(
      join(root, 'state', 'daemon-process.json'),
      `${JSON.stringify({
        version: 'daemon-process.v1',
        boot: { kind: 'unknown' },
        pid: 4321,
        startTimeTicks: '100',
        startedAt: '2026-09-26T12:00:00.000Z',
        end: { kind: 'started' },
      })}\n`,
    );
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost({ bootIdentity: () => ({ kind: 'known', id: laterBoot }) }),
        dependencies: { spawnDaemon, observeListener: noListener },
      }),
    );

    expect(result).toEqual({ kind: 'already-running', pid: 4321 });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('reports start_in_progress without spawning or recording a daemon while another daemon start holds the start lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-locked-'));
    roots.push(root);
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const result = await whileStartLockHeld(join(root, 'state'), () =>
      Effect.runPromise(
        startRecordedDaemon({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: enrolledEnv(root),
          host: linuxHost(),
          dependencies: {
            spawnDaemon,
            observeListener: noListener,
            waitForReady: () => Effect.succeed(true),
          },
        }),
      ),
    );

    expect(result).toEqual({
      kind: 'start-failed',
      reason: 'start_in_progress',
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    await expect(access(join(root, 'state', 'daemon-process.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reports the start lock as unavailable with its parse error without spawning, instead of reporting a start in progress, when the start lock file is not valid JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-bad-lock-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(join(root, 'state', 'composed-daemon-start.lock'), 'not-json');
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const started = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: { spawnDaemon, observeListener: noListener },
      }),
    );

    expect(started).toEqual({
      kind: 'start-lock-unavailable',
      detail: matching.stringContaining('is not valid JSON'),
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('does not spawn or write a run record, and says what is on the socket, when the installation socket is already live', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-socket-'));
    roots.push(root);
    const spawnDaemon = vi.fn(() => {
      throw new Error('spawnDaemon must not run while an installation socket is live');
    });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: {
          HOME: root,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
          STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
        },
        dependencies: {
          spawnDaemon,
          observeListener: answeringListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'socket-answers', path: join(root, 'state', 'ipc', 'runtime.sock') },
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('records release_files_missing, naming the missing shipped path and no process identity, when the running release is incomplete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-release-'));
    roots.push(root);
    const unlock = Buffer.from(unlockPassphraseText);

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: Effect.succeed({ kind: 'unlock', bytes: unlock }),
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: spawnEnrollmentDaemonAs(undefined, () =>
            internalProgramLaunchIn(
              {
                kind: 'release',
                program: '/opt/stendar/bin/stendar',
                shipped: { kind: 'not-a-release', detail: '/opt/stendar/README.md is missing' },
              },
              'daemon',
            ),
          ),
          observeListener: noListener,
        },
      }),
    );

    expect(result).toEqual({
      kind: 'start-failed',
      reason: 'release_files_missing',
      detail: matching.stringContaining('/opt/stendar/README.md is missing'),
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({
      kind: 'present',
      record: {
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: recordedBoot },
        startedAt: matching.any(String),
        end: { kind: 'failed_to_start', reason: 'release_files_missing' },
      },
    });
    expect(unlock.every((byte) => byte === 0)).toBe(true);
  });

  it('records failed_to_start with the untyped reason when the child exits during start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-exited-'));
    roots.push(root);
    const child = launchedChild();

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          observeListener: noListener,
          waitForReady: () => {
            Object.assign(child, { exitCode: 1 });
            return Effect.succeed(true);
          },
        },
      }),
    );

    expect(result).toEqual({ kind: 'start-failed', reason: 'untyped' });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { pid: 4321, end: { kind: 'failed_to_start', reason: 'untyped' } },
    });
  });

  it.each([
    { name: 'its files then appear', readyAfterExit: true },
    { name: 'its files never appear', readyAfterExit: false },
  ])(
    'reports and records the handed-off code when the daemon exits and $name',
    async ({ readyAfterExit }) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-exited-ready-'));
      roots.push(root);
      const daemon = exitingDaemon(daemonStartupFailureFrame('lineage_mismatch'));

      const result = await Effect.runPromise(
        startRecordedDaemon({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: enrolledEnv(root),
          host: anyProcessHost(),
          dependencies: {
            spawnDaemon: () => Effect.succeed(daemon),
            observeListener: noListener,
            waitForReady: () =>
              Effect.promise(() => once(daemon.child, 'exit')).pipe(Effect.as(readyAfterExit)),
          },
        }),
      );

      expect(result).toEqual({ kind: 'start-failed', reason: 'lineage_mismatch' });
      expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
        kind: 'present',
        record: { end: { kind: 'failed_to_start', reason: 'lineage_mismatch' } },
      });
    },
  );

  it('reports and records the handed-off code when the daemon has exited before the start reads its handoff', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-exited-early-'));
    roots.push(root);
    const daemon = exitingDaemon(daemonStartupFailureFrame('lineage_mismatch'));
    await once(daemon.child, 'exit');
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: anyProcessHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(daemon),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(result).toEqual({ kind: 'start-failed', reason: 'lineage_mismatch' });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { end: { kind: 'failed_to_start', reason: 'lineage_mismatch' } },
    });
  });

  it('reports and records the handed-off code when the daemon its own spawner started has exited before the start reads its handoff', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-spawner-exited-'));
    roots.push(root);
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    const handoff = daemonStartupFailureFrame('lineage_mismatch').toString('base64');
    vi.mocked(spawn).mockImplementationOnce((_command, _args, options) => {
      const child = actual.spawn(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeSync(${String(startupFailureSlot)}, Buffer.from('${handoff}', 'base64')); process.exit(1);`,
        ],
        options,
      );
      realChildren.push(child);
      return child;
    });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: anyProcessHost(),
        dependencies: {
          spawnDaemon: (input) =>
            spawnEnrollmentDaemonAs(undefined)(input).pipe(
              Effect.tap(({ child }) =>
                Effect.promise(async () => {
                  if (child.exitCode === null && child.signalCode === null) {
                    await once(child, 'exit');
                  }
                  await new Promise<void>((resolve) => {
                    setImmediate(resolve);
                  });
                }),
              ),
            ),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(result).toEqual({ kind: 'start-failed', reason: 'lineage_mismatch' });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { end: { kind: 'failed_to_start', reason: 'lineage_mismatch' } },
    });
  });

  it('stops the spawned child and reports unavailable when the started record cannot be written', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-unwritable-'));
    roots.push(root);
    const child = launchedChild();

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: spawningOntoBlockedRecord(root, child),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reports unavailable when the failed start of an unreachable child cannot be recorded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-unrecorded-'));
    roots.push(root);
    const child = launchedChild();

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: spawningOntoBlockedRecord(root, child),
          observeListener: noListener,
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('spawns the daemon under a WSL kernel release as it does under any Linux kernel', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-wsl-'));
    roots.push(root);
    const child = launchedChild();
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(child)));

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: wslHost(`/dev/sdc / ext4 rw,relatime 0 0\n${plan9Drive('/mnt/c')}\n`),
        dependencies: {
          spawnDaemon,
          observeListener: noListener,
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(spawnDaemon).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      kind: 'start-failed',
      reason: 'readiness_timeout',
    });
  });

  it('refuses a state directory on a Windows drive mount without spawning, locking, or recording a daemon', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-drvfs-'));
    roots.push(root);
    const spawnDaemon = vi.fn(() => {
      throw new Error('spawnDaemon must not run for a Windows-mounted state directory');
    });

    const result = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: {
          HOME: join(root, 'home'),
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'home', 'config'),
          STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
        },
        host: wslHost(`/dev/sdc / ext4 rw,relatime 0 0\n${plan9Drive(root)}\n`),
        dependencies: { spawnDaemon, observeListener: noListener },
      }),
    );

    expect(result).toEqual({
      kind: 'refused',
      reason: 'directory_refused',
      refusal: {
        kind: 'windows-mounted-directory',
        directory: 'state',
        path: join(root, 'state'),
        mountPoint: root,
        fileSystem: '9p',
      },
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it('spawns the daemon without a mount refusal when the mount table cannot be read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-curated-start-mounts-'));
    roots.push(root);
    const child = launchedChild();
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(child)));

    await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: enrolledEnv(root),
        host: {
          ...wslHost(''),
          mountTable: () => {
            throw new Error('EACCES');
          },
        },
        dependencies: {
          spawnDaemon,
          observeListener: noListener,
          waitForReady: () => Effect.succeed(false),
        },
      }),
    );

    expect(spawnDaemon).toHaveBeenCalledTimes(1);
  });

  it('does not spawn a detached daemon when process ownership cannot be verified', async () => {
    const spawnDaemon = vi.fn(() => {
      throw new Error('spawnDaemon must not run without process ownership');
    });
    const unsupported = ['darwin', 'win32'] as const;

    for (const platform of unsupported) {
      const result = await Effect.runPromise(
        startRecordedDaemon({
          readUnlockPassphrase: unlocked,
          platform,
          env: {},
          dependencies: { spawnDaemon },
        }),
      );

      expect(result).toEqual({
        kind: 'unavailable',
        detail: 'Detached daemon lifecycle requires Linux/WSL for process ownership verification.',
      });
    }

    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('does not launch enrollment admission when process ownership cannot be verified', async () => {
    const unsupported = ['darwin', 'win32'] as const;

    for (const platform of unsupported) {
      const admitted = await Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform,
          env: {},
          publicKey: new Uint8Array(32),
        }),
      );

      expect(admitted).toEqual({
        spawned: false,
        admission: {
          kind: 'unavailable',
          detail:
            'Detached daemon lifecycle requires Linux/WSL for process ownership verification.',
        },
        child: undefined,
      });
    }
  });
});

describe("setup's daemon start", () => {
  it('records the spawned daemon as started for the boot it runs in', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-start-'));
    roots.push(root);
    const descriptor = await admissionDescriptor(
      root,
      JSON.stringify({
        version: 'enrollment-admission.v1',
        kind: 'admitted',
        attemptId: 'attempt-1',
      }),
    );

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(setupChild(descriptor))),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({ kind: 'admitted', attemptId: 'attempt-1' });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        boot: { kind: 'known', id: recordedBoot },
        pid: 4321,
        startTimeTicks: '100',
        end: { kind: 'started' },
      },
    });
  });

  it('hands the kept daemon to the caller while setup still holds the start lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-kept-'));
    roots.push(root);
    const descriptor = await admissionDescriptor(
      root,
      JSON.stringify({
        version: 'enrollment-admission.v1',
        kind: 'admitted',
        attemptId: 'attempt-kept',
      }),
    );
    const kept: { readonly admission: unknown; readonly lockHeld: boolean }[] = [];

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        onDaemonKept: (daemon) => {
          kept.push({
            admission: daemon.admission,
            lockHeld: existsSync(join(root, 'state', 'composed-daemon-start.lock')),
          });
        },
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(setupChild(descriptor))),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({ kind: 'admitted', attemptId: 'attempt-kept' });
    expect(kept).toEqual([
      { admission: { kind: 'admitted', attemptId: 'attempt-kept' }, lockHeld: true },
    ]);
    expect(existsSync(join(root, 'state', 'composed-daemon-start.lock'))).toBe(false);
  });

  it('records release_files_missing without a process identity when setup cannot find the daemon release files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-release-'));
    roots.push(root);
    const unlock = Buffer.from(unlockPassphraseText);

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.succeed({ kind: 'unlock', bytes: unlock }),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () =>
            Effect.fail(
              new ReleaseFilesMissing('bin/stendar cannot start the daemon program', {
                cause: new Error('Cannot find module'),
              }),
            ),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared).toEqual({
      spawned: false,
      admission: {
        kind: 'unavailable',
        detail: 'bin/stendar cannot start the daemon program',
      },
      child: undefined,
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({
      kind: 'present',
      record: {
        version: 'daemon-process.v1',
        boot: { kind: 'known', id: recordedBoot },
        startedAt: matching.any(String),
        end: { kind: 'failed_to_start', reason: 'release_files_missing' },
      },
    });
    expect(unlock.every((byte) => byte === 0)).toBe(true);
  });

  it('records encrypted-file custody before it spawns the daemon and hands the daemon the unlock passphrase', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-custody-'));
    roots.push(root);
    const descriptor = await admissionDescriptor(
      root,
      JSON.stringify({
        version: 'enrollment-admission.v1',
        kind: 'admitted',
        attemptId: 'attempt-1',
      }),
    );
    const read = Buffer.from(unlockPassphraseText);
    const atSpawn: { custody: string; unlock: string }[] = [];

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.succeed({ kind: 'unlock', bytes: read }),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: (input) =>
            Effect.promise(async () => {
              atSpawn.push({
                custody: await readFile(custodyRecordPath(root), 'utf8'),
                unlock: input.unlockPassphrase.toString('utf8'),
              });
              return startCollectingStartupFailure(setupChild(descriptor));
            }),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({ kind: 'admitted', attemptId: 'attempt-1' });
    expect(atSpawn).toHaveLength(1);
    expect(JSON.parse(atSpawn[0]?.custody ?? 'null')).toEqual({
      version: 'custody.v1',
      mode: 'encrypted-file',
    });
    expect(atSpawn[0]?.unlock).toBe(unlockPassphraseText);
    expect((await stat(custodyRecordPath(root))).mode & 0o777).toBe(0o600);
    expect(read.every((byte) => byte === 0)).toBe(true);
  });

  it('reports a refused unlock passphrase without recording custody or spawning a daemon', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-unlock-refused-'));
    roots.push(root);
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('refused unlock')),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon },
      }),
    );

    expect(prepared).toMatchObject({
      spawned: false,
      admission: { kind: 'unlock-refused', message: 'refused unlock' },
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    await expect(access(custodyRecordPath(root))).rejects.toThrow();
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('spawns no daemon and wipes the unlock passphrase when the custody record cannot be written', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-custody-unwritable-'));
    roots.push(root);
    await mkdir(join(custodyRecordPath(root), 'occupied'), { recursive: true });
    const read = Buffer.from(unlockPassphraseText);
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.succeed({ kind: 'unlock', bytes: read }),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon },
      }),
    );

    expect(prepared).toMatchObject({
      spawned: false,
      admission: { kind: 'unavailable', detail: 'setup could not record the custody mode' },
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(read.every((byte) => byte === 0)).toBe(true);
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('records failed_to_start with the untyped reason when the daemon exits during admission', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-exit-'));
    roots.push(root);
    const child = setupChild(await admissionDescriptor(root, undefined));
    setTimeout(() => {
      Object.assign(child, { exitCode: 1 });
      child.emit('exit', 1, null);
    }, 20);

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );

    expect(prepared.admission).toEqual({ kind: 'unavailable', detail: 'daemon exited 1' });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { pid: 4321, end: { kind: 'failed_to_start', reason: 'untyped' } },
    });
  });

  it('records the handed-off code when the daemon exits right after it answers admission', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-exit-answered-'));
    roots.push(root);
    const stdio: unknown[] = [];
    const child = Object.assign(launchedChild(), { stdio });
    stdio[3] = await admissionChannel(root, (peer) => {
      Object.assign(child, { exitCode: 1 });
      peer.write(
        `${JSON.stringify({ version: 'enrollment-admission.v1', kind: 'admitted', attemptId: 'attempt-1' })}\n`,
      );
    });
    stdio[startupFailureSlot] = Readable.from([daemonStartupFailureFrame('migration_blocked')]);

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail:
        'The daemon exited before it became reachable: migration_blocked. This build cannot open the stored state. If a newer build last ran this state, install that build again. If a build from before the beta wrote it, start over with the steps under "Start over on the same version" on the Installation page. Otherwise keep the state directory as it is and send this report to support.',
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { pid: 4321, end: { kind: 'failed_to_start', reason: 'migration_blocked' } },
    });
  });

  it.each([
    {
      name: 'its files then appear',
      readyAfterExit: true,
      reason: 'socket_in_use',
      message:
        /^Another program holds the daemon socket\. Run `stendar daemon status` for the next step\.$/u,
    },
    {
      name: 'its files never appear',
      readyAfterExit: false,
      reason: 'socket_in_use',
      message:
        /^Another program holds the daemon socket\. Run `stendar daemon status` for the next step\.$/u,
    },
    {
      name: 'its socket directory is not private',
      readyAfterExit: false,
      reason: 'socket_not_private',
      message:
        /^Another user owns the daemon socket or its directory, or others can open it\. Remove it/u,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    readyAfterExit: boolean;
    reason: DaemonStartupFailureReason;
    message: RegExp;
  }>)(
    'records the handed-off code and reports its message when the daemon exits after it answers admission and $name',
    async ({ readyAfterExit, reason, message }) => {
      const { root, child } = await answeringSetupChild(reason);

      const prepared = await Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: installationEnv(root),
          publicKey: new Uint8Array(32),
          host: linuxHost(),
          dependencies: {
            spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
            waitForReady: () =>
              Effect.sync(() => {
                Object.assign(child, { exitCode: 1 });
                child.emit('exit', 1, null);
                return readyAfterExit;
              }),
          },
        }),
      );

      expect(prepared.admission).toEqual({
        kind: 'unavailable',
        detail: matching.stringMatching(message),
      });
      expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
        kind: 'present',
        record: { pid: 4321, end: { kind: 'failed_to_start', reason } },
      });
    },
  );

  it('records the handed-off code at once when the daemon exits after it answers admission while its files are awaited', async () => {
    const { root, child } = await answeringSetupChild('socket_in_use');

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () =>
            Effect.sync(() => {
              setTimeout(() => {
                Object.assign(child, { exitCode: 1 });
                child.emit('exit', 1, null);
              }, 20);
            }).pipe(Effect.andThen(Effect.never)),
        },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail:
        'Another program holds the daemon socket. Run `stendar daemon status` for the next step.',
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { pid: 4321, end: { kind: 'failed_to_start', reason: 'socket_in_use' } },
    });
  });

  it('names the step, writes no run record, reads no unlock passphrase, and spawns nothing when another program answers on the runtime socket', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-socket-held-'));
    roots.push(root);
    await listenOn(join(root, 'state', 'ipc', 'runtime.sock'));
    const readUnlock = vi.fn(() => ({
      kind: 'unlock' as const,
      bytes: Buffer.from(unlockPassphraseText),
    }));
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.sync(readUnlock),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared).toEqual({
      spawned: false,
      admission: {
        kind: 'unavailable',
        detail: `a program answers on the daemon socket ${join(root, 'state', 'ipc', 'runtime.sock')}, but nothing holds the daemon lock. Remove the socket file, then run setup again`,
      },
      child: undefined,
    });
    expect(readUnlock).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toEqual({ kind: 'absent' });
  });

  it('reports a recorded daemon that is still running, reads no unlock passphrase, records no custody, and keeps its run record', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-recorded-running-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    const written = `${JSON.stringify({
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: recordedBoot },
      pid: 4321,
      startTimeTicks: '100',
      startedAt: '2026-10-26T12:00:00.000Z',
      end: { kind: 'started' },
    })}\n`;
    await writeFile(join(root, 'state', 'daemon-process.json'), written);
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));
    const readUnlockPassphrase = vi.fn(() => ({ kind: 'unlock' as const, bytes: Buffer.alloc(1) }));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.sync(readUnlockPassphrase),
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared).toEqual({
      spawned: false,
      admission: { kind: 'daemon-running' },
      child: undefined,
    });
    expect(readUnlockPassphrase).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    await expect(access(custodyRecordPath(root))).rejects.toThrow();
    expect(await readFile(join(root, 'state', 'daemon-process.json'), 'utf8')).toBe(written);
  });

  it('stops the daemon it spawned and records failed_to_start with the readiness_timeout reason when enrollment admission times out', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-admission-timeout-'));
    roots.push(root);
    let requested: () => void = () => undefined;
    const admissionRequested = new Promise<void>((resolve) => {
      requested = resolve;
    });
    const child = setupChild(await admissionChannel(root, () => requested()));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pending = Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );
    await admissionRequested;
    await vi.advanceTimersByTimeAsync(enrollmentAdmissionResponseTimeoutMilliseconds);
    const prepared = await pending;

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'enrollment admission timed out',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        pid: 4321,
        end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
      },
    });
  });

  it.each([
    [
      'the admission channel closes before the daemon exit is observed',
      (peer: Socket) => {
        peer.end();
      },
      'enrollment admission closed',
    ],
    [
      'the admission channel fails',
      (_peer: Socket, client: Socket) => {
        client.destroy(new Error('read ECONNRESET'));
      },
      'read ECONNRESET',
    ],
    [
      'the admission reply is malformed',
      (peer: Socket) => {
        peer.write('not-json\n');
      },
      'malformed admission response',
    ],
    ...(
      [
        ['empty', ''],
        ['over 128 characters', 'h'.repeat(129)],
        ['holding a control character', 'human\u0007present'],
      ] as const
    ).map(
      ([shape, humanId]) =>
        [
          `the initialized admission names a human ID that is ${shape}`,
          (peer: Socket) => {
            peer.write(
              `${JSON.stringify({ version: 'enrollment-admission.v1', kind: 'initialized', humanId })}\n`,
            );
          },
          'unexpected admission response',
        ] as const,
    ),
  ] as const)(
    'stops the live daemon it spawned and records failed_to_start with the readiness_timeout reason when %s',
    async (_failure, onRequest, detail) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-setup-admission-unavailable-'));
      roots.push(root);
      const child = setupChild(await admissionChannel(root, onRequest));

      const prepared = await Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: installationEnv(root),
          publicKey: new Uint8Array(32),
          host: linuxHost(),
          dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
        }),
      );

      expect(prepared.admission).toEqual({ kind: 'unavailable', detail });
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
        kind: 'present',
        record: {
          pid: 4321,
          end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
        },
      });
    },
    30_000,
  );

  it('gives a spawned daemon whose admission reply is malformed ten seconds after SIGTERM, then kills it with SIGKILL before setup reports it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-escalate-'));
    roots.push(root);
    const { child, sigtermReceived } = await daemonLikeChild({
      onSigterm: 'ignore',
      admission: 'malformed',
    });
    const kill = vi.spyOn(child, 'kill');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const pending = Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost({ processStartTime: readProcessStartTime }),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );
    await sigtermReceived;
    await vi.advanceTimersByTimeAsync(9_999);
    const signalsBeforeBound = kill.mock.calls.map(([signal]) => signal);
    await vi.advanceTimersByTimeAsync(1);
    const prepared = await pending;

    expect(signalsBeforeBound).toEqual(['SIGTERM']);
    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'malformed admission response',
    });
    expect(kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(child.signalCode).toBe('SIGKILL');
  });

  it.each(afterSigkillCases)(
    'holds the start lock and keeps the started record until it has stopped a daemon with a malformed admission reply that ignores SIGTERM and %s',
    async (_afterSigkill, afterSigkill, resultDueAfterSigkillMs) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-setup-stop-wait-'));
      roots.push(root);
      const descriptor = await admissionDescriptor(root, 'not-json');
      const child = Object.assign(childIgnoringSigterm(afterSigkill), {
        stdio: [null, null, null, descriptor],
      });

      const observed = await observeStop({
        root,
        child,
        resultDueAfterSigkillMs,
        launch: () =>
          Effect.runPromise(
            prepareDaemonAdmission({
              readUnlockPassphrase: unlocked,
              platform: 'linux',
              env: installationEnv(root),
              publicKey: new Uint8Array(32),
              host: linuxHost(),
              dependencies: {
                spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
              },
            }),
          ),
      });

      expect(observed).toEqual({
        concurrentStartDuringStop: {
          result: { kind: 'start-failed', reason: 'start_in_progress' },
          spawned: 0,
        },
        recordDuringStop: {
          kind: 'present',
          record: matching.objectContaining({ pid: 4321, end: { kind: 'started' } }),
        },
        reportedDuringStop: false,
        signals: ['SIGTERM', 'SIGKILL'],
        result: {
          spawned: true,
          admission: { kind: 'unavailable', detail: 'malformed admission response' },
          child,
        },
        recordAfterStop: {
          kind: 'present',
          record: matching.objectContaining({
            pid: 4321,
            end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
          }),
        },
        startLockAfterStop: 'free',
      });
    },
  );

  it('reports a malformed admission reply only after the daemon it spawned has exited on SIGTERM, without a SIGKILL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-graceful-'));
    roots.push(root);
    const { child } = await daemonLikeChild({ onSigterm: 'exit', admission: 'malformed' });

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost({ processStartTime: readProcessStartTime }),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'malformed admission response',
    });
    expect({ exitCode: child.exitCode, signalCode: child.signalCode }).toEqual({
      exitCode: 0,
      signalCode: null,
    });
  });

  it('reports a start in progress without spawning or recording a daemon while another daemon start holds the start lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-locked-'));
    roots.push(root);
    const descriptor = await admissionDescriptor(
      root,
      JSON.stringify({
        version: 'enrollment-admission.v1',
        kind: 'admitted',
        attemptId: 'attempt-1',
      }),
    );
    const spawnDaemon = vi.fn(() =>
      Effect.succeed(startCollectingStartupFailure(setupChild(descriptor))),
    );

    const prepared = await whileStartLockHeld(join(root, 'state'), () =>
      Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: installationEnv(root),
          publicKey: new Uint8Array(32),
          host: linuxHost(),
          dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
        }),
      ),
    );
    descriptor.destroy();

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'another daemon start is in progress',
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
    await expect(access(join(root, 'state', 'daemon-process.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reports a fixed state-directory detail with the errno code and no path, without spawning or recording a daemon, when the state directory cannot be created', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-uncreatable-state-'));
    roots.push(root);
    await writeFile(join(root, 'blocker'), '');
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: {
          ...installationEnv(root),
          STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'blocker', 'state'),
        },
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'setup could not create the daemon state directory (ENOTDIR)',
    });
    expect(JSON.stringify(prepared.admission)).not.toContain(root);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual(['blocker']);
  });

  it('creates a missing state directory readable only by its owner under a permissive umask', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-fresh-state-'));
    roots.push(root);
    const child = setupChild(
      await admissionDescriptor(
        root,
        JSON.stringify({
          version: 'enrollment-admission.v1',
          kind: 'admitted',
          attemptId: 'attempt-1',
        }),
      ),
    );
    const previousUmask = process.umask(0o022);
    try {
      await Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: installationEnv(root),
          publicKey: new Uint8Array(32),
          host: linuxHost(),
          dependencies: {
            spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
            waitForReady: () => Effect.succeed(true),
          },
        }),
      );
    } finally {
      process.umask(previousUmask);
    }

    expect((await stat(join(root, 'state'))).mode & 0o777).toBe(0o700);
  });

  it('reports the lock parse error without spawning, instead of a start in progress, when the start lock file is not valid JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-bad-lock-'));
    roots.push(root);
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(join(root, 'state', 'composed-daemon-start.lock'), 'not-json');
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared.admission).toMatchObject({
      kind: 'unavailable',
      detail: matching.stringContaining('is not valid JSON'),
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('names the entry at the start lock path without spawning when that path is a directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-lock-directory-'));
    roots.push(root);
    await mkdir(join(root, 'state', 'composed-daemon-start.lock'), { recursive: true });
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: `daemon start lock ${join(root, 'state', 'composed-daemon-start.lock')} could not be taken (is a directory, not a regular file)`,
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('stops the daemon it spawned and reports the fixed unwritable-record detail when its started record cannot be written', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-unwritable-'));
    roots.push(root);
    const child = setupChild(await admissionDescriptor(root, undefined));

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon: spawningOntoBlockedRecord(root, child) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('reports the fixed unwritable-record detail when the failed start of a daemon that exited during admission cannot be recorded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-exit-unrecorded-'));
    roots.push(root);
    const child = setupChild(
      await admissionChannel(root, () => {
        blockRunRecord(join(root, 'state'));
        Object.assign(child, { exitCode: 1 });
        child.emit('exit', 1, null);
      }),
    );

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
  });

  it('still stops the live daemon it spawned and reports the fixed unwritable-record detail when its failed start cannot be recorded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-live-unrecorded-'));
    roots.push(root);
    const child = setupChild(
      await admissionChannel(root, (peer) => {
        blockRunRecord(join(root, 'state'));
        peer.end();
      }),
    );

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: { spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)) },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unavailable',
      detail: 'daemon run record could not be written',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  }, 30_000);

  it('keeps the ready daemon it spawned running and recorded as started when enrollment admission is rejected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-rejected-'));
    roots.push(root);
    const child = setupChild(
      await admissionDescriptor(
        root,
        JSON.stringify({
          version: 'enrollment-admission.v1',
          kind: 'rejected',
          reason: 'attempt-pending',
        }),
      ),
    );

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: linuxHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({ kind: 'rejected', reason: 'attempt-pending' });
    expect(child.kill).not.toHaveBeenCalled();
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { pid: 4321, end: { kind: 'started' } },
    });
  });

  it.each([
    ['admitted', { kind: 'admitted', attemptId: 'attempt-1' }],
    ['rejected', { kind: 'rejected', reason: 'attempt-pending' }],
  ] as const)(
    'stops the %s daemon it spawned and records failed_to_start with the readiness_timeout reason when the daemon does not become ready',
    async (_admission, reply) => {
      const root = await mkdtemp(join(tmpdir(), 'stendar-setup-not-ready-'));
      roots.push(root);
      const child = setupChild(
        await admissionDescriptor(
          root,
          JSON.stringify({ version: 'enrollment-admission.v1', ...reply }),
        ),
      );

      const prepared = await Effect.runPromise(
        prepareDaemonAdmission({
          readUnlockPassphrase: unlocked,
          platform: 'linux',
          env: installationEnv(root),
          publicKey: new Uint8Array(32),
          host: linuxHost(),
          dependencies: {
            spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
            waitForReady: () => Effect.succeed(false),
          },
        }),
      );

      expect(prepared.admission).toEqual({
        kind: 'unavailable',
        detail: 'daemon did not become ready',
      });
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
        kind: 'present',
        record: {
          pid: 4321,
          end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
        },
      });
    },
  );
});

const startExitingDaemon = async (handoff: Buffer | undefined) => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-start-exits-'));
  roots.push(root);
  const startedAt = Date.now();
  const result = await Effect.runPromise(
    startRecordedDaemon({
      readUnlockPassphrase: unlocked,
      platform: 'linux',
      env: enrolledEnv(root),
      host: anyProcessHost(),
      dependencies: {
        spawnDaemon: () => Effect.succeed(exitingDaemon(handoff)),
        observeListener: noListener,
        waitForReady: () => Effect.never,
      },
    }),
  );
  return { root, result, elapsed: Date.now() - startedAt };
};

describe('daemon start watches the daemon it spawned', () => {
  it.each(daemonStartupFailureReasons)(
    'reports a daemon that exits before it becomes reachable with the handed-off code %s at once, and records that code',
    async (reason) => {
      const { root, result, elapsed } = await startExitingDaemon(daemonStartupFailureFrame(reason));

      expect(result).toEqual({ kind: 'start-failed', reason });
      expect(elapsed).toBeLessThan(10_000);
      expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
        kind: 'present',
        record: { end: { kind: 'failed_to_start', reason } },
      });
    },
  );

  it.each([
    { name: 'no handoff', handoff: undefined },
    {
      name: 'a handoff that carries a message beside the code',
      handoff: Buffer.from(
        `${JSON.stringify({ version: 'daemon-startup-failure.v1', reason: 'unlock_passphrase_rejected', message: 'secret path' })}\n`,
      ),
    },
    {
      name: 'a handoff past the size bound',
      handoff: Buffer.concat([
        Buffer.alloc(daemonStartupFailureByteLimit * 64, 0x20),
        daemonStartupFailureFrame('unlock_passphrase_rejected'),
      ]),
    },
  ])('reports and records an early exit with $name as untyped at once', async ({ handoff }) => {
    const { root, result, elapsed } = await startExitingDaemon(handoff);

    expect(result).toEqual({ kind: 'start-failed', reason: 'untyped' });
    expect(elapsed).toBeLessThan(10_000);
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: { end: { kind: 'failed_to_start', reason: 'untyped' } },
    });
  });

  it("reports setup's daemon that exits with the rejected unlock passphrase as a refused unlock", async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-start-exits-'));
    roots.push(root);

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: anyProcessHost(),
        dependencies: {
          spawnDaemon: () =>
            Effect.succeed(exitingDaemon(daemonStartupFailureFrame('unlock_passphrase_rejected'))),
          waitForReady: () => Effect.never,
        },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unlock-refused',
      message: 'unlock passphrase rejected',
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
      },
    });
  });

  it("reports setup's daemon that has exited with the rejected unlock passphrase before setup reads its handoff as a refused unlock", async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-setup-start-exited-early-'));
    roots.push(root);
    const daemon = exitingDaemon(daemonStartupFailureFrame('unlock_passphrase_rejected'));
    await once(daemon.child, 'exit');
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installationEnv(root),
        publicKey: new Uint8Array(32),
        host: anyProcessHost(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(daemon),
          waitForReady: () => Effect.never,
        },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'unlock-refused',
      message: 'unlock passphrase rejected',
    });
    expect(readDaemonRunRecord(join(root, 'state'))).toMatchObject({
      kind: 'present',
      record: {
        end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
      },
    });
  });
});

describe('daemon launch when the Node executable is missing', () => {
  it('daemon start reports a pid-less daemon as unavailable without signalling its own process group', async () => {
    const ran = await runCliWithoutNodeExecutable(['daemon', 'start'], '');

    expect(ran, ran.stderr).toMatchObject({ signal: null, code: 3 });
    expect(JSON.parse(ran.stdout)).toMatchObject({
      result: { kind: 'unavailable', detail: 'daemon process identity is unavailable' },
    });
  }, 60_000);

  it('setup reports a pid-less daemon as a connection failure without signalling its own process group', async () => {
    const ran = await runCliWithoutNodeExecutable(
      ['setup', '--route', 'global', '--recovery-codes', 'decline', '--automation'],
      'stendar-setup-passphrase\n',
    );

    expect(ran, ran.stderr).toMatchObject({ signal: null, code: 4 });
    expect(JSON.parse(ran.stdout)).toMatchObject({
      result: {
        kind: 'command-failed',
        code: 'CONNECTION_FAILURE',
        message: 'daemon process identity is unavailable',
      },
    });
  }, 60_000);
});
