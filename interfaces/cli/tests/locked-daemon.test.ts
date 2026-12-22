import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer as createTlsServer } from 'node:tls';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readHostBootIdentity,
  readProcessStartTime,
  recordEncryptedFileCustody,
  writeDaemonLeftovers,
  writeDaemonRunRecord,
  writeEnrollmentClient,
  type LaunchedDaemonRunRecord,
  type UnlaunchedDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import { signalProcess, stopProcess } from '@stendar/control/resources/process-signal';
import cliPackage from '../package.json' with { type: 'json' };
import { attemptComposedDaemonStartLock } from '../src/integration/child-env.js';
import {
  spawnEnrollmentDaemonAs,
  unlockRecordedDaemon,
  type LockedSpawnInput,
  type SpawnedDaemon,
  type SpawnInput,
  type SpawnLockedDaemon,
} from '../src/integration/daemon-launch.js';
import { findingsOf } from '../src/integration/daemon-presence.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { systemPaths, type SystemHost } from '../src/integration/system-install.js';
import { matching } from '../../../tests/matchers.js';
import { CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL } from '@stendar/client-protocol';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { tlsIdentity, writeTrust } from './owned-human-harness.js';
import { leaveStaleSocket, listenOnSocket, type SocketListener } from './daemon-socket-listener.js';
import { TypedTerminal } from './passphrase-terminal-harness.js';
import { compileDiagnostics } from './type-probe.js';
import { unexpectedWarning } from './unexpected-warning.js';

const unlockFailures = compileDiagnostics(
  `import type { Effect } from 'effect';
import { unlockFailedStopped } from './unlock-failure.js';
import { unlockRecordedDaemon } from './daemon-launch.js';
import type { Quiet } from './daemon-presence.js';
declare const quiet: Quiet;
type NotRelocked = Extract<
  Effect.Success<ReturnType<typeof unlockRecordedDaemon>>,
  { readonly kind: 'unlock-failed'; readonly relocked: false }
>;
const failure = {
  kind: 'unlock-failed',
  reason: 'unlock_passphrase_rejected',
  detail: 'unlock passphrase rejected',
  relocked: false,
  relockReason: 'unavailable',
  relockDetail: 'the locked relaunch failed',
} as const;`,
  {
    returnedAbsent: `export const result: NotRelocked = { ...failure, ...quiet, runState: 'failed_to_start', nothingRuns: true };`,
    returnedAbsentUnproven: `export const result: NotRelocked = { ...failure, runState: 'failed_to_start', nothingRuns: true };`,
    returnedRunningUnconfirmed: `export const result: NotRelocked = { ...failure, runState: 'running', nothingRuns: false };`,
    returnedUnknownUnconfirmed: `export const result: NotRelocked = { ...failure, runState: 'unknown', runStateDetail: 'no answer', nothingRuns: false };`,
    returnedAbsentUnconfirmed: `export const result: NotRelocked = { ...failure, runState: 'stopped', nothingRuns: false };`,
    returnedRunning: `export const result: NotRelocked = { ...failure, ...quiet, runState: 'running', nothingRuns: true };`,
    returnedUnknown: `export const result: NotRelocked = { ...failure, ...quiet, runState: 'unknown', runStateDetail: 'no answer', nothingRuns: true };`,
    renderedAbsent: `export const text = unlockFailedStopped({ ...quiet, relockDetail: 'the locked relaunch failed', runState: 'stopped', nothingRuns: true });`,
    renderedAbsentUnproven: `export const text = unlockFailedStopped({ relockDetail: 'the locked relaunch failed', runState: 'stopped', nothingRuns: true });`,
    renderedRunning: `export const text = unlockFailedStopped({ ...quiet, relockDetail: 'the locked relaunch failed', runState: 'running', nothingRuns: true });`,
    renderedUnknown: `export const text = unlockFailedStopped({ ...quiet, relockDetail: 'the locked relaunch failed', runState: 'unknown', runStateDetail: 'no answer', nothingRuns: true });`,
  },
);

const roots: string[] = [];
const recordPaths: string[] = [];

const stopRecordedProcess = (recordPath: string): void => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'pid' in parsed &&
      'startTimeTicks' in parsed &&
      typeof parsed.pid === 'number' &&
      typeof parsed.startTimeTicks === 'string'
    ) {
      signalProcess({ pid: parsed.pid, startTime: parsed.startTimeTicks }, 'SIGKILL');
    }
  } catch {
    return;
  }
};

afterEach(() => {
  for (const recordPath of recordPaths.splice(0)) stopRecordedProcess(recordPath);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const terminalRequiredText =
  'terminal-required: Run this command yourself in a terminal you opened. Never give the login passphrase, the unlock passphrase, or a key to an agent.';
const unlockPassphrase = 'stendar-locked-start-unlock-passphrase';
const secretText =
  'Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent.';

type UserProfile = 'same-user' | 'agent-computer';

const installation = (profile: UserProfile = 'same-user') => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-locked-'));
  roots.push(root);
  for (const directory of ['config', 'state', 'home', 'tmp']) {
    mkdirSync(path.join(root, directory), { mode: 0o700 });
  }
  const config = path.join(root, 'config');
  const state = path.join(root, 'state');
  if (profile === 'agent-computer') {
    writeFileSync(
      path.join(config, 'install-profile.json'),
      `${JSON.stringify({ version: 'install-profile.v1', profile, stateDirectory: state })}\n`,
    );
  }
  recordEncryptedFileCustody(config);
  writeEnrollmentClient(config, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_locked_daemon',
    receipt: { kind: 'enrolled' },
  });
  const recordPath = path.join(state, 'daemon-process.json');
  recordPaths.push(recordPath);
  return {
    root,
    state,
    socketPath: path.join(state, 'ipc', 'runtime.sock'),
    markerPath: path.join(state, 'ipc', 'runtime-locked'),
    env: {
      HOME: path.join(root, 'home'),
      TMPDIR: path.join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(state, 'protected-secrets.enc.json'),
      PATH: process.env.PATH,
    } satisfies NodeJS.ProcessEnv,
  };
};

type Installation = ReturnType<typeof installation>;

class CountedInput extends Readable implements SecretInputStream {
  reads = 0;
  private readonly content: string;
  constructor(content: string) {
    super();
    this.content = content;
  }
  override _read(): void {
    this.reads += 1;
    this.push(Buffer.from(this.content));
    this.push(null);
  }
}

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdin?: SecretInputStream;
    readonly stdinIsTTY?: boolean;
    readonly systemHost?: SystemHost;
    readonly host?: HostFacts;
    readonly spawnRelockedDaemon?: SpawnLockedDaemon;
  },
) => {
  let out = '';
  let err = '';
  let code = 0;
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const returned = await runIntegrationArgv(argv, {
    stdin: input.stdin ?? new CountedInput(''),
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    setExitCode: (next) => {
      code = next;
    },
    env: input.env,
    platform: 'linux',
    stdinIsTTY: input.stdinIsTTY ?? false,
    ...(input.systemHost === undefined ? {} : { systemHost: input.systemHost }),
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.spawnRelockedDaemon === undefined
      ? {}
      : { spawnRelockedDaemon: input.spawnRelockedDaemon }),
    nodeEngineRange: cliPackage.engines.node,
  });
  const lines = out.trim().split('\n');
  const parsed: unknown = JSON.parse(lines.at(-1) ?? 'null');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code: returned === 0 ? code : returned, result, err };
};

