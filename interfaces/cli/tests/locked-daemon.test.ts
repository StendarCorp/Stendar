import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  readHostBootIdentity,
  readProcessStartTime,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import {
  processRunning,
  signalProcess,
  stopChild,
  stopProcess,
} from '@stendar/control/resources/process-signal';
import cliPackage from '../package.json' with { type: 'json' };
import { SystemComputer } from '../src/integration/installation-changes.js';
import {
  attemptComposedDaemonStartLock,
  composedDaemonStartLockPath,
} from '../src/integration/child-env.js';
import {
  spawnEnrollmentDaemonAs,
  unlockRecordedDaemon,
  type LockedSpawnInput,
  type SpawnedDaemon,
  type SpawnInput,
  type SpawnLockedDaemon,
} from '../src/integration/daemon-launch.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { systemPaths, type SystemHost } from '../src/integration/system-install.js';
import { reportedUnlockFailure } from '../src/integration/unlock-failure.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { tlsIdentity, writeTrust } from './owned-human-harness.js';
import { lockHelper, recordCustody, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { leaveStaleSocket, listenOnSocket, type SocketListener } from './daemon-socket-listener.js';
import { TypedTerminal } from './passphrase-terminal-harness.js';
import { standInDaemon } from './stand-in-daemon.js';
import { compileDiagnostics } from './type-probe.js';

const unlockFailures = compileDiagnostics(
  `import type { ChangesMade, NothingRuns } from '@stendar/client-protocol/no-daemon';
import type { UnlockFailed } from './daemon-launch.js';
import { reportedUnlockFailure } from './unlock-failure.js';
type AfterFailedRelock = Extract<UnlockFailed['relock'], { readonly kind: 'failed' }>['after'];
declare const nothingRuns: NothingRuns;
declare const made: ChangesMade;
const because = { kind: 'unavailable', detail: 'no answer' } as const;
const rendered = (after: AfterFailedRelock) =>
  reportedUnlockFailure({ kind: 'unlock-failed', made, failed: because, relock: { kind: 'failed', failed: because, after } }, 'linux');`,
  {
    returnedAbsent: `export const result: AfterFailedRelock = { ...nothingRuns, runState: 'failed_to_start', nothingRuns: true };`,
    returnedAbsentUnproven: `export const result: AfterFailedRelock = { runState: 'failed_to_start', nothingRuns: true };`,
    returnedRunningUnconfirmed: `export const result: AfterFailedRelock = { runState: 'running', nothingRuns: false };`,
    returnedUnknownUnconfirmed: `export const result: AfterFailedRelock = { runState: 'unknown', because, nothingRuns: false };`,
    returnedAbsentUnconfirmed: `export const result: AfterFailedRelock = { runState: 'stopped', nothingRuns: false };`,
    returnedRunning: `export const result: AfterFailedRelock = { ...nothingRuns, runState: 'running', nothingRuns: true };`,
    returnedUnknown: `export const result: AfterFailedRelock = { ...nothingRuns, runState: 'unknown', because, nothingRuns: true };`,
    renderedAbsent: `export const text = rendered({ ...nothingRuns, runState: 'stopped', nothingRuns: true });`,
    renderedAbsentUnproven: `export const text = rendered({ runState: 'stopped', nothingRuns: true });`,
    renderedRunning: `export const text = rendered({ ...nothingRuns, runState: 'running', nothingRuns: true });`,
    renderedUnknown: `export const text = rendered({ ...nothingRuns, runState: 'unknown', because, nothingRuns: true });`,
  },
);

const reportOf = (result: Effect.Success<ReturnType<typeof unlockRecordedDaemon>>): object =>
  result.kind === 'unlock-failed' ? reportedUnlockFailure(result, 'linux').result : result;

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
  recordCustody(config);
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
      platform: 'linux',
      env: installed.env,
      readUnlockPassphrase: Effect.succeed({
        kind: 'unlock',
        bytes: Buffer.from('a-wrong-unlock-passphrase', 'utf8'),
      }),
      dependencies: { spawnLockedDaemon },
    }),
  );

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

const hostThatNeverSeesAnExit = (): HostFacts => {
  const seen = new Map<number, string>();
  return {
    ...defaultHostFacts,
    processStartTime: (pid) => {
      const startTime = seen.get(pid) ?? readProcessStartTime(pid);
      if (startTime !== undefined) seen.set(pid, startTime);
      return startTime;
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

const inertProcess = (): ChildProcess =>
  spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });

const removeSecretFile = (installed: Installation): void => {
  rmSync(installed.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE, { force: true });
};

const trustRecordOf = (installed: Installation): string =>
  path.join(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, 'installation-trust.json');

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
  onTestFinished(async () => {
    await stopChild(child);
  });
  await vi.waitFor(() => {
    expect(readProcessStartTime(child.pid ?? 0)).toBeDefined();
  });
  return child;
};

