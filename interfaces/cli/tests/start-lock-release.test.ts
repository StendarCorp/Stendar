import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer, Socket, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDaemonRunRecord, writeEnrollmentClient } from '@stendar/client-protocol/installation';
import cliPackage from '../package.json' with { type: 'json' };
import {
  prepareDaemonAdmission,
  startCollectingStartupFailure,
  startRecordedDaemon,
  stopRecordedDaemon,
  stopLaunchedDaemon,
  type RetainedStartLock,
  type SpawnDaemon,
  type StopDaemonDependencies,
} from '../src/integration/daemon-launch.js';
import { HeldProcessLock } from '../src/integration/process-lock.js';
import { NoDaemon, UserInstallation } from '../src/integration/daemon-presence.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
import { processRunning, signalProcess } from '@stendar/control/resources/process-signal';
import { refusedWithoutAPrompt } from './settled-refusals.ts';

const lockRemoval = vi.hoisted(() => ({
  lockFileName: 'composed-daemon-start.lock',
  fault: undefined as Error | undefined,
  passesLeft: 0,
  failuresLeft: Number.POSITIVE_INFINITY,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>): Promise<void> => {
      const [target] = args;
      if (
        lockRemoval.fault !== undefined &&
        lockRemoval.failuresLeft > 0 &&
        String(target).endsWith(lockRemoval.lockFileName)
      ) {
        if (lockRemoval.passesLeft > 0) {
          lockRemoval.passesLeft -= 1;
        } else {
          lockRemoval.failuresLeft -= 1;
          throw lockRemoval.fault;
        }
      }
      await actual.rm(...args);
    },
  };
});

const ioError = (): Error =>
  Object.assign(new Error('EIO: i/o error, unlink'), { code: 'EIO', errno: -5, syscall: 'unlink' });

const releaseFailedDetail = (
  installed: { readonly lockPath: string; readonly stateDirectory: string },
  error = 'EIO',
): string =>
  `daemon start lock ${installed.lockPath} could not be released (${error}); run \`stendar daemon status\` to see whether the daemon runs. A stendar daemon start, daemon stop, setup, install and uninstall refuse while that path is there. Remove it once no stendar command on the state in ${installed.stateDirectory} runs.`;

const roots: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  lockRemoval.fault = undefined;
  lockRemoval.passesLeft = 0;
  lockRemoval.failuresLeft = Number.POSITIVE_INFINITY;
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

const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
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

const installationAt = (installed: {
  readonly stateDirectory: string;
  readonly root: string;
}): UserInstallation => {
  const installation = UserInstallation.of({
    profile: 'same-user',
    stateDirectory: installed.stateDirectory,
    socketPath: path.join(installed.root, 'daemon.sock'),
  });
  if (installation === undefined) throw new Error('the test installation belongs to this user');
  return installation;
};

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-start-lock-release-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  const configDirectory = path.join(root, 'config');
  mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  mkdirSync(stateDirectory, { mode: 0o700 });
  mkdirSync(configDirectory, { mode: 0o700 });
  return {
    root,
    stateDirectory,
    configDirectory,
    socketPath: path.join(stateDirectory, 'ipc', 'runtime.sock'),
    lockPath: path.join(stateDirectory, lockRemoval.lockFileName),
    env: {
      HOME: path.join(root, 'home'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
    } satisfies NodeJS.ProcessEnv,
  };
};

const enroll = (configDirectory: string): void => {
  writeEnrollmentClient(configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_start_lock_release',
    receipt: { kind: 'enrolled' },
  });
};

const writeRunRecord = (stateDirectory: string): void => {
  writeFileSync(
    path.join(stateDirectory, 'daemon-process.json'),
    `${JSON.stringify({
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: recordedBoot },
      pid: 4321,
      startTimeTicks: '100',
      startedAt: '2026-09-26T12:00:00.000Z',
      end: { kind: 'started' },
    })}\n`,
  );
};

const unlocked = Effect.sync(() => ({
  kind: 'unlock' as const,
  bytes: Buffer.from('start-lock-release-unlock-passphrase'),
}));