const unlockDescriptor = (installed: Installation, text: string = unlockPassphrase): string => {
  const file = path.join(installed.root, `unlock-${String(Date.now())}-${String(Math.random())}`);
  writeFileSync(file, text, { mode: 0o600 });
  return String(openSync(file, 'r'));
};

const startUnlocked = (installed: Installation) =>
  run(['daemon', 'start', '--unlock-secret-fd', unlockDescriptor(installed), '--automation'], {
    env: installed.env,
  });

const startLocked = (installed: Installation, stdin?: SecretInputStream) =>
  run(['daemon', 'start', '--locked'], { env: installed.env, ...(stdin ? { stdin } : {}) });

const runStateOf = async (installed: Installation): Promise<unknown> =>
  (await run(['daemon', 'status'], { env: installed.env })).result;

const runStatePartOf = async (installed: Installation): Promise<unknown> => {
  const { result } = await run(['doctor'], { env: installed.env });
  const parts =
    typeof result === 'object' &&
    result !== null &&
    'parts' in result &&
    Array.isArray(result.parts)
      ? (result.parts as unknown[])
      : [];
  return parts.find(
    (part) =>
      typeof part === 'object' && part !== null && 'kind' in part && part.kind === 'run_state',
  );
};

const lockedStatus = { kind: 'daemon-status', runState: 'locked', bootIdentity: 'known' };

const lockedPart = {
  kind: 'run_state',
  state: 'locked',
  cause: 'locked',
  needsAction: true,
  step: `Run \`stendar daemon unlock\` and type the unlock passphrase. ${secretText}`,
};

const startedAndStopped = async (): Promise<Installation> => {
  const installed = installation();
  const started = await startUnlocked(installed);
  if (started.code !== 0) throw new Error(`daemon start failed: ${started.err}`);
  const stopped = await run(['daemon', 'stop'], { env: installed.env });
  if (stopped.code !== 0) throw new Error(`daemon stop failed: ${stopped.err}`);
  return installed;
};

const startLockIsFree = async (installed: Installation): Promise<boolean> => {
  const attempt = await attemptComposedDaemonStartLock(installed.state);
  if (attempt.kind !== 'held') return false;
  await attempt.lock.release();
  return true;
};

const recordedProcessOf = (installed: Installation): { pid: number; startTime: string } => {
  const parsed: unknown = JSON.parse(
    readFileSync(path.join(installed.state, 'daemon-process.json'), 'utf8'),
  );
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('pid' in parsed) ||
    !('startTimeTicks' in parsed) ||
    typeof parsed.pid !== 'number' ||
    typeof parsed.startTimeTicks !== 'string'
  ) {
    throw new Error('no recorded daemon process');
  }
  return { pid: parsed.pid, startTime: parsed.startTimeTicks };
};

const unlockAtTerminal = (installed: Installation, typed: string = unlockPassphrase) => {
  const terminal = new TypedTerminal([typed]);
  return run(['daemon', 'unlock'], { env: installed.env, stdin: terminal, stdinIsTTY: true }).then(
    (result) => ({ ...result, terminal }),
  );
};

const unlockWithWrongPassphrase = (
  installed: Installation,
  spawnLockedDaemon: (input: LockedSpawnInput) => Effect.Effect<SpawnedDaemon, unknown>,
) =>
  Effect.runPromise(
    unlockRecordedDaemon({
      warnUnsettled: unexpectedWarning,
      platform: 'linux',
      env: installed.env,
      readUnlockPassphrase: Effect.succeed({
        kind: 'unlock',
        bytes: Buffer.from('a-wrong-unlock-passphrase', 'utf8'),
      }),
      dependencies: { spawnLockedDaemon },
    }),
  );

const childThatNeverExits = (): ChildProcess => {
  const child = Object.assign(new EventEmitter(), {
    pid: 4_194_303,
    exitCode: null,
    signalCode: null,
    stdio: [],
    unref: () => undefined,
    kill: () => true,
  });
  return child as unknown as ChildProcess;
};

const childThatExited = (): ChildProcess =>
  Object.assign(childThatNeverExits(), { exitCode: 1 }) as unknown as ChildProcess;

const hostThatCannotReadAProcess = (): {
  readonly host: HostFacts;
  readonly hide: (pid: number) => void;
} => {
  const hidden = new Set<number>();
  return {
    host: {
      ...defaultHostFacts,
      processStartTime: (pid) =>
        hidden.has(pid) ? undefined : defaultHostFacts.processStartTime(pid),
    },
    hide: (pid) => {
      hidden.add(pid);
    },
  };
};

const hostThatNeverSeesAnExit = (known: number, startedIndex: number): HostFacts => {
  const started: number[] = [];
  let remembered: { pid: number; startTime: string } | undefined;
  return {
    ...defaultHostFacts,
    processStartTime: (pid) => {
      if (remembered?.pid === pid) return remembered.startTime;
      const current = readProcessStartTime(pid);
      if (pid === known || started.includes(pid)) return current;
      started.push(pid);
      if (started.length - 1 === startedIndex && current !== undefined) {
        remembered = { pid, startTime: current };
      }
      return current;
    },
  };
};

const processReadError = (): never => {
  throw Object.assign(new Error('the process table could not be read for this test'), {
    code: 'EIO',
  });
};

const hostThatFailsWhenArmed = (): { readonly host: HostFacts; readonly arm: () => void } => {
  let armed = false;
  return {
    host: {
      ...defaultHostFacts,
      bootIdentity: () => (armed ? processReadError() : defaultHostFacts.bootIdentity()),
      processStartTime: (pid) =>
        armed ? processReadError() : defaultHostFacts.processStartTime(pid),
    },
    arm: () => {
      armed = true;
    },
  };
};

const hostThatFailsAfterTheRelock = (known: number): HostFacts => {
  const reads = new Map<number, number>();
  let armed = false;
  return {
    ...defaultHostFacts,
    bootIdentity: () => (armed ? processReadError() : defaultHostFacts.bootIdentity()),
    processStartTime: (pid) => {
      if (armed) return processReadError();
      const current = readProcessStartTime(pid);
      if (pid === known) return current;
      reads.set(pid, (reads.get(pid) ?? 0) + 1);
      const relock = [...reads.keys()][1];
      if (relock !== undefined && (reads.get(relock) ?? 0) >= 2) armed = true;
      return current;
    },
  };
};

const inertProcess = (): ChildProcess =>
  spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });

const removeSecretFile = (installed: Installation): void => {
  rmSync(installed.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE, { force: true });
};

const trustRecordOf = (installed: Installation): string =>
  path.join(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, 'installation-trust.json');

const protocolErrorMessage = 'the installation trust is unavailable to this test daemon';

interface ProtocolErrorListener {
  readonly contacts: () => number;
  readonly close: () => Promise<void>;
}