const recordNaming = (
  child: { readonly pid?: number | undefined },
  identity: { readonly startTimeTicks?: string; readonly bootId?: string } = {},
): Parameters<typeof writeRunRecord>[1] & { readonly pid: number } => {
  const pid = child.pid ?? 0;
  return {
    version: 'daemon-process.v2',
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

const exitedProcessRecord = async (): Promise<ReturnType<typeof recordNaming>> => {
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

const launchFailedDetail = 'the daemon launch could not start the daemon process (ENOTDIR)';

const lockPathOf = (installed: Installation): string =>
  path.join(installed.state, 'occupancy.sqlite');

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
      systemdRuns: () => true,
      installed: () => true,
      uid: () => 0,
      superuser: 0,
      arch: 'x64',
      glibc: true,
      paths: { ...systemPaths, lockMarkerPath: path.join(installed.root, 'runtime-locked') },
      computer: new SystemComputer({
        run: async () => ({ code: 127, stdout: '' }),
        chown: () => undefined,
      }),
      lockHelper,
      settleMilliseconds: 10,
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
      expect(failed.err).toContain('It runs locked.');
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
        'did not see it run locked again: Another user owns the daemon socket',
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

  it('gives the command that finds the locked daemon and reads no passphrase when the run record cannot be read, and leaves the daemon alone', async () => {
    const installed = installation();
    expect((await startLocked(installed)).code).toBe(0);
    const before = recordedProcessOf(installed);
    writeFileSync(path.join(installed.state, 'daemon-process.json'), 'not a record\n');
    try {
      const refused = await unlockAtTerminal(installed);

      expect(refused.code).toBe(3);
      expect(refused.result).toMatchObject({ kind: 'command-failed', code: 'daemon_unconfirmed' });
      expect(refused.err).toContain(
        `Find that process with \`fuser ${lockPathOf(installed)}\`. If no other stendar command runs, end it.`,
      );
      expect(readProcessStartTime(before.pid)).toBe(before.startTime);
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

  it('keeps the unlock failure, reports the relock error and says nothing runs when starting locked again throws untyped', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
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

    expect(reportOf(result)).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: 'the locked relaunch broke for this test',
      runState: 'failed_to_start',
      nothingRuns: true,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'failed_to_start' });
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('keeps both reasons and says nothing runs when the locked relaunch cannot start its process', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);

    const result = await unlockWithWrongPassphrase(
      installed,
      unstartableLaunch(installed, () => undefined),
    );

    expect(reportOf(result)).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: launchFailedDetail,
      runState: 'failed_to_start',
      nothingRuns: true,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it.each([
    {
      socket: 'a silent listener, with a missing trust record',
      answer: 'silent',
      trust: 'missing',
    },
    {
      socket: 'a silent listener, with a trust record that does not parse',
      answer: 'silent',
      trust: 'malformed',
    },
    { socket: 'a listener that never answers', answer: 'silent', trust: 'present' },
    { socket: 'a listener that closes at once', answer: 'closes', trust: 'present' },
  ] as const)(
    'after the relock fails, sends the person to doctor and never says nothing runs when the daemon socket holds $socket',
    async ({ answer, trust }) => {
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

        expect(listener?.contacts()).toBe(1);
        expect(failed.code).toBe(2);
        expect(failed.result).toEqual({
          kind: 'unlock-failed',
          reason: 'unlock_passphrase_rejected',
          detail: 'unlock passphrase rejected',
          relocked: false,
          relockReason: 'unavailable',
          relockDetail: launchFailedDetail,
          runState: 'unknown',
          runStateDetail: `a program answers on the daemon socket ${installed.socketPath}, but nothing holds the daemon lock`,
          nothingRuns: false,
        });
        expect(failed.err).toContain('unlock passphrase rejected');
        expect(failed.err).toContain(`did not see it run locked again: ${launchFailedDetail}`);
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

  it('holds the start lock while it decides what runs after a failed relock, and frees it afterwards', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const startLock = composedDaemonStartLockPath(installed.state);
    const heldWhileDeciding: boolean[] = [];

    const failed = await unlockAtTerminalAndRelock(
      installed,
      unstartableLaunch(installed, async () => {
        const listener = await listenOnSocket(installed.socketPath, 'closes', async () => {
          heldWhileDeciding.push(existsSync(startLock));
        });
        onTestFinished(listener.close);
      }),
    );

    expect(failed.result).toMatchObject({ kind: 'unlock-failed', runState: 'unknown' });
    expect(heldWhileDeciding).toEqual([true]);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it.each([
    {
      recorded: 'a process that exited',
      record: exitedProcessRecord,
      stillRuns: false,
      runState: 'exited_unexpectedly',
    },
    {
      recorded: 'a process that still runs',
      record: async () => recordNaming(await runningProcess()),
      stillRuns: true,
      runState: 'exited_unexpectedly',
    },
    {
      recorded: 'a reused process ID',
      record: async () => recordNaming(await runningProcess(), { startTimeTicks: '1' }),
      stillRuns: true,
      runState: 'exited_unexpectedly',
    },
    {
      recorded: 'a process from an earlier boot',
      record: async () => recordNaming(await runningProcess(), { bootId: randomUUID() }),
      stillRuns: true,
      runState: 'not_started_since_restart',
    },
  ])(
    'says nothing runs when nothing holds the daemon lock and the last run record names $recorded',
    async ({ record, stillRuns, runState }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const last = await record();

      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, () => {
          writeRunRecord(installed.state, last);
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
      expect(processRunning(last.pid)).toBe(stillRuns);
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it('says that it sent the locked daemon the stop signal when something gets in the way before the unlocked one starts', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    class InterruptedTerminal extends TypedTerminal {
      override setRawMode(mode: boolean): this {
        if (mode) symlinkSync(installed.socketPath, installed.socketPath);
        return super.setRawMode(mode);
      }
    }

    const unlocked = await run(['daemon', 'unlock'], {
      env: installed.env,
      stdin: new InterruptedTerminal([unlockPassphrase]),
      stdinIsTTY: true,
    });

    expect(unlocked.code).toBe(3);
    expect(unlocked.err).toContain('Stendar started nothing.');
    expect(unlocked.err).toContain('then run `stendar daemon start`.');
    expect(unlocked.err).toMatch(/Stendar sent the stop signal to daemon process \d+\./u);
    rmSync(installed.socketPath);
    expect(await runStateOf(installed)).toMatchObject({ runState: 'exited_unexpectedly' });
  }, 180_000);

  it.each([{ locked: 'still runs' }, { locked: 'exited' }] as const)(
    'when the process table does not show the locked daemon to stop and that daemon $locked, says nothing runs only once it is gone and otherwise starts no other daemon',
    async ({ locked: target }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);
      const locked = recordedProcessOf(installed);
      const { host, hide } = hostThatCannotReadAProcess();
      const replaceRecord = () => {
        writeRunRecord(installed.state, {
          version: 'daemon-process.v1',
          boot: readHostBootIdentity(),
          startedAt: new Date().toISOString(),
          end: { kind: 'failed_to_start', reason: 'untyped' },
        });
      };

      try {
        const result = await Effect.runPromise(
          unlockRecordedDaemon({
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

        expect(reportOf(result)).toMatchObject(
          target === 'exited'
            ? {
                kind: 'unlock-failed',
                relocked: false,
                runState: 'failed_to_start',
                nothingRuns: true,
              }
            : {
                kind: 'occupied',
                occupied: { kind: 'lock-held', path: lockPathOf(installed) },
                made: { entries: [] },
              },
        );
        expect(await startLockIsFree(installed)).toBe(true);
      } finally {
        await stopProcess(locked, { signal: 'SIGKILL' });
      }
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
        relockDetail: launchFailedDetail,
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

  it.each([
    { evidence: 'missing', leave: (recordPath: string) => rmSync(recordPath, { force: true }) },
    { evidence: 'unreadable', leave: (recordPath: string) => writeFileSync(recordPath, '{') },
  ])(
    'says nothing runs when the final run record is $evidence but the daemon lock is free, and keeps both failures',
    async ({ evidence, leave }) => {
      const installed = installation();
      await writeTrust(installed.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, await tlsIdentity());
      const recordPath = path.join(installed.state, 'daemon-process.json');
      mkdirSync(path.dirname(installed.markerPath), { recursive: true, mode: 0o700 });
      const locked = standInDaemon({ says: 'locked', marker: installed.markerPath });
      const daemon = await Effect.runPromise(
        locked.spawnDaemon({ stateDirectory: installed.state }),
      );
      expect(await Effect.runPromise(daemon.startup)).toEqual({ kind: 'started' });

      const result = await Effect.runPromise(
        unlockRecordedDaemon({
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

      expect(reportOf(result)).toMatchObject({
        kind: 'unlock-failed',
        detail: launchFailedDetail,
        relocked: false,
        relockDetail: launchFailedDetail,
        nothingRuns: true,
        runState: evidence === 'missing' ? 'never_started' : 'record_unreadable',
      });
      expect(daemon.child.signalCode).toBe('SIGTERM');
    },
  );

  it.each([
    {
      named: 'names that process',
      identity: {},
      told: (_lockPath: string) => ({ runState: 'not_responding' }),
    },
    {
      named: 'does not name it',
      identity: { startTimeTicks: '1' },
      told: (lockPath: string) => ({
        runState: 'unknown',
        runStateDetail: `a process holds the daemon lock ${lockPath}, and the daemon run record does not name it`,
      }),
    },
  ])(
    'does not claim nothing runs when a process holds the daemon lock after the relock fails and the last run record $named',
    async ({ identity, told }) => {
      const installed = await startedAndStopped();
      expect((await startLocked(installed)).code).toBe(0);

      const failed = await unlockAtTerminalAndRelock(
        installed,
        unstartableLaunch(installed, async () => {
          const holder = await holdDaemonLock(installed.state);
          writeRunRecord(installed.state, recordNaming(holder, identity));
        }),
      );

      expect(failed.code).toBe(2);
      expect(failed.result).toMatchObject({
        kind: 'unlock-failed',
        relocked: false,
        ...told(lockPathOf(installed)),
        nothingRuns: false,
      });
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(await startLockIsFree(installed)).toBe(true);
    },
    180_000,
  );

  it('keeps both reasons and still says nothing runs when the process table fails afterwards, because the daemon lock is free', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    const { host, arm } = hostThatFailsWhenArmed();

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
        platform: 'linux',
        env: installed.env,
        host,
        readUnlockPassphrase: Effect.succeed({
          kind: 'unlock',
          bytes: Buffer.from('a-wrong-unlock-passphrase', 'utf8'),
        }),
        dependencies: {
          spawnLockedDaemon: unstartableLaunch(installed, arm),
        },
      }),
    );

    expect(reportOf(result)).toEqual({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      detail: 'unlock passphrase rejected',
      relocked: false,
      relockReason: 'unavailable',
      relockDetail: launchFailedDetail,
      runState: 'failed_to_start',
      nothingRuns: true,
    });
    expect(existsSync(installed.markerPath)).toBe(false);
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('sends the person to doctor when a daemon answers after the failed relaunch', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    let answering: ChildProcess | undefined;

    try {
      const failed = await unlockAtTerminalAndRelock(installed, (input) =>
        spawnEnrollmentDaemonAs(undefined)({
          turn: input.turn,
          env: input.env,
          stateDirectory: input.stateDirectory,
          logDescriptor: input.logDescriptor,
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
      expect(failed.err).toContain('the run state is running');
      expect(failed.err).toContain('stendar doctor');
      expect(failed.err).not.toContain('Nothing runs now.');
      expect(await startLockIsFree(installed)).toBe(true);
    } finally {
      answering?.kill('SIGKILL');
    }
  }, 180_000);

  it('says nothing runs when both starts ended and the process table still shows every process it ever saw', async () => {
    const installed = await startedAndStopped();
    expect((await startLocked(installed)).code).toBe(0);
    chmodSync(path.dirname(installed.markerPath), 0o755);

    const failed = await run(['daemon', 'unlock'], {
      env: installed.env,
      stdin: new TypedTerminal(['a-wrong-unlock-passphrase']),
      stdinIsTTY: true,
      host: hostThatNeverSeesAnExit(),
    });

    expect(failed.code).toBe(2);
    expect(failed.result).toMatchObject({
      kind: 'unlock-failed',
      reason: 'unlock_passphrase_rejected',
      relocked: false,
      relockReason: 'socket_not_private',
      runState: 'failed_to_start',
      nothingRuns: true,
    });
    expect(failed.err).toContain('Nothing runs now.');
    expect(await startLockIsFree(installed)).toBe(true);
  }, 180_000);

  it('reports already-unlocked without a process ID when the run record names another process', async () => {
    const installed = await startedAndStopped();
    expect((await startUnlocked(installed)).code).toBe(0);
    const recordPath = path.join(installed.state, 'daemon-process.json');
    const current = readFileSync(recordPath, 'utf8');
    const parsed: unknown = JSON.parse(current);
    writeFileSync(
      recordPath,
      `${JSON.stringify({ ...(parsed as Record<string, unknown>), startTimeTicks: '1' })}\n`,
    );
    try {
      const again = await unlockAtTerminal(installed);

      expect(again.code).toBe(0);
      expect(again.result).toEqual({ kind: 'already-unlocked' });
      expect(again.err).not.toContain('Unlock passphrase: ');
    } finally {
      writeFileSync(recordPath, current);
    }
  }, 180_000);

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