const launchedChild = (stdio: readonly unknown[] = []): ChildProcess => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4321,
    exitCode: null,
    signalCode: null,
    stdio,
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

const listenAt = async (socketPath: string): Promise<void> => {
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = createServer((peer) => {
    peer.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(socketPath, resolve);
  });
};

const admittingDescriptor = async (root: string): Promise<Socket> => {
  const socketPath = path.join(root, 'admission.sock');
  const client = new Socket();
  const server = createServer((peer) => {
    peer.on('error', () => undefined);
    peer.once('data', () => {
      peer.write(
        `${JSON.stringify({
          version: 'enrollment-admission.v1',
          kind: 'admitted',
          attemptId: 'attempt-release',
        })}\n`,
      );
    });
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

const sink = (append: (chunk: string) => void) =>
  new Writable({
    write(chunk, _encoding, callback) {
      append(String(chunk));
      callback();
    },
  });

const runCli = async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
  let out = '';
  let err = '';
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env,
    platform: 'linux',
    stdinIsTTY: false,
    host: host(),
    nodeEngineRange: cliPackage.engines.node,
  });
  const parsed: unknown = JSON.parse(out.trim().split('\n').at(-1) ?? '');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const emptyUnlockDescriptor = (root: string): string => {
  const file = path.join(root, 'unlock');
  writeFileSync(file, '', { mode: 0o600 });
  return String(openSync(file, 'r'));
};

const stackFrame = /^\s+at /mu;

describe('stendar daemon start, daemon stop, and setup when removing the start lock fails', () => {
  it.each([
    ['stop', 'not-running', ['daemon', 'stop']],
    ['start', 'not_set_up', ['daemon', 'start', '--automation']],
  ] as const)(
    'stendar daemon %s exits 3 with start_lock_release_failed, writes only its message, and keeps the lock file instead of reporting %s',
    async (_command, _replaced, argv) => {
      const installed = installation();
      lockRemoval.fault = ioError();

      const outcome = await runCli(argv, installed.env);

      expect(outcome).toEqual({
        code: 3,
        result: {
          kind: 'command-failed',
          code: 'start_lock_release_failed',
          message: releaseFailedDetail(installed),
        },
        err: `${releaseFailedDetail(installed)}\n`,
      });
      expect(existsSync(installed.lockPath)).toBe(true);
    },
  );

  it.each([
    ['stop', ['daemon', 'stop']],
    ['start', ['daemon', 'start', '--automation']],
  ] as const)(
    'stendar daemon %s exits 3 with start_lock_release_failed and no stack trace when the release error has no error code',
    async (_command, argv) => {
      const installed = installation();
      lockRemoval.fault = new TypeError('release received an invalid path');
      const detail = releaseFailedDetail(installed, 'TypeError: release received an invalid path');

      const outcome = await runCli(argv, installed.env);

      expect(outcome).toEqual({
        code: 3,
        result: { kind: 'command-failed', code: 'start_lock_release_failed', message: detail },
        err: `${detail}\n`,
      });
      expect(outcome.err).not.toMatch(stackFrame);
    },
  );

  it('stendar setup exits 4 with the release error message and no stack trace on stderr, instead of refusing the unlock passphrase, and keeps the lock file', async () => {
    const installed = installation();
    lockRemoval.fault = ioError();

    const outcome = await runCli(
      [
        'setup',
        '--route',
        'global',
        '--recovery-codes',
        'decline',
        '--unlock-secret-fd',
        emptyUnlockDescriptor(installed.root),
        '--automation',
      ],
      installed.env,
    );

    expect(outcome.code, outcome.err).toBe(4);
    expect(outcome.result).toEqual({
      kind: 'command-failed',
      code: 'CONNECTION_FAILURE',
      message: releaseFailedDetail(installed),
    });
    expect(outcome.err).not.toMatch(stackFrame);
    expect(existsSync(installed.lockPath)).toBe(true);
  });
});

describe('daemon lifecycle when releasing the start lock fails', () => {
  it('reports the release failure instead of started, keeps the started daemon running with its started run record, and keeps the lock file when the start lock cannot be removed after a daemon start', async () => {
    const installed = installation();
    enroll(installed.configDirectory);
    const child = launchedChild();
    lockRemoval.fault = ioError();

    const started = await Effect.runPromise(
      startRecordedDaemon({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installed.env,
        host: host(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          observeListener: async () => ({ kind: 'absent' }),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(started).toEqual({
      kind: 'start-lock-release-failed',
      detail: releaseFailedDetail(installed),
    });
    expect(readDaemonRunRecord(installed.stateDirectory)).toMatchObject({
      kind: 'present',
      record: { pid: 4321, startTimeTicks: '100', end: { kind: 'started' } },
    });
    expect(child.kill).not.toHaveBeenCalled();
    expect(existsSync(installed.lockPath)).toBe(true);
  });

  it('reports the release failure with the error code and what the stop found, and leaves the path in place, when the start lock was replaced by a directory during a stop', async () => {
    const installed = installation();
    writeRunRecord(installed.stateDirectory);

    const stopped = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(installed),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => {
            rmSync(installed.lockPath, { recursive: true });
            mkdirSync(installed.lockPath);
            return undefined;
          },
        },

        dependencies: {
          signal: vi.fn<StopDaemonDependencies['signal']>(),
        },
      }),
    );

    expect(stopped).toEqual({
      kind: 'start-lock-release-failed',
      detail: releaseFailedDetail(installed, 'is a directory, not a regular file'),
      error: 'is a directory, not a regular file',
      stop: { kind: 'not-running' },
    });
    expect(existsSync(installed.lockPath)).toBe(true);
  });

  it('reports a daemon stop release error without an error code as a typed release failure naming the error, not a crash', async () => {
    const installed = installation();
    lockRemoval.fault = new TypeError('release received an invalid path');

    const stopped = await Effect.runPromise(
      stopRecordedDaemon({ installation: installationAt(installed), host: defaultHostFacts }),
    );

    expect(stopped).toMatchObject({
      kind: 'start-lock-release-failed',
      detail: releaseFailedDetail(installed, 'TypeError: release received an invalid path'),
    });
  });

  it('reports a start in progress and sends no signal when the same process stops again after its start lock could not be removed', async () => {
    const installed = installation();
    writeRunRecord(installed.stateDirectory);
    lockRemoval.fault = ioError();
    const failedRelease = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(installed),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => undefined,
        },

        dependencies: {
          signal: vi.fn<StopDaemonDependencies['signal']>(),
        },
      }),
    );
    lockRemoval.fault = undefined;
    const signal = vi.fn<StopDaemonDependencies['signal']>();

    const stopped = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(installed),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: (pid) => (pid === 4321 ? '100' : undefined),
        },

        dependencies: {
          signal,
        },
      }),
    );

    expect([failedRelease.kind, stopped]).toEqual([
      'start-lock-release-failed',
      { kind: 'unavailable', detail: 'another daemon start is in progress' },
    ]);
    expect(signal).not.toHaveBeenCalled();
  });

  it('reports setup admission as unavailable with the release error when the start lock cannot be removed after an unlock refusal', async () => {
    const installed = installation();
    const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launchedChild())));
    lockRemoval.fault = ioError();

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('refused')),
        platform: 'linux',
        env: installed.env,
        publicKey: new Uint8Array(32),
        host: host(),
        dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(true) },
      }),
    );

    expect(prepared).toEqual({
      spawned: false,
      admission: { kind: 'unavailable', detail: releaseFailedDetail(installed) },
      child: undefined,
    });
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('reports setup admission as a start-lock release failure with the release error, hands the kept daemon back to setup, and hands back the start lock that still names this process', async () => {
    const installed = installation();
    const child = launchedChild([null, null, null, await admittingDescriptor(installed.root)]);
    lockRemoval.fault = ioError();

    const prepared = await Effect.runPromise(
      prepareDaemonAdmission({
        readUnlockPassphrase: unlocked,
        platform: 'linux',
        env: installed.env,
        publicKey: new Uint8Array(32),
        host: host(),
        dependencies: {
          spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
          waitForReady: () => Effect.succeed(true),
        },
      }),
    );

    expect(prepared.admission).toEqual({
      kind: 'start-lock-release-failed',
      detail: releaseFailedDetail(installed),
      retainedStartLock: {
        stateDirectory: installed.stateDirectory,
        lock: matching.any(HeldProcessLock),
      },
    });
    expect(prepared.spawned).toBe(true);
    expect(prepared.child).toBe(child);
    expect(readFileSync(installed.lockPath, 'utf8')).toBe(lockNamingThisProcess());
  });
});