const answerWithProtocolError = async (installed: Installation): Promise<ProtocolErrorListener> => {
  const identity = await tlsIdentity();
  await writeTrust(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, identity);
  rmSync(installed.socketPath, { force: true });
  const body = JSON.stringify({
    kind: 'protocol-error',
    code: 'INSTALLATION_TRUST_UNAVAILABLE',
    message: protocolErrorMessage,
  });
  let contacts = 0;
  const server = createTlsServer(
    {
      SNICallback: (_serverName, callback) => {
        callback(null, identity.secureContext);
      },
      minVersion: 'TLSv1.3',
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
    },
    (socket) => {
      contacts += 1;
      socket.once('data', () => {
        socket.end(
          `HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${body}`,
        );
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(installed.socketPath, () => {
      resolve();
    });
  });
  return {
    contacts: () => contacts,
    close: () =>
      new Promise((closed) => {
        server.close(() => {
          closed();
        });
      }),
  };
};

const unstartableLaunch = (
  installed: Installation,
  then: () => void | Promise<void>,
): ((input: SpawnInput | LockedSpawnInput) => Effect.Effect<SpawnedDaemon, unknown>) => {
  const notAFolder = path.join(installed.root, `not-a-folder-${randomUUID()}`);
  writeFileSync(notAFolder, '');
  return (input) =>
    spawnEnrollmentDaemonAs(undefined)({
      ...input,
      stateDirectory: path.join(notAFolder, 'state'),
    }).pipe(Effect.ensuring(Effect.promise(async () => then())));
};

const unlockAtTerminalAndRelock = (installed: Installation, relock: SpawnLockedDaemon) =>
  run(['daemon', 'unlock'], {
    env: installed.env,
    stdin: new TypedTerminal(['a-wrong-unlock-passphrase']),
    stdinIsTTY: true,
    spawnRelockedDaemon: relock,
  });

const runningProcess = async (): Promise<ChildProcess> => {
  const child = inertProcess();
  await vi.waitFor(() => {
    expect(readProcessStartTime(child.pid ?? 0)).toBeDefined();
  });
  return child;
};

const recordNaming = (
  child: ChildProcess,
  identity: { readonly startTimeTicks?: string; readonly bootId?: string } = {},
): LaunchedDaemonRunRecord => {
  const pid = child.pid ?? 0;
  return {
    version: 'daemon-process.v1',
    boot:
      identity.bootId === undefined
        ? readHostBootIdentity()
        : { kind: 'known', id: identity.bootId },
    pid,
    startTimeTicks: identity.startTimeTicks ?? readProcessStartTime(pid) ?? '0',
    startedAt: new Date().toISOString(),
    end: { kind: 'started' },
  };
};

const exitedProcessRecord = async (): Promise<LaunchedDaemonRunRecord> => {
  const child = await runningProcess();
  const record = recordNaming(child);
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      resolve();
    });
  });
  child.kill('SIGKILL');
  await exited;
  return record;
};

const unlaunchedRecord = (): UnlaunchedDaemonRunRecord => ({
  version: 'daemon-process.v1',
  boot: readHostBootIdentity(),
  startedAt: new Date().toISOString(),
  end: { kind: 'failed_to_start', reason: 'untyped' },
});

const nothingLeft = { runState: 'stopped', nothingRuns: true } as const;
const launchedNotSeen = {
  runState: 'unknown',
  runStateDetail: 'a process that this command launched was not seen to exit',
  nothingRuns: false,
} as const;

const stoppedRecord = (): LaunchedDaemonRunRecord => ({
  version: 'daemon-process.v1',
  boot: readHostBootIdentity(),
  pid: 4_194_303,
  startTimeTicks: '1',
  startedAt: new Date().toISOString(),
  end: { kind: 'stopped' },
});

describe('stendar daemon start --locked', () => {
  it.each(['same-user', 'agent-computer'] as const)(
    'on the %s profile, starts the daemon locked without reading a passphrase, opens nothing, and status and doctor say how to unlock it',
    async (profile) => {
      const installed = installation(profile);
      const stdin = new CountedInput(`${unlockPassphrase}\n`);

      const started = await startLocked(installed, stdin);

      expect(started.code, started.err).toBe(0);
      expect(started.result).toMatchObject({ kind: 'locked' });
      expect(started.err).toContain('stendar daemon unlock');
      expect(stdin.reads).toBe(0);
      expect(existsSync(installed.markerPath)).toBe(true);
      expect(existsSync(installed.socketPath)).toBe(false);
      expect(existsSync(path.join(installed.state, 'product.sqlite'))).toBe(false);
      expect(existsSync(installed.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE)).toBe(false);
      expect(await runStateOf(installed)).toEqual(lockedStatus);
      expect(await runStatePartOf(installed)).toEqual(lockedPart);

      const again = await startLocked(installed);
      expect(again.code, again.err).toBe(0);
      expect(again.result).toMatchObject({ kind: 'already-locked' });

      const plain = await startUnlocked(installed);
      expect(plain.code).toBe(2);
      expect(plain.err).toContain('stendar daemon unlock');
      expect(await runStateOf(installed)).toEqual(lockedStatus);

      const stopped = await run(['daemon', 'stop'], { env: installed.env });
      expect(stopped.code, stopped.err).toBe(0);
      expect(existsSync(installed.markerPath)).toBe(false);
      expect(await runStateOf(installed)).toMatchObject({ runState: 'stopped' });
    },
    120_000,
  );

  it('refuses --locked while an unlocked daemon runs, without reading input or changing the daemon', async () => {
    const installed = await startedAndStopped();
    expect((await startUnlocked(installed)).code).toBe(0);
    const before = recordedProcessOf(installed);
    const stdin = new CountedInput(`${unlockPassphrase}\n`);

    const refused = await startLocked(installed, stdin);

    expect(refused.code).toBe(2);
    expect(refused.result).toMatchObject({ kind: 'command-failed', code: 'running_unlocked' });
    expect(refused.err).toContain('stendar daemon stop');
    expect(stdin.reads).toBe(0);
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(recordedProcessOf(installed)).toEqual(before);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'running' });
  }, 180_000);

  it('refuses a start at a terminal while a locked daemon runs, without prompting or changing the daemon', async () => {
    const installed = installation();
    expect((await startLocked(installed)).code).toBe(0);
    const before = recordedProcessOf(installed);
    const terminal = new TypedTerminal([unlockPassphrase]);

    const refused = await run(['daemon', 'start'], {
      env: installed.env,
      stdin: terminal,
      stdinIsTTY: true,
    });

    expect(refused.code).toBe(2);
    expect(refused.err).toContain('stendar daemon unlock');
    expect(refused.err).not.toContain('Unlock passphrase: ');
    expect(terminal.rawModes).toEqual([]);
    expect(recordedProcessOf(installed)).toEqual(before);
    expect(await runStateOf(installed)).toEqual(lockedStatus);
  }, 120_000);

  it('refuses an unlock passphrase descriptor or the automation flag beside --locked', async () => {
    const installed = installation();

    const withDescriptor = await run(
      ['daemon', 'start', '--locked', '--unlock-secret-fd', unlockDescriptor(installed)],
      { env: installed.env },
    );
    const withAutomation = await run(['daemon', 'start', '--locked', '--automation'], {
      env: installed.env,
    });

    expect(withDescriptor.code).toBe(2);
    expect(withAutomation.code).toBe(2);
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'never_started' });
  });

  it('points the person at --locked when a start without a terminal cannot read the unlock passphrase', async () => {
    const installed = installation();
    const stdin = new CountedInput(`${unlockPassphrase}\n`);

    const refused = await run(['daemon', 'start'], { env: installed.env, stdin });

    expect(refused.code).toBe(2);
    expect(refused.err).toContain(terminalRequiredText);
    expect(refused.err).toContain('stendar daemon start --locked');
    expect(stdin.reads).toBe(0);
  });

  it('refuses --locked on the system profile and points to the system service', async () => {
    const installed = installation();
    const systemHost: SystemHost = {
      installed: () => true,
      uid: () => 0,
      superuser: 0,
      arch: 'x64',
      glibc: true,
      paths: { ...systemPaths, lockMarkerPath: path.join(installed.root, 'runtime-locked') },
      run: async () => ({ code: 127, stdout: '' }),
      chown: () => undefined,
    };

    const refused = await run(['daemon', 'start', '--locked'], { env: installed.env, systemHost });

    expect(refused.code).toBe(2);
    expect(refused.err).toContain('sudo stendar daemon start');
    expect(existsSync(systemHost.paths.lockMarkerPath)).toBe(false);
  });
});

describe('stendar daemon unlock on a user profile', () => {
  it('unlocks a locked daemon with the unlock passphrase typed at the terminal', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const terminal = new TypedTerminal([unlockPassphrase]);

    const unlocked = await run(['daemon', 'unlock'], {
      env: installed.env,
      stdin: terminal,
      stdinIsTTY: true,
    });

    expect(unlocked.code, unlocked.err).toBe(0);
    expect(unlocked.result).toMatchObject({ kind: 'unlocked' });
    expect(unlocked.err).toContain('Unlock passphrase: ');
    expect(terminal.rawModes).toEqual([true, false]);
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'running' });

    const again = await run(['daemon', 'unlock'], { env: installed.env });
    expect(again.code, again.err).toBe(0);
    expect(again.result).toEqual({ kind: 'already-unlocked' });
    expect(again.err).not.toContain('Unlock passphrase: ');
  }, 180_000);

  it('refuses a piped unlock passphrase, leaves stdin unread and the daemon locked', async () => {
    const installed = installation();
    expect((await startLocked(installed)).code).toBe(0);
    const stdin = new CountedInput(`${unlockPassphrase}\n`);

    const refused = await run(['daemon', 'unlock'], { env: installed.env, stdin });

    expect(refused.code).toBe(2);
    expect(refused.err).toContain(terminalRequiredText);
    expect(stdin.reads).toBe(0);
    expect(await runStateOf(installed)).toEqual(lockedStatus);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 120_000);

  it.each([
    {
      cause: 'a wrong unlock passphrase',
      typed: 'a-wrong-unlock-passphrase',
      prepare: (_installed: Installation) => undefined,
      reason: 'unlock_passphrase_rejected',
      said: 'unlock passphrase rejected',
    },
    {
      cause: 'a missing secret file',
      typed: unlockPassphrase,
      prepare: removeSecretFile,
      reason: 'custody_file_missing',
      said: 'custody_file_missing',
    },
  ])(
    'after $cause, locks the daemon again, names the reason in its own result and releases the start lock',
    async ({ typed, prepare, reason, said }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      prepare(installed);

      const failed = await unlockAtTerminal(installed, typed);

      expect(failed.code).toBe(2);
      expect(failed.result).toMatchObject({ kind: 'unlock-failed', reason, relocked: true });
      expect(failed.err).toContain(said);
      expect(failed.err).toContain('locked again');
      expect(failed.err).toContain('stendar daemon unlock');
      expect(failed.err).not.toContain('stendar doctor');
      expect(failed.err).not.toContain(typed);
      expect(await runStateOf(installed)).toEqual(lockedStatus);
      expect(existsSync(installed.markerPath)).toBe(true);
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it.each([
    {
      cause: 'a wrong unlock passphrase',
      typed: 'a-wrong-unlock-passphrase',
      prepare: (_installed: Installation) => undefined,
      reason: 'unlock_passphrase_rejected',
      said: 'unlock passphrase rejected',
    },
    {
      cause: 'a missing secret file',
      typed: unlockPassphrase,
      prepare: removeSecretFile,
      reason: 'custody_file_missing',
      said: 'custody_file_missing',
    },
  ])(
    'after $cause and a failed locked start, names both reasons, says nothing runs and releases the start lock',
    async ({ typed, prepare, reason, said }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      prepare(installed);
      chmodSync(path.dirname(installed.markerPath), 0o755);

      const failed = await unlockAtTerminal(installed, typed);

      expect(failed.code).toBe(2);
      expect(failed.result).toMatchObject({
        kind: 'unlock-failed',
        reason,
        relocked: false,
        relockReason: 'socket_not_private',
        runState: 'failed_to_start',
        nothingRuns: true,
      });
      expect(failed.err).toContain(said);
      expect(failed.err).toContain(
        'did not start locked again: Another user owns the daemon socket',
      );
      expect(failed.err).toContain('Nothing runs now.');
      expect(failed.err).toContain('stendar daemon start --locked');
      expect(failed.err).not.toContain('stendar doctor');
      expect(existsSync(installed.markerPath)).toBe(false);
      expect(await runStateOf(installed)).toMatchObject({ runState: 'failed_to_start' });
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it('reports an unreadable run record without reading a passphrase or touching the daemon', async () => {
    const installed = installation();
    expect((await startLocked(installed)).code).toBe(0);
    const before = recordedProcessOf(installed);
    writeFileSync(path.join(installed.state, 'daemon-process.json'), 'not a record\n');
    try {
      const refused = await unlockAtTerminal(installed);

      expect(refused.code).toBe(3);
      expect(refused.result).toMatchObject({ kind: 'command-failed', code: 'record_unreadable' });
      expect(refused.err).not.toContain('Unlock passphrase: ');
      expect(refused.terminal.rawModes).toEqual([]);
      expect(existsSync(installed.markerPath)).toBe(true);
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      signalProcess(before, 'SIGKILL');
    }
  }, 120_000);

  it('reports a daemon that neither answers nor holds the lock marker as not responding, without reading a passphrase', async () => {
    const installed = installation();
    expect((await startLocked(installed)).code).toBe(0);
    const before = recordedProcessOf(installed);
    rmSync(installed.markerPath);

    const refused = await unlockAtTerminal(installed);

    expect(refused.code).toBe(3);
    expect(refused.result).toMatchObject({ kind: 'command-failed', code: 'not_responding' });
    expect(refused.err).not.toContain('Unlock passphrase: ');
    expect(refused.terminal.rawModes).toEqual([]);
    expect(recordedProcessOf(installed)).toEqual(before);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 120_000);

  it('starts the daemon unlocked when the locked daemon is already gone once the passphrase is read', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const locked = recordedProcessOf(installed);
    let goneBeforeStop = false;
    const readAfterTheLockedDaemonExits = Effect.tryPromise(async () => {
      signalProcess(locked, 'SIGKILL');
      await vi.waitFor(() => {
        expect(readProcessStartTime(locked.pid)).not.toBe(locked.startTime);
      });
      goneBeforeStop = true;
      return { kind: 'unlock' as const, bytes: Buffer.from(unlockPassphrase, 'utf8') };
    }).pipe(Effect.orDie);

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
        warnUnsettled: unexpectedWarning,
        platform: 'linux',
        env: installed.env,
        readUnlockPassphrase: readAfterTheLockedDaemonExits,
      }),
    );

    expect(goneBeforeStop).toBe(true);
    expect(result).toMatchObject({ kind: 'unlocked' });
    expect(recordedProcessOf(installed).pid).not.toBe(locked.pid);
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'running' });
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('keeps the unlock failure, reports the relock error and claims nothing about processes when starting locked again throws untyped', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
        warnUnsettled: unexpectedWarning,
        platform: 'linux',
        env: installed.env,
        readUnlockPassphrase: Effect.succeed({
          kind: 'unlock',
          bytes: Buffer.from('a-wrong-unlock-passphrase', 'utf8'),
        }),
        dependencies: {
          spawnLockedDaemon: () =>
            Effect.fail(new Error('the locked relaunch broke for this test')),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: 'the locked relaunch broke for this test',
      ...launchedNotSeen,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'failed_to_start' });
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('keeps both reasons and says nothing runs when the locked relaunch cannot create its state folder', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const notAFolder = path.join(installed.root, 'not-a-folder');
    writeFileSync(notAFolder, '');

    const result = await unlockWithWrongPassphrase(installed, (input) =>
      spawnEnrollmentDaemonAs(undefined)({
        ...input,
        stateDirectory: path.join(notAFolder, 'state'),
      }),
    );

    expect(result).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
      runState: 'failed_to_start',
      nothingRuns: true,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('does not claim nothing runs when the last check never reached a listening socket because the trust record is missing', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    let listener: SocketListener | undefined;

    try {
      const result = await unlockWithWrongPassphrase(
        installed,
        unstartableLaunch(installed, async () => {
          rmSync(trustRecordOf(installed));
          listener = await listenOnSocket(installed.socketPath, 'silent');
        }),
      );

      expect(listener?.contacts()).toBe(0);
      expect(result).toEqual({
        kind: 'unlock-failed',
        reason: 'unlock_passphrase_rejected',
        detail: 'unlock passphrase rejected',
        relocked: false,
        relockReason: 'unavailable',
        relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
        runState: 'unknown',
        runStateDetail:
          'the installation trust record could not be read (ENOENT), so the daemon socket was not checked',
        nothingRuns: false,
      });
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      await listener?.close();
    }
  }, 180_000);

  it.each([
    {
      socket: 'a listener it never reached because the trust record is missing',
      answer: 'silent',
      trust: 'missing',
      contacts: 0,
      checked:
        'the installation trust record could not be read (ENOENT), so the daemon socket was not checked',
    },
    {
      socket: 'a listener it never reached because the trust record does not parse',
      answer: 'silent',
      trust: 'malformed',
      contacts: 0,
      checked:
        'the installation trust record could not be read (malformed-record), so the daemon socket was not checked',
    },
    {
      socket: 'a listener that never answers',
      answer: 'silent',
      trust: 'present',
      contacts: 1,
      checked: 'the daemon socket did not answer within 5 seconds',
    },
    {
      socket: 'a listener that closes at once',
      answer: 'closes',
      trust: 'present',
      contacts: 1,
      checked: matching.stringMatching(/^the daemon socket gave no answer: \S/u),
    },
  ] as const)(
    'after the relock fails, sends the person to doctor and never says nothing runs when the daemon socket holds $socket',
    async ({ answer, trust, contacts, checked }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      let listener: SocketListener | undefined;

      try {
        const failed = await unlockAtTerminalAndRelock(
          installed,
          unstartableLaunch(installed, async () => {
            if (trust === 'missing') rmSync(trustRecordOf(installed));
            if (trust === 'malformed') writeFileSync(trustRecordOf(installed), 'not a record\n');
            listener = await listenOnSocket(installed.socketPath, answer);
          }),
        );

        expect(listener?.contacts()).toBe(contacts);
        expect(failed.code).toBe(2);
        expect(failed.result).toEqual({
          kind: 'unlock-failed',
          reason: 'unlock_passphrase_rejected',
          detail: 'unlock passphrase rejected',
          relocked: false,
          relockReason: 'unavailable',
          relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
          runState: 'unknown',
          runStateDetail: checked,
          nothingRuns: false,
        });
        expect(failed.err).toContain('unlock passphrase rejected');
        expect(failed.err).toContain(
          'did not start locked again: the daemon launch could not create the state folder (ENOTDIR)',
        );
        expect(failed.err).toContain('could not confirm that no daemon process runs');
        expect(failed.err).toContain('stendar doctor');
        expect(failed.err).not.toContain('Nothing runs now.');
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        await listener?.close();
      }
    },
    180_000,
  );

  it('holds the start lock while the last check waits on the daemon socket and frees it afterwards', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    let listener: SocketListener | undefined;
    const lockDuringCheck: string[] = [];

    try {
      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, async () => {
          listener = await listenOnSocket(installed.socketPath, 'silent', async () => {
            const attempt = await attemptComposedDaemonStartLock(installed.state);
            lockDuringCheck.push(attempt.kind);
            if (attempt.kind === 'held') await attempt.lock.release();
          });
        }),
      );

      expect(listener?.contacts()).toBe(1);
      expect(lockDuringCheck).toEqual(['busy']);
      expect(failed.result).toMatchObject({
        kind: 'unlock-failed',
        runState: 'unknown',
        runStateDetail: 'the daemon socket did not answer within 5 seconds',
        nothingRuns: false,
      });
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      await listener?.close();
    }
  }, 180_000);

  it.each([
    {
      source: 'the record left by the unlock',
      named: 'after-unlock',
      process: 'exited',
      table: 'readable',
    },
    {
      source: 'the record left by the unlock',
      named: 'after-unlock',
      process: 'exited',
      table: 'unreadable',
    },
    {
      source: 'the record left by the unlock',
      named: 'after-unlock',
      process: 'still runs',
      table: 'unreadable',
    },
    { source: 'the last record', named: 'latest', process: 'exited', table: 'readable' },
    { source: 'the last record', named: 'latest', process: 'exited', table: 'unreadable' },
    { source: 'the last record', named: 'latest', process: 'still runs', table: 'unreadable' },
  ] as const)(
    'when $source names a process that $process and its process table entry is $table, says nothing runs only once the process is gone',
    async ({ named, process: target, table }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const running = target === 'still runs' ? await runningProcess() : undefined;
      const record = running === undefined ? await exitedProcessRecord() : recordNaming(running);
      const { host, hide } = hostThatCannotReadAProcess();

      try {
        const result = await Effect.runPromise(
          unlockRecordedDaemon({
            warnUnsettled: unexpectedWarning,
            platform: 'linux',
            env: installed.env,
            host,
            readUnlockPassphrase: Effect.succeed({
              kind: 'unlock',
              bytes: Buffer.from(unlockPassphrase, 'utf8'),
            }),
            dependencies: {
              spawnDaemon: unstartableLaunch(installed, () => {
                writeDaemonRunRecord(
                  installed.state,
                  named === 'after-unlock' ? record : unlaunchedRecord(),
                );
              }),
              spawnLockedDaemon: unstartableLaunch(installed, () => {
                writeDaemonRunRecord(
                  installed.state,
                  named === 'latest' ? record : unlaunchedRecord(),
                );
                if (table === 'unreadable') hide(record.pid);
              }),
            },
          }),
        );

        expect(result).toMatchObject(
          target === 'exited'
            ? {
                kind: 'unlock-failed',
                relocked: false,
                runState: named === 'latest' ? 'exited_unexpectedly' : 'failed_to_start',
                nothingRuns: true,
              }
            : {
                kind: 'unlock-failed',
                relocked: false,
                runState: 'unknown',
                runStateDetail: `the process table could not show whether daemon process ${String(record.pid)} from the run record still runs`,
                nothingRuns: false,
              },
        );
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        running?.kill('SIGKILL');
      }
    },
    180_000,
  );

  it.each([{ locked: 'still runs' }, { locked: 'exited' }] as const)(
    'when the process table does not show the locked daemon to stop and that daemon $locked, says nothing runs only once it is gone and otherwise starts no other daemon',
    async ({ locked: target }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const locked = recordedProcessOf(installed);
      const { host, hide } = hostThatCannotReadAProcess();
      const replaceRecord = () => {
        writeDaemonRunRecord(installed.state, unlaunchedRecord());
      };

      try {
        const result = await Effect.runPromise(
          unlockRecordedDaemon({
            warnUnsettled: unexpectedWarning,
            platform: 'linux',
            env: installed.env,
            host,
            readUnlockPassphrase: Effect.promise(async () => {
              if (target === 'exited') await stopProcess(locked, { signal: 'SIGKILL' });
              hide(locked.pid);
              return { kind: 'unlock', bytes: Buffer.from(unlockPassphrase, 'utf8') };
            }),
            dependencies: {
              spawnDaemon: unstartableLaunch(installed, replaceRecord),
              spawnLockedDaemon: unstartableLaunch(installed, replaceRecord),
            },
          }),
        );

        expect(result).toMatchObject(
          target === 'exited'
            ? {
                kind: 'unlock-failed',
                relocked: false,
                runState: 'failed_to_start',
                nothingRuns: true,
              }
            : {
                kind: 'run-state-unknown',
                detail: `the process table could not show whether daemon process ${String(locked.pid)} from the run record still runs`,
              },
        );
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        await stopProcess(locked, { signal: 'SIGKILL' });
      }
    },
    180_000,
  );

  it('sends the person to doctor and names the answer when the daemon socket answers the last check with a protocol error', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    let answering: ProtocolErrorListener | undefined;

    try {
      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, async () => {
          answering = await answerWithProtocolError(installed);
        }),
      );

      expect(answering?.contacts()).toBe(1);
      expect(failed.code).toBe(2);
      expect(failed.result).toEqual({
        kind: 'unlock-failed',
        reason: 'unlock_passphrase_rejected',
        detail: 'unlock passphrase rejected',
        relocked: false,
        relockReason: 'unavailable',
        relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
        runState: 'unknown',
        runStateDetail: `the daemon socket answered with INSTALLATION_TRUST_UNAVAILABLE: ${protocolErrorMessage}`,
        nothingRuns: false,
      });
      expect(failed.err).toContain(
        `could not confirm that no daemon process runs (checking for one failed: the daemon socket answered with INSTALLATION_TRUST_UNAVAILABLE: ${protocolErrorMessage})`,
      );
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(failed.err).not.toContain('was not checked');
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      await answering?.close();
    }
  }, 180_000);

  it.each([
    { attempt: 'unlocked start', launch: 'unlocked', child: 'still runs', after: launchedNotSeen },
    { attempt: 'unlocked start', launch: 'unlocked', child: 'exited', after: nothingLeft },
    { attempt: 'locked restart', launch: 'locked', child: 'still runs', after: launchedNotSeen },
    { attempt: 'locked restart', launch: 'locked', child: 'exited', after: nothingLeft },
  ] as const)(
    'when only the $attempt left a process it could not identify and that process $child, says nothing runs only after it exited',
    async ({ launch, child, after }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const unidentified = (): Effect.Effect<SpawnedDaemon, unknown> =>
        Effect.succeed({
          child: child === 'exited' ? childThatExited() : childThatNeverExits(),
          startupFailure: Effect.succeed(undefined),
        });

      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          warnUnsettled: unexpectedWarning,
          platform: 'linux',
          env: installed.env,
          readUnlockPassphrase: Effect.succeed({
            kind: 'unlock',
            bytes: Buffer.from(unlockPassphrase, 'utf8'),
          }),
          dependencies: {
            spawnDaemon:
              launch === 'unlocked' ? unidentified : unstartableLaunch(installed, () => undefined),
            spawnLockedDaemon:
              launch === 'locked' ? unidentified : unstartableLaunch(installed, () => undefined),
          },
        }),
      );

      expect(result).toMatchObject({
        kind: 'unlock-failed',
        relocked: false,
        ...after,
      });
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it.each([
    { socket: 'no socket file', leave: (_socketPath: string) => undefined },
    { socket: 'a socket file nothing listens on', leave: leaveStaleSocket },
  ])(
    'after the relock fails and the daemon socket holds $socket, says nothing runs and how to start again',
    async ({ leave }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);

      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, async () => {
          rmSync(installed.socketPath, { force: true });
          await leave(installed.socketPath);
        }),
      );

      expect(failed.code).toBe(2);
      expect(failed.result).toEqual({
        kind: 'unlock-failed',
        reason: 'unlock_passphrase_rejected',
        detail: 'unlock passphrase rejected',
        relocked: false,
        relockReason: 'unavailable',
        relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
        runState: 'failed_to_start',
        nothingRuns: true,
      });
      expect(failed.err).toContain('Nothing runs now.');
      expect(failed.err).toContain('stendar daemon start --locked');
      expect(failed.err).not.toContain('stendar doctor');
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it('does not claim nothing runs when the run record after the unlock named a running process that a later record replaced', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const named = await runningProcess();

    try {
      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          warnUnsettled: unexpectedWarning,
          platform: 'linux',
          env: installed.env,
          readUnlockPassphrase: Effect.succeed({
            kind: 'unlock',
            bytes: Buffer.from(unlockPassphrase, 'utf8'),
          }),
          dependencies: {
            spawnDaemon: unstartableLaunch(installed, () => {
              writeDaemonRunRecord(installed.state, recordNaming(named));
            }),
            spawnLockedDaemon: unstartableLaunch(installed, () => {
              writeDaemonRunRecord(installed.state, stoppedRecord());
            }),
          },
        }),
      );

      expect(result).toMatchObject({
        kind: 'unlock-failed',
        relocked: false,
        runState: 'unknown',
        runStateDetail: `daemon process ${String(named.pid)} from an earlier start still runs`,
        nothingRuns: false,
      });
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      named.kill('SIGKILL');
    }
  }, 180_000);

  it.each([
    { evidence: 'missing', leave: (recordPath: string) => rmSync(recordPath, { force: true }) },
    { evidence: 'unreadable', leave: (recordPath: string) => writeFileSync(recordPath, '{') },
  ])(
    'does not claim nothing runs when the final run record is $evidence, and keeps both failures',
    async ({ evidence, leave }) => {
      const installed = installation();
      await writeTrust(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, await tlsIdentity());
      const recordPath = path.join(installed.state, 'daemon-process.json');
      const standIn = await runningProcess();
      mkdirSync(path.dirname(installed.markerPath), { recursive: true, mode: 0o700 });
      writeFileSync(installed.markerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
      writeDaemonRunRecord(installed.state, recordNaming(standIn));

      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          warnUnsettled: unexpectedWarning,
          platform: 'linux',
          env: installed.env,
          readUnlockPassphrase: Effect.sync(() => ({
            kind: 'unlock' as const,
            bytes: Buffer.from(unlockPassphrase, 'utf8'),
          })),
          dependencies: {
            spawnDaemon: unstartableLaunch(installed, () => undefined),
            spawnLockedDaemon: unstartableLaunch(installed, () => {
              leave(recordPath);
            }),
          },
        }),
      );

      expect(result).toMatchObject({
        kind: 'unlock-failed',
        detail: matching.stringContaining('could not create the state folder (ENOTDIR)'),
        relocked: false,
        relockDetail: matching.stringContaining('could not create the state folder (ENOTDIR)'),
        nothingRuns: false,
        ...(evidence === 'missing'
          ? { runState: 'unknown', runStateDetail: `the run record ${recordPath} is missing` }
          : { runState: 'record_unreadable' }),
      });
    },
  );

  it('unlocks past a process that it cannot check only when --despite names it, stops nothing, and keeps that process on record', async () => {
    const installed = installation();
    const standIn = await runningProcess();
    const { host, hide } = hostThatCannotReadAProcess();
    const named = recordNaming(standIn);
    writeDaemonRunRecord(installed.state, named);
    hide(named.pid);
    const unlock = (despite: readonly string[]) =>
      Effect.runPromise(
        unlockRecordedDaemon({
          warnUnsettled: unexpectedWarning,
          platform: 'linux',
          env: installed.env,
          host,
          despite,
          readUnlockPassphrase: Effect.sync(() => ({
            kind: 'unlock' as const,
            bytes: Buffer.from(unlockPassphrase, 'utf8'),
          })),
          dependencies: {
            spawnDaemon: unstartableLaunch(installed, () => undefined),
            spawnLockedDaemon: unstartableLaunch(installed, () => undefined),
          },
        }),
      );
    try {
      expect(await unlock(['socket'])).toMatchObject({ kind: 'run-state-unknown' });
      expect(await unlock([`process:${String(named.pid)}`])).toMatchObject({
        kind: 'unlock-failed',
        relocked: false,
        nothingRuns: false,
      });
      expect(readProcessStartTime(named.pid)).toBeDefined();
      expect(
        JSON.parse(readFileSync(path.join(installed.state, 'daemon-unsettled.json'), 'utf8')),
      ).toMatchObject({
        runs: [{ pid: named.pid }],
        choices: [{ command: 'unlock', despite: `process:${String(named.pid)}` }],
      });
    } finally {
      standIn.kill('SIGKILL');
    }
  });

  it('goes on with a warning, and keeps that process on record, when it finds a process that it cannot check only after it stopped the locked daemon', async () => {
    const installed = installation();
    const locked = await runningProcess();
    const leftover = await runningProcess();
    const { host, hide } = hostThatCannotReadAProcess();
    const kept = recordNaming(leftover);
    mkdirSync(path.dirname(installed.markerPath), { recursive: true, mode: 0o700 });
    writeFileSync(installed.markerPath, '{"version":"runtime-lock.v1"}\n', { mode: 0o600 });
    writeDaemonRunRecord(installed.state, recordNaming(locked));
    writeDaemonLeftovers(installed.state, { runs: [kept], choices: [] });
    hide(kept.pid);
    const warned: string[] = [];
    let unlocks = 0;

    try {
      const result = await Effect.runPromise(
        unlockRecordedDaemon({
          warnUnsettled: (unsettled) => {
            warned.push(...findingsOf(unsettled));
          },
          platform: 'linux',
          env: installed.env,
          host,
          readUnlockPassphrase: Effect.sync(() => ({
            kind: 'unlock' as const,
            bytes: Buffer.from(unlockPassphrase, 'utf8'),
          })),
          dependencies: {
            spawnDaemon: unstartableLaunch(installed, () => {
              unlocks += 1;
            }),
            spawnLockedDaemon: unstartableLaunch(installed, () => undefined),
          },
        }),
      );

      expect(locked.signalCode).toBe('SIGTERM');
      expect(unlocks).toBe(1);
      expect(warned).toEqual([`process:${String(kept.pid)}`]);
      expect(result).toMatchObject({ kind: 'unlock-failed', nothingRuns: false });
      expect(
        JSON.parse(readFileSync(path.join(installed.state, 'daemon-unsettled.json'), 'utf8')),
      ).toMatchObject({ runs: [{ pid: kept.pid }] });
    } finally {
      locked.kill('SIGKILL');
      leftover.kill('SIGKILL');
    }
  });

  it('does not claim nothing runs when the last run record names a process that still runs', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const named = await runningProcess();

    try {
      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, () => {
          writeDaemonRunRecord(installed.state, recordNaming(named));
        }),
      );

      expect(failed.code).toBe(2);
      expect(failed.result).toMatchObject({
        kind: 'unlock-failed',
        relocked: false,
        runState: 'not_responding',
        nothingRuns: false,
      });
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      named.kill('SIGKILL');
    }
  }, 180_000);

  it.each([
    {
      recorded: 'a reused process ID',
      identity: { startTimeTicks: '1' },
      runState: 'exited_unexpectedly',
    },
    {
      recorded: 'a process from an earlier boot',
      identity: { bootId: randomUUID() },
      runState: 'not_started_since_restart',
    },
  ])(
    'says nothing runs when the last run record names $recorded and nothing answers',
    async ({ identity, runState }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const other = await runningProcess();

      try {
        const failed = await unlockAtTerminalAndRelock(
          installed,
          unstartableLaunch(installed, () => {
            writeDaemonRunRecord(installed.state, recordNaming(other, identity));
          }),
        );

        expect(failed.code).toBe(2);
        expect(failed.result).toMatchObject({
          kind: 'unlock-failed',
          relocked: false,
          runState,
          nothingRuns: true,
        });
        expect(failed.err).toContain('Nothing runs now.');
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        other.kill('SIGKILL');
      }
    },
    180_000,
  );

  it('keeps both reasons and reports the run state as unknown when checking processes afterwards fails', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const notAFolder = path.join(installed.root, 'not-a-folder');
    writeFileSync(notAFolder, '');
    const { host, arm } = hostThatFailsWhenArmed();

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
        warnUnsettled: unexpectedWarning,
        platform: 'linux',
        env: installed.env,
        host,
        readUnlockPassphrase: Effect.succeed({
          kind: 'unlock',
          bytes: Buffer.from('a-wrong-unlock-passphrase', 'utf8'),
        }),
        dependencies: {
          spawnLockedDaemon: (input) =>
            spawnEnrollmentDaemonAs(undefined)({
              ...input,
              stateDirectory: path.join(notAFolder, 'state'),
            }).pipe(Effect.ensuring(Effect.sync(arm))),
        },
      }),
    );

    expect(result).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: 'the daemon launch could not create the state folder (ENOTDIR)',
      runState: 'unknown',
      runStateDetail: 'the process table could not be read for this test (EIO)',
      nothingRuns: false,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it.each([
    {
      record: 'missing',
      after: {
        ...launchedNotSeen,
        runStateDetail: matching.stringMatching(
          /^the run record \S+ is missing; a process that this command launched was not seen to exit$/u,
        ),
      },
    },
    { record: 'unreadable', after: { runState: 'record_unreadable', nothingRuns: false } },
  ])(
    'does not claim nothing runs when the relaunch fails without saying whether it started a process and the run record is $record',
    async ({ record, after }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const recordPath = path.join(installed.state, 'daemon-process.json');
      let started: ChildProcess | undefined;

      try {
        const result = await unlockWithWrongPassphrase(installed, () =>
          Effect.suspend(() => {
            started = inertProcess();
            if (record === 'missing') rmSync(recordPath, { force: true });
            else writeFileSync(recordPath, 'not a record\n');
            return Effect.fail(new Error('the locked relaunch broke for this test'));
          }),
        );

        expect(result).toEqual({
          kind: 'unlock-failed',
          reason: 'unlock_passphrase_rejected',
          detail: 'unlock passphrase rejected',
          relocked: false,
          relockReason: 'unavailable',
          relockDetail: 'the locked relaunch broke for this test',
          ...after,
        });
        expect(started?.exitCode).toBeNull();
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        started?.kill('SIGKILL');
      }
    },
    180_000,
  );

  it('does not claim nothing runs when the run record cannot be read after the failed relaunch', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const recordPath = path.join(installed.state, 'daemon-process.json');

    const result = await unlockWithWrongPassphrase(installed, () =>
      Effect.suspend(() => {
        writeFileSync(recordPath, 'not a record\n');
        return Effect.fail(new Error('the locked relaunch broke for this test'));
      }),
    );

    expect(result).toMatchObject({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      relocked: false,
      relockDetail: 'the locked relaunch broke for this test',
      runState: 'record_unreadable',
      nothingRuns: false,
    });
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('sends the person to doctor when a daemon answers after the failed relaunch', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    let answering: ChildProcess | undefined;

    try {
      const failed = await unlockAtTerminalAndRelock(installed, (input) =>
        spawnEnrollmentDaemonAs(undefined)({
          env: input.env,
          stateDirectory: input.stateDirectory,
          unlockPassphrase: Buffer.from(unlockPassphrase, 'utf8'),
        }).pipe(
          Effect.tap(({ child }) =>
            Effect.tryPromise(async () => {
              answering = child;
              await vi.waitFor(
                async () => {
                  expect(await runStateOf(installed)).toMatchObject({ runState: 'running' });
                },
                { timeout: 60_000, interval: 200 },
              );
            }),
          ),
          Effect.andThen(Effect.fail(new Error('the locked relaunch broke for this test'))),
        ),
      );

      expect(failed.code).toBe(2);
      expect(failed.result).toEqual({
        kind: 'unlock-failed',
        reason: 'unlock_passphrase_rejected',
        detail: 'unlock passphrase rejected',
        relocked: false,
        relockReason: 'unavailable',
        relockDetail: 'the locked relaunch broke for this test',
        runState: 'running',
        nothingRuns: false,
      });
      expect(failed.err).toContain('unlock passphrase rejected');
      expect(failed.err).toContain('run state: running');
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      answering?.kill('SIGKILL');
    }
  }, 180_000);

  it('does not claim nothing runs when a relaunched process it could not identify never exited', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const child = childThatNeverExits();

    const result = await unlockWithWrongPassphrase(installed, () =>
      Effect.succeed({ child, startupFailure: Effect.succeed(undefined) }),
    );

    expect(result).toMatchObject({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: 'daemon process identity is unavailable',
      ...launchedNotSeen,
    });
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it.each([
    { attempt: 'the unlocked start', startedIndex: 0 },
    { attempt: 'the locked restart', startedIndex: 1 },
  ])(
    'sends the person to doctor when it cannot confirm that $attempt has exited',
    async ({ startedIndex }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const locked = recordedProcessOf(installed);
      chmodSync(path.dirname(installed.markerPath), 0o755);
      const terminal = new TypedTerminal(['a-wrong-unlock-passphrase']);

      const failed = await run(['daemon', 'unlock'], {
        env: installed.env,
        stdin: terminal,
        stdinIsTTY: true,
        host: hostThatNeverSeesAnExit(locked.pid, startedIndex),
      });

      expect(failed.code).toBe(2);
      expect(failed.result).toMatchObject({
        kind: 'unlock-failed',
        reason: 'unlock_passphrase_rejected',
        relocked: false,
        relockReason: 'socket_not_private',
        runState: 'unknown',
        runStateDetail: matching.stringMatching(
          /^daemon process \d+ from the last failed start has not exited$/u,
        ),
        nothingRuns: false,
      });
      expect(failed.err).toContain('unlock passphrase rejected');
      expect(failed.err).toContain('could not confirm that no daemon process runs');
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(await runStateOf(installed)).toMatchObject({ runState: 'failed_to_start' });
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it('keeps both reasons and sends the person to doctor when checking processes after the failed relock fails', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const locked = recordedProcessOf(installed);
    chmodSync(path.dirname(installed.markerPath), 0o755);
    const terminal = new TypedTerminal(['a-wrong-unlock-passphrase']);

    const failed = await run(['daemon', 'unlock'], {
      env: installed.env,
      stdin: terminal,
      stdinIsTTY: true,
      host: hostThatFailsAfterTheRelock(locked.pid),
    });

    expect(failed.code).toBe(2);
    expect(failed.result).toMatchObject({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      relocked: false,
      relockReason: 'socket_not_private',
      runState: 'unknown',
      runStateDetail: 'the process table could not be read for this test (EIO)',
      nothingRuns: false,
    });
    expect(failed.err).toContain('unlock passphrase rejected');
    expect(failed.err).toContain('could not confirm that no daemon process runs');
    expect(failed.err).toContain('the process table could not be read for this test (EIO)');
    expect(failed.err).toContain('stendar doctor');
    expect(failed.err).not.toContain('Nothing runs now.');
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it.each([
    { named: 'names another process', change: { startTimeTicks: '1' } },
    {
      named: 'names the process of a failed start',
      change: { end: { kind: 'failed_to_start', reason: 'readiness_timeout' } },
    },
    { named: 'shows a stop of that process', change: { end: { kind: 'stopped' } } },
    { named: 'shows that its own process started', change: {} },
  ])(
    'reports already-unlocked and names no process, because the answer does not say which one gave it, when the run record $named',
    async ({ change }) => {
      const installed = await startedAndStopped();
      expect((await startUnlocked(installed)).code).toBe(0);
      const recordPath = path.join(installed.state, 'daemon-process.json');
      const current = readFileSync(recordPath, 'utf8');
      const parsed: unknown = JSON.parse(current);
      writeFileSync(
        recordPath,
        `${JSON.stringify({ ...(parsed as Record<string, unknown>), ...change })}\n`,
      );
      try {
        const again = await unlockAtTerminal(installed);

        expect(again.code).toBe(0);
        expect(again.result).toEqual({ kind: 'already-unlocked' });
        expect(again.err).not.toContain('Unlock passphrase: ');
      } finally {
        writeFileSync(recordPath, current);
      }
    },
    180_000,
  );

  it('reads no passphrase and says how to start when no daemon runs', async () => {
    const installed = installation();
    const terminal = new TypedTerminal([unlockPassphrase]);

    const refused = await run(['daemon', 'unlock'], {
      env: installed.env,
      stdin: terminal,
      stdinIsTTY: true,
    });

    expect(refused.code).toBe(2);
    expect(refused.err).toContain('stendar daemon start');
    expect(refused.err).not.toContain('Unlock passphrase: ');
    expect(terminal.rawModes).toEqual([]);
    expect(await startLockIsFree(installed)).toBe(true);
  });
});

describe('the result of an unlock that could not lock the daemon again', () => {
  it('compiles a result and its text that say nothing runs only beside a state with no process', () => {
    expect(unlockFailures.returnedAbsent).toStrictEqual([]);
    expect(unlockFailures.returnedRunningUnconfirmed).toStrictEqual([]);
    expect(unlockFailures.returnedUnknownUnconfirmed).toStrictEqual([]);
    expect(unlockFailures.renderedAbsent).toStrictEqual([]);
  });

  it('refuses to compile a result that names a state with no process while a process may still run', () => {
    expect(codesOf(unlockFailures.returnedAbsentUnconfirmed)).toStrictEqual([
      diagnosticCodes.typeNotAssignable,
    ]);
  });

  it('refuses to compile a result that says nothing runs beside a running or unknown state', () => {
    expect(codesOf(unlockFailures.returnedRunning)).toStrictEqual([
      diagnosticCodes.typeNotAssignable,
    ]);
    expect(codesOf(unlockFailures.returnedUnknown)).toStrictEqual([
      diagnosticCodes.typeNotAssignable,
    ]);
  });

  it('refuses to render text that says nothing runs beside a running or unknown state', () => {
    expect(codesOf(unlockFailures.renderedRunning)).toStrictEqual([
      diagnosticCodes.argumentNotAssignable,
    ]);
    expect(codesOf(unlockFailures.renderedUnknown)).toStrictEqual([
      diagnosticCodes.argumentNotAssignable,
    ]);
  });

  it('refuses to return or render that nothing runs without the settled check behind it', () => {
    expect(codesOf(unlockFailures.returnedAbsentUnproven)).toStrictEqual([
      diagnosticCodes.typeNotAssignable,
    ]);
    expect(codesOf(unlockFailures.renderedAbsentUnproven)).toStrictEqual([
      diagnosticCodes.argumentNotAssignable,
    ]);
  });
});