describe('daemon lifecycle when another holder replaced the start lock', () => {
  it('keeps a replacement holder lock and reports the stop result when another holder replaced the start lock during a stop', async () => {
    const installed = installation();
    writeRunRecord(installed.stateDirectory);
    const replacement = `${JSON.stringify({ pid: 999_999 })}\n`;

    const stopped = await Effect.runPromise(
      stopRecordedDaemon({
        installation: installationAt(installed),
        host: {
          bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
          processStartTime: () => {
            writeFileSync(installed.lockPath, replacement);
            return undefined;
          },
        },

        dependencies: {
          signal: vi.fn<StopDaemonDependencies['signal']>(),
        },
      }),
    );

    expect(stopped).toEqual({ kind: 'not-running' });
    expect(readFileSync(installed.lockPath, 'utf8')).toBe(replacement);
  });
});

const setupLoginPassphrase = randomBytes(18).toString('base64url');

const setupInstallation = () => {
  const installed = installation();
  const tmp = path.join(installed.root, 'tmp');
  mkdirSync(tmp, { mode: 0o700 });
  const unlockFile = path.join(installed.root, 'setup-unlock');
  writeFileSync(unlockFile, randomBytes(18).toString('base64url'), { mode: 0o600 });
  return {
    ...installed,
    unlockFile,
    env: {
      ...installed.env,
      TMPDIR: tmp,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(
        installed.stateDirectory,
        'protected-secrets.enc.json',
      ),
      PATH: process.env.PATH,
    } satisfies NodeJS.ProcessEnv,
  };
};

const runRealSetup = async (
  installed: ReturnType<typeof setupInstallation>,
  spawnSetupDaemon?: SpawnDaemon,
) => {
  let out = '';
  let err = '';
  const code = await runIntegrationArgv(
    [
      'setup',
      '--route',
      'global',
      '--recovery-codes',
      'decline',
      '--unlock-secret-fd',
      String(openSync(installed.unlockFile, 'r')),
      '--automation',
    ],
    {
      stdin: Readable.from([Buffer.from(`${setupLoginPassphrase}\n`)]) as SecretInputStream,
      stdout: sink((chunk) => {
        out += chunk;
      }),
      stderr: sink((chunk) => {
        err += chunk;
      }),
      env: installed.env,
      platform: 'linux',
      stdinIsTTY: false,
      ...(spawnSetupDaemon === undefined ? {} : { spawnSetupDaemon }),
    },
  );
  const line = out
    .trim()
    .split('\n')
    .find((entry) => entry.startsWith('{'));
  const parsed: unknown = JSON.parse(line ?? 'null');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const recordedDaemonPidIfAny = (stateDirectory: string): number | undefined => {
  const stored = readDaemonRunRecord(stateDirectory);
  return stored.kind === 'present' && 'pid' in stored.record ? stored.record.pid : undefined;
};

const recordedDaemonPid = (stateDirectory: string): number => {
  const pid = recordedDaemonPidIfAny(stateDirectory);
  if (pid === undefined) throw new Error('setup recorded no daemon process');
  return pid;
};

const ownStartTime = (): string => {
  const stat = readFileSync('/proc/self/stat', 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
};

const lockNamingThisProcess = (): string =>
  `${JSON.stringify({ pid: process.pid, startTime: ownStartTime() })}\n`;

const killRecordedDaemon = (stateDirectory: string): void => {
  const stored = readDaemonRunRecord(stateDirectory);
  if (stored.kind === 'present' && 'pid' in stored.record)
    signalProcess({ pid: stored.record.pid, startTime: stored.record.startTimeTicks }, 'SIGKILL');
};

const failedSetupResult = (installed: ReturnType<typeof setupInstallation>) => ({
  kind: 'command-failed',
  code: 'CONNECTION_FAILURE',
  message: releaseFailedDetail(installed),
});

const withSetupFailingLockRemoval = async (
  failures: number,
  check: (
    installed: ReturnType<typeof setupInstallation>,
    failed: Awaited<ReturnType<typeof runRealSetup>>,
  ) => Promise<void> | void,
): Promise<void> => {
  const installed = setupInstallation();
  try {
    lockRemoval.fault = ioError();
    lockRemoval.failuresLeft = failures;
    await check(installed, await runRealSetup(installed));
  } finally {
    killRecordedDaemon(installed.stateDirectory);
  }
};

describe('stendar setup cleanup of the daemon it started when only the first start-lock removal fails', () => {
  it('exits 4 with the release error and stops the admitted daemon it kept, without reporting that it could not be stopped', async () => {
    await withSetupFailingLockRemoval(1, (installed, failed) => {
      const daemonPid = recordedDaemonPid(installed.stateDirectory);

      expect([failed.code, failed.result], failed.err).toEqual([4, failedSetupResult(installed)]);
      expect(failed.err).not.toContain('could not be stopped');
      expect(processRunning(daemonPid)).toBe(false);
      expect(readDaemonRunRecord(installed.stateDirectory)).toMatchObject({
        kind: 'present',
        record: { pid: daemonPid, end: { kind: 'stopped' } },
      });
    });
  }, 240_000);

  it('removes the start lock on its retried release, so the next setup enrolls', async () => {
    await withSetupFailingLockRemoval(1, async (installed) => {
      const lockRemoved = !existsSync(installed.lockPath);

      const again = await runRealSetup(installed);

      expect(lockRemoved).toBe(true);
      expect(again.code, again.err).toBe(0);
      expect(again.result).toMatchObject({ kind: 'enrolled' });
    });
  }, 240_000);
});

describe('stendar setup cleanup of a daemon it started that never answered admission', () => {
  it('says the daemon start lock could not be released, and not that the daemon could not be stopped, when only the stop after the failed setup cannot release that lock', async () => {
    const installed = setupInstallation();
    lockRemoval.fault = ioError();
    lockRemoval.passesLeft = 1;

    const failed = await runRealSetup(installed, () =>
      Effect.succeed(startCollectingStartupFailure(launchedChild())),
    );

    expect(failed.code, failed.err).toBe(4);
    expect(failed.err.split('\n')).toContain(`The ${releaseFailedDetail(installed)}`);
    expect(failed.err).not.toContain('could not be stopped');
  });

  it('says that the daemon has exited and names what is in the way when another program took the daemon socket meanwhile', async () => {
    const installed = setupInstallation();
    const daemon = launchedChild();

    const failed = await runRealSetup(installed, () =>
      Effect.promise(async () => {
        await listenAt(installed.socketPath);
        return startCollectingStartupFailure(daemon);
      }),
    );

    expect(failed.code, failed.err).toBe(4);
    expect(daemon.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(failed.err.split('\n')).toContain(
      `The daemon that setup started has exited. A program answers on the daemon socket ${installed.socketPath}, but nothing holds the daemon lock. Remove the socket file.`,
    );
    expect(failed.err).not.toContain('could not be stopped');
  });
});

describe('stendar setup cleanup of the daemon it started when every start-lock removal fails', () => {
  it('exits 4 with the release error and no stack trace, and stops the admitted daemon it kept without reporting that it could not be stopped', async () => {
    await withSetupFailingLockRemoval(Number.POSITIVE_INFINITY, (installed, failed) => {
      const daemonPid = recordedDaemonPid(installed.stateDirectory);

      expect([failed.code, failed.result], failed.err).toEqual([4, failedSetupResult(installed)]);
      expect(failed.err).not.toContain('could not be stopped');
      expect(failed.err).not.toMatch(stackFrame);
      expect(processRunning(daemonPid)).toBe(false);
    });
  }, 240_000);

  it('leaves the start lock naming only this process for the next command to reclaim after it exits', async () => {
    await withSetupFailingLockRemoval(Number.POSITIVE_INFINITY, (installed) => {
      expect(readFileSync(installed.lockPath, 'utf8')).toBe(lockNamingThisProcess());
    });
  }, 240_000);
});

const failedReleaseRetainedLock = async (
  installed: ReturnType<typeof installation>,
): Promise<{ readonly child: ChildProcess; readonly retained: RetainedStartLock }> => {
  const child = launchedChild([null, null, null, await admittingDescriptor(installed.root)]);
  lockRemoval.fault = ioError();
  lockRemoval.failuresLeft = 1;
  const prepared = await Effect.runPromise(
    prepareDaemonAdmission({
      readUnlockPassphrase: unlocked,
      platform: 'linux',
      env: installed.env,
      publicKey: new Uint8Array(32),
      host: host(),
      dependencies: {
        spawnDaemon: () => Effect.succeed(startCollectingStartupFailure(child)),
        waitForReady: () => Effect.succeed(true),
      },
    }),
  );
  if (prepared.admission.kind !== 'start-lock-release-failed') {
    throw new Error(`no retained start lock: ${prepared.admission.kind}`);
  }
  return { child, retained: prepared.admission.retainedStartLock };
};

const stopUnderRetainedLock = async (input: {
  readonly installed: ReturnType<typeof installation>;
  readonly child: ChildProcess;
  readonly retained: RetainedStartLock;
}) => {
  const { installed, child, retained } = input;
  const stopped = await Effect.runPromise(
    stopLaunchedDaemon({
      stateDirectory: installed.stateDirectory,
      child,
      settle: () =>
        NoDaemon.onInstallation({
          installation: installationAt(installed),
          host: host({
            processStartTime: () => (child.signalCode === null ? '100' : undefined),
          }),
        }),
      retainedStartLock: retained,
    }),
  );
  return { stopped };
};

const retainedLockWithLaunchedDaemon = async () => {
  const installed = installation();
  return { installed, ...(await failedReleaseRetainedLock(installed)) };
};

describe('setup cleanup stop under the start lock that this process could not release', () => {
  it('stops the daemon that setup started and removes the start lock while the lock still names this process', async () => {
    const launched = await retainedLockWithLaunchedDaemon();
    const { installed, child } = launched;

    const { stopped } = await stopUnderRetainedLock(launched);

    expect(stopped).toEqual({ kind: 'stopped', pid: 4321 });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(existsSync(installed.lockPath)).toBe(false);
  });

  it('sends no signal, reports a start in progress, and keeps the replacement lock when another live process holds the start lock', async () => {
    const launched = await retainedLockWithLaunchedDaemon();
    const { installed, child } = launched;
    const replacement = `${JSON.stringify({ pid: process.ppid })}\n`;
    rmSync(installed.lockPath);
    writeFileSync(installed.lockPath, replacement);

    const { stopped } = await stopUnderRetainedLock(launched);

    expect(stopped).toEqual({ kind: 'unavailable', detail: 'another daemon start is in progress' });
    expect(child.kill).not.toHaveBeenCalled();
    expect(readFileSync(installed.lockPath, 'utf8')).toBe(replacement);
  });

  it('takes the start lock again and stops the daemon that setup started when the lock file is gone', async () => {
    const launched = await retainedLockWithLaunchedDaemon();
    const { installed } = launched;
    rmSync(installed.lockPath);

    const { stopped } = await stopUnderRetainedLock(launched);

    expect(stopped).toEqual({ kind: 'stopped', pid: 4321 });
    expect(existsSync(installed.lockPath)).toBe(false);
  });

  it('reports a start-lock path it cannot read as start-lock-unavailable and sends no signal', async () => {
    const launched = await retainedLockWithLaunchedDaemon();
    const { installed, child } = launched;
    rmSync(installed.lockPath);
    mkdirSync(installed.lockPath);

    const { stopped } = await stopUnderRetainedLock(launched);

    expect(stopped).toMatchObject({ kind: 'start-lock-unavailable' });
    expect(child.kill).not.toHaveBeenCalled();
    expect(existsSync(installed.lockPath)).toBe(true);
  });
});
