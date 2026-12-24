import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  daemonStartupFailureByteLimit,
  daemonStartupFailureFrame,
  daemonStartupFailureReasons,
  enrollmentAdmissionResponseTimeoutMilliseconds,
  readProcessStartTime,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import {
  DaemonHold,
  UserInstallation,
  type SignalDaemon,
} from '@stendar/client-protocol/no-daemon';
import { signalProcess } from '@stendar/control/resources/process-signal';
import {
  historyWarning,
  stopLaunchedDaemon,
  prepareDaemonAdmission,
  spawnEnrollmentDaemonAs,
  startRecordedDaemon,
  stopRecordedDaemon,
  unlockRecordedDaemon,
  type SpawnDaemon,
} from '../src/integration/daemon-launch.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { internalProgramLaunchIn } from '../src/release/internal-program.js';
import { matching } from '../../../tests/matchers.js';
import { writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { listenOnSocket } from './daemon-socket-listener.js';
import { refusedWithoutAPrompt } from './settled-refusals.ts';
import { standInDaemon, type StandIn, type StandInDaemon } from './stand-in-daemon.js';
import { heldStartLock } from './start-lock.js';

const fullDisk = vi.hoisted(() => ({ refusesRunRecord: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>): void => {
      if (fullDisk.refusesRunRecord && String(args[1]).endsWith('daemon-process.json')) {
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      actual.renameSync(...args);
    },
  };
});

afterEach(() => {
  fullDisk.refusesRunRecord = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const thisBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const earlierBoot = '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3';
const passphrase = 'curated-daemon-unlock-passphrase';
const readinessMilliseconds = 90_000;
const exitWaitMilliseconds = 10_000;

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-curated-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const stateDirectory = path.join(root, 'state');
  const configDirectory = path.join(root, 'config');
  const socketPath = path.join(stateDirectory, 'ipc', 'runtime.sock');
  const place = UserInstallation.of({
    profile: 'same-user',
    configDirectory,
    stateDirectory,
    socketPath,
  });
  if (place === undefined) throw new Error('the test installation belongs to this user');
  return {
    root,
    stateDirectory,
    configDirectory,
    socketPath,
    place,
    lockMarker: path.join(stateDirectory, 'ipc', 'runtime-locked'),
    custodyPath: path.join(configDirectory, 'custody.json'),
    recordPath: path.join(stateDirectory, 'daemon-process.json'),
    startLockPath: path.join(stateDirectory, 'composed-daemon-start.lock'),
    env: {
      HOME: root,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
    } satisfies NodeJS.ProcessEnv,
  };
};

type Installation = ReturnType<typeof installation>;

const withState = (): Installation => {
  const installed = installation();
  mkdirSync(path.dirname(installed.socketPath), { recursive: true, mode: 0o700 });
  return installed;
};

const enrolled = (): Installation => {
  const installed = withState();
  writeEnrollmentClient(installed.configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_curated_daemon',
    receipt: { kind: 'enrolled' },
  });
  return installed;
};

const recordText = ({ recordPath }: Installation): string | undefined =>
  existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : undefined;

const recorded = (installed: Installation): unknown =>
  JSON.parse(recordText(installed) ?? 'null') as unknown;

const failedToStart = (reason: string): unknown => ({
  version: 'daemon-process.v1',
  boot: { kind: 'known', id: thisBoot },
  startedAt: matching.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
  end: { kind: 'failed_to_start', reason },
});

const startedBy = (child: ChildProcess): unknown =>
  matching.objectContaining({
    version: 'daemon-process.v2',
    pid: child.pid,
    end: { kind: 'started' },
  });

const pidOf = (child: ChildProcess | undefined): number => {
  if (child?.pid === undefined) throw new Error('the process has no ID');
  return child.pid;
};

const onlyChildOf = ({ children }: StandInDaemon): ChildProcess => {
  const [child, ...others] = children;
  if (child === undefined || others.length > 0) {
    throw new Error(`${String(children.length)} daemons were spawned instead of one`);
  }
  return child;
};

const runs = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

const killed = async (child: ChildProcess): Promise<void> => {
  if (!runs(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
};

const runningDaemon = async (
  installed: Installation,
  behaviour: StandIn = {},
): Promise<ChildProcess> => {
  const { child, startup } = await Effect.runPromise(
    standInDaemon(behaviour).spawnDaemon({ stateDirectory: installed.stateDirectory }),
  );
  expect(await Effect.runPromise(startup)).toEqual({ kind: 'started' });
  return child;
};

const bystander = (): { readonly pid: number; readonly startTimeTicks: string } => {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  onTestFinished(() => killed(child));
  const pid = pidOf(child);
  const startTimeTicks = readProcessStartTime(pid);
  if (startTimeTicks === undefined) throw new Error('the process has no start time');
  return { pid, startTimeTicks };
};

type RunRecord = Parameters<typeof writeRunRecord>[1];

const startedRecordOf = (process: ReturnType<typeof bystander>) => ({
  version: 'daemon-process.v2' as const,
  boot: { kind: 'known' as const, id: thisBoot },
  ...process,
  startedAt: '2026-09-26T12:00:00.000Z',
  end: { kind: 'started' as const },
});

const matchingRecord: readonly [string, () => RunRecord] = [
  'matches a live process',
  () => startedRecordOf(bystander()),
];

const recordsOfNoDaemon: readonly (readonly [string, () => RunRecord])[] = [
  [
    'has the earlier version and matches a live process',
    () => ({ ...startedRecordOf(bystander()), version: 'daemon-process.v1' }),
  ],
  [
    'names a process ID that another process has now',
    () => ({ ...startedRecordOf(bystander()), startTimeTicks: '1' }),
  ],
  [
    'comes from an earlier boot and matches the ID and start time of a live process',
    () => ({ ...startedRecordOf(bystander()), boot: { kind: 'known', id: earlierBoot } }),
  ],
];

const passphraseRead = () => {
  const bytes = Buffer.from(passphrase);
  const read = vi.fn(() => ({ kind: 'unlock' as const, bytes }));
  return { bytes, read, effect: Effect.sync(read) };
};

const promptDuring = (during: () => Promise<unknown>) => {
  const bytes = Buffer.from(passphrase);
  const effect = Effect.promise(async () => {
    await during();
    return { kind: 'unlock' as const, bytes };
  });
  return { bytes, effect };
};

type ReadPassphrase = Parameters<typeof prepareDaemonAdmission>[0]['readUnlockPassphrase'];

interface LaunchOptions {
  readonly readUnlockPassphrase?: ReadPassphrase;
  readonly host?: HostFacts;
}

const start = (installed: Installation, spawnDaemon: SpawnDaemon, options: LaunchOptions = {}) =>
  Effect.runPromise(
    startRecordedDaemon({
      readUnlockPassphrase: options.readUnlockPassphrase ?? passphraseRead().effect,
      platform: 'linux',
      env: installed.env,
      host: options.host ?? defaultHostFacts,
      dependencies: { spawnDaemon },
    }),
  );

type SetupOptions = LaunchOptions &
  Partial<Pick<Parameters<typeof prepareDaemonAdmission>[0], 'recordRelease' | 'onDaemonKept'>>;

const setUp = (
  installed: Pick<Installation, 'env'>,
  spawnDaemon: SpawnDaemon,
  { onDaemonKept, ...options }: SetupOptions = {},
) =>
  Effect.runPromise(
    prepareDaemonAdmission({
      readUnlockPassphrase: options.readUnlockPassphrase ?? passphraseRead().effect,
      recordRelease: options.recordRelease ?? (() => undefined),
      platform: 'linux',
      env: installed.env,
      publicKey: new Uint8Array(32),
      host: options.host ?? defaultHostFacts,
      ...(onDaemonKept === undefined ? {} : { onDaemonKept }),
      dependencies: { spawnDaemon },
    }),
  );

const stop = (
  installed: Installation,
  options: Partial<Omit<Parameters<typeof stopRecordedDaemon>[0], 'installation'>> = {},
) =>
  Effect.runPromise(
    stopRecordedDaemon({ installation: installed.place, host: defaultHostFacts, ...options }),
  );

const admission = (reply: Readonly<Record<string, string>>): string =>
  JSON.stringify({ version: 'enrollment-admission.v1', ...reply });

const admitted = admission({ kind: 'admitted', attemptId: 'attempt-1' });
const rejected = admission({ kind: 'rejected', reason: 'attempt-pending' });

const until = async (holds: () => boolean): Promise<void> => {
  const deadline = performance.now() + 10_000;
  while (!holds()) {
    if (performance.now() > deadline) throw new Error('the awaited state did not come');
    await delay(5);
  }
};

const withFakeTimeouts = (): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
};

const signalsTo = (child: ChildProcess) => {
  const kill = vi.spyOn(child, 'kill');
  return { kill, sent: () => kill.mock.calls.map(([signal]) => signal) };
};

const waitingLaunch = async (installed: Installation, daemon: StandInDaemon) => {
  await until(() => recordText(installed) !== undefined && vi.getTimerCount() > 0);
  const child = onlyChildOf(daemon);
  return { child, ...signalsTo(child) };
};

const afterItsExit =
  ({ spawnDaemon }: StandInDaemon): SpawnDaemon =>
  (input) =>
    spawnDaemon(input).pipe(
      Effect.tap(({ child }) =>
        Effect.promise(async () => {
          if (runs(child)) await once(child, 'exit');
          await delay(20);
        }),
      ),
    );

const blockRunRecord = ({ recordPath }: Installation): void => {
  mkdirSync(path.join(recordPath, 'occupied'), { recursive: true });
};

const startLockFaults = [
  {
    lock: 'is held by another daemon start',
    take: async ({ stateDirectory }: Installation) => {
      const lock = await heldStartLock(stateDirectory);
      onTestFinished(async () => {
        await lock.release();
      });
    },
    stopped: { kind: 'unavailable', detail: 'another daemon start is in progress' },
    started: { kind: 'start-failed', reason: 'start_in_progress' },
    setUp: 'another daemon start is in progress',
  },
  {
    lock: 'is not valid JSON',
    take: async ({ startLockPath }: Installation) => writeFileSync(startLockPath, 'not-json'),
    stopped: {
      kind: 'start-lock-unavailable',
      detail: matching.stringContaining('is not valid JSON'),
    },
    started: {
      kind: 'start-lock-unavailable',
      detail: matching.stringContaining('is not valid JSON'),
    },
    setUp: matching.stringContaining('is not valid JSON'),
  },
] as const;

describe('the warning about a run history that could not be written', () => {
  it('names what is in the way and the step that clears it', async () => {
    const installed = withState();
    const daemon = standInDaemon({ says: undefined, exits: 'after-saying' });

    const prepared = await setUp(installed, (input) =>
      daemon.spawnDaemon(input).pipe(
        Effect.tap(({ child }) =>
          Effect.promise(async () => {
            await once(child, 'exit');
            await holdDaemonLock(installed.stateDirectory);
          }),
        ),
      ),
    );

    const lock = path.join(installed.stateDirectory, 'occupancy.sqlite');
    expect(historyWarning(prepared, 'linux')).toBe(
      `The daemon run history could not be updated, so \`stendar daemon status\` may show an older run. A process holds the daemon lock ${lock}, and the daemon run record does not name it. Find that process with \`fuser ${lock}\`. If no other stendar command runs, end it. If that shows no process, restart this computer.`,
    );
  });
});

describe('the stop of the daemon that setup started', () => {
  it('does not wait for another daemon that runs once its own daemon has ended', async () => {
    const installed = withState();
    const own = await runningDaemon(installed);
    await killed(own);
    const other = await runningDaemon(installed);
    const started = performance.now();

    const stopped = await Effect.runPromise(
      stopLaunchedDaemon({
        stateDirectory: installed.stateDirectory,
        child: own,
        hold: DaemonHold.onInstallation({
          installation: installed.place,
          host: defaultHostFacts,
        }),
        recordsStop: true,
        waitMilliseconds: 10_000,
      }),
    );

    expect(stopped).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'runs', run: { pid: other.pid } },
    });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(runs(other)).toBe(true);
  }, 30_000);
});

describe('stopping the recorded daemon', () => {
  it.each([matchingRecord, ...recordsOfNoDaemon])(
    'finds nothing running and sends no signal while the daemon lock is free and the run record %s',
    async (_record, record) => {
      const installed = withState();
      const written = writeRunRecord(installed.stateDirectory, record());
      const signal = vi.fn<SignalDaemon>();

      expect(await stop(installed, { signal })).toEqual({ kind: 'not-running' });
      expect(signal).not.toHaveBeenCalled();
      expect(recordText(installed)).toBe(written);
    },
  );

  it.each(recordsOfNoDaemon)(
    'reports an unnamed holder and sends no signal while another process holds the daemon lock and the run record %s',
    async (_record, record) => {
      const installed = withState();
      const written = writeRunRecord(installed.stateDirectory, record());
      const holder = await holdDaemonLock(installed.stateDirectory);
      const signal = vi.fn<SignalDaemon>();

      expect(await stop(installed, { signal, waitMilliseconds: 60 })).toMatchObject({
        kind: 'occupied',
        occupied: {
          kind: 'lock-held',
          path: path.join(installed.stateDirectory, 'occupancy.sqlite'),
        },
        made: { entries: [] },
      });
      expect(signal).not.toHaveBeenCalled();
      expect(holder.runs()).toBe(true);
      expect(recordText(installed)).toBe(written);
    },
    15_000,
  );

  it.each([
    { boot: 'can be read', host: defaultHostFacts },
    {
      boot: 'cannot be read',
      host: { ...defaultHostFacts, bootIdentity: () => ({ kind: 'unknown' as const }) },
    },
  ])(
    'sends one SIGTERM to the daemon that holds the lock and records that it stopped when the boot ID of the host $boot',
    async ({ host }) => {
      const installed = withState();
      const daemon = await runningDaemon(installed);
      const pid = pidOf(daemon);
      const before = recorded(installed);
      const signal = vi.fn<SignalDaemon>(signalProcess);

      expect(await stop(installed, { host, signal })).toEqual({ kind: 'stopped', pid });
      expect(signal).toHaveBeenCalledExactlyOnceWith(
        { pid, startTime: matching.stringMatching(/^\d+$/u) },
        'SIGTERM',
      );
      await until(() => !runs(daemon));
      expect(daemon.signalCode).toBe('SIGTERM');
      expect(before).toEqual(startedBy(daemon));
      expect(recorded(installed)).toEqual({ ...(before as object), end: { kind: 'stopped' } });
      expect(existsSync(installed.startLockPath)).toBe(false);
    },
  );

  it.each([{ kind: 'stopped' }, { kind: 'failed_to_start', reason: 'untyped' }] as const)(
    'stops a daemon that still runs although its run record says that it ended as $kind, and keeps that record',
    async (end) => {
      const installed = withState();
      const pid = pidOf(await runningDaemon(installed));
      const written = `${JSON.stringify({ ...(recorded(installed) as object), end })}\n`;
      writeFileSync(installed.recordPath, written);

      expect(await stop(installed)).toEqual({ kind: 'stopped', pid });
      expect(recordText(installed)).toBe(written);
    },
  );

  it('reports stopped once the lock is free, although the process table still lists the daemon', async () => {
    const installed = withState();
    const pid = pidOf(await runningDaemon(installed));
    const startTimeTicks = readProcessStartTime(pid);

    expect(
      await stop(installed, {
        host: { ...defaultHostFacts, processStartTime: () => startTimeTicks },
      }),
    ).toEqual({ kind: 'stopped', pid });
    expect(recorded(installed)).toMatchObject({ pid, end: { kind: 'stopped' } });
  });

  it.each([
    {
      table: 'lists it',
      listed: (startTime: string | undefined) => startTime,
      result: (pid: number) => ({ kind: 'exit-timeout', pid }),
    },
    {
      table: 'cannot be read',
      listed: () => {
        throw new Error('EACCES: permission denied');
      },
      result: (pid: number) => ({ kind: 'exit-timeout', pid }),
    },
    {
      table: 'no longer lists it',
      listed: () => undefined,
      result: () => ({
        kind: 'occupied',
        occupied: { kind: 'lock-held', path: matching.stringMatching(/occupancy\.sqlite$/u) },
        made: { entries: [{ change: { kind: 'daemon-stop' }, outcome: 'done' }] },
      }),
    },
  ])(
    'claims no exit and records no stop while the daemon that it signalled keeps the lock and the process table $table',
    async ({ listed, result }) => {
      const installed = withState();
      const daemon = await runningDaemon(installed, { exits: 'on-sigkill' });
      const pid = pidOf(daemon);
      const before = recordText(installed);
      const signal = vi.fn<SignalDaemon>(signalProcess);
      const processStartTime = (asked: number): string | undefined => {
        const startTime = readProcessStartTime(asked);
        return signal.mock.calls.length === 0 ? startTime : listed(startTime);
      };

      expect(
        await stop(installed, {
          host: { ...defaultHostFacts, processStartTime },
          signal,
          waitMilliseconds: 60,
        }),
      ).toMatchObject(result(pid));
      expect(signal).toHaveBeenCalledTimes(1);
      expect(runs(daemon)).toBe(true);
      expect(recordText(installed)).toBe(before);
    },
    15_000,
  );

  it('keeps the run record that another daemon wrote while stop waited for the recorded one to exit', async () => {
    const installed = withState();
    const pid = pidOf(await runningDaemon(installed));
    let replacement = '';
    const signal: SignalDaemon = (target, name) => {
      replacement = writeRunRecord(installed.stateDirectory, startedRecordOf(bystander()));
      return signalProcess(target, name);
    };

    expect(await stop(installed, { signal })).toEqual({ kind: 'stopped', pid });
    expect(recordText(installed)).toBe(replacement);
  });

  it('reports stopped with a warning and frees the start lock when the stop cannot be recorded', async () => {
    const installed = withState();
    const daemon = await runningDaemon(installed);
    const before = recordText(installed);
    fullDisk.refusesRunRecord = true;

    expect(await stop(installed)).toEqual({
      kind: 'stopped',
      pid: pidOf(daemon),
      historyDetail: 'the daemon run history could not be updated (ENOSPC)',
    });
    await until(() => !runs(daemon));
    expect(recordText(installed)).toBe(before);
    expect(existsSync(installed.startLockPath)).toBe(false);
  });

  it.each(startLockFaults)(
    'sends no signal to a running daemon when the start lock $lock',
    async ({ take, stopped }) => {
      const installed = withState();
      await runningDaemon(installed);
      const before = recordText(installed);
      await take(installed);
      const signal = vi.fn<SignalDaemon>();

      expect(await stop(installed, { signal })).toEqual(stopped);
      expect(signal).not.toHaveBeenCalled();
      expect(recordText(installed)).toBe(before);
    },
  );
});

describe('starting the daemon', () => {
  it('refuses to start before setup without reading the unlock passphrase, spawning, or writing a run record', async () => {
    const installed = installation();
    const daemon = standInDaemon();
    const unlock = passphraseRead();

    expect(
      await start(installed, daemon.spawnDaemon, { readUnlockPassphrase: unlock.effect }),
    ).toEqual({
      kind: 'not-set-up',
      reason: 'no_enrollment_receipt',
      recordPath: path.join(installed.configDirectory, 'enrollment-receipt.json'),
    });
    expect(unlock.read).not.toHaveBeenCalled();
    expect(daemon.children).toEqual([]);
    expect(recordText(installed)).toBeUndefined();
  });

  it('hands the daemon the unlock passphrase, wipes its own copy, and leaves the run record to the daemon', async () => {
    const installed = enrolled();
    writeRunRecord(installed.stateDirectory, {
      version: 'daemon-process.v1',
      boot: { kind: 'known', id: thisBoot },
      startedAt: '2026-09-26T12:00:00.000Z',
      end: { kind: 'failed_to_start', reason: 'untyped' },
    });
    const daemon = standInDaemon();
    const unlock = passphraseRead();

    const result = await start(installed, daemon.spawnDaemon, {
      readUnlockPassphrase: unlock.effect,
    });

    const child = onlyChildOf(daemon);
    expect(result).toEqual({ kind: 'started', pid: pidOf(child) });
    expect(runs(child)).toBe(true);
    expect(daemon.passphrases).toEqual([passphrase]);
    expect(unlock.bytes.every((byte) => byte === 0)).toBe(true);
    expect(recorded(installed)).toEqual(startedBy(child));
  });

  it('reports a daemon that could not write its run record as started and writes none for it', async () => {
    const installed = enrolled();
    const daemon = standInDaemon({ recordsItself: false });

    const result = await start(installed, daemon.spawnDaemon);

    expect(result).toEqual({ kind: 'started', pid: pidOf(onlyChildOf(daemon)) });
    expect(recordText(installed)).toBeUndefined();
  });

  it.each([matchingRecord, ...recordsOfNoDaemon])(
    'starts a daemon while the daemon lock is free and the run record %s',
    async (_record, record) => {
      const installed = enrolled();
      writeRunRecord(installed.stateDirectory, record());
      const daemon = standInDaemon();

      const result = await start(installed, daemon.spawnDaemon);

      const child = onlyChildOf(daemon);
      expect(result).toEqual({ kind: 'started', pid: pidOf(child) });
      expect(recorded(installed)).toEqual(startedBy(child));
    },
  );

  it.each([
    { boot: 'this boot', rewrite: (record: object) => record },
    {
      boot: 'an unknown boot',
      rewrite: (record: object) => ({ ...record, boot: { kind: 'unknown' } }),
    },
  ])(
    'reports a daemon recorded under $boot as already running without a passphrase, a spawn or a new record',
    async ({ rewrite }) => {
      const installed = enrolled();
      const pid = pidOf(await runningDaemon(installed));
      const written = `${JSON.stringify(rewrite(recorded(installed) as object))}\n`;
      writeFileSync(installed.recordPath, written);
      const second = standInDaemon();
      const unlock = passphraseRead();

      expect(
        await start(installed, second.spawnDaemon, { readUnlockPassphrase: unlock.effect }),
      ).toEqual({ kind: 'already-running', pid });
      expect(unlock.read).not.toHaveBeenCalled();
      expect(second.children).toEqual([]);
      expect(recordText(installed)).toBe(written);
    },
  );

  it('leaves the lock marker to the daemon that it spawns, because another daemon may hold the lock by then', async () => {
    const installed = enrolled();
    writeFileSync(installed.lockMarker, '', { mode: 0o600 });
    const { spawnDaemon } = standInDaemon();
    const markerAtSpawn: boolean[] = [];

    await start(installed, (input) => {
      markerAtSpawn.push(existsSync(installed.lockMarker));
      return spawnDaemon(input);
    });

    expect(markerAtSpawn).toEqual([true]);
  });

  it('reports a refused unlock passphrase without spawning or recording a daemon', async () => {
    const installed = enrolled();
    const daemon = standInDaemon();

    expect(
      await start(installed, daemon.spawnDaemon, {
        readUnlockPassphrase: Effect.succeed(refusedWithoutAPrompt('refused unlock')),
      }),
    ).toEqual({ kind: 'rejected', message: 'refused unlock' });
    expect(daemon.children).toEqual([]);
    expect(recordText(installed)).toBeUndefined();
  });

  it.each([
    {
      holder: 'a process that no run record names',
      take: async ({ stateDirectory }: Installation) => (await holdDaemonLock(stateDirectory)).pid,
      result: () => ({
        kind: 'occupied',
        occupied: { kind: 'lock-held', path: matching.stringMatching(/occupancy\.sqlite$/u) },
      }),
    },
    {
      holder: 'another daemon',
      take: async (installed: Installation) => pidOf(await runningDaemon(installed)),
      result: (pid: number) => ({ kind: 'already-running', pid }),
    },
  ])(
    'starts nothing and wipes the passphrase when $holder takes the daemon lock during the prompt',
    async ({ take, result }) => {
      const installed = enrolled();
      const daemon = standInDaemon();
      let taker = 0;
      let atPrompt: string | undefined;
      const prompt = promptDuring(async () => {
        taker = await take(installed);
        atPrompt = recordText(installed);
      });

      expect(
        await start(installed, daemon.spawnDaemon, { readUnlockPassphrase: prompt.effect }),
      ).toMatchObject(result(taker));
      expect(daemon.children).toEqual([]);
      expect(prompt.bytes.every((byte) => byte === 0)).toBe(true);
      expect(recordText(installed)).toBe(atPrompt);
    },
  );

  it.each(startLockFaults)(
    'spawns and records nothing when the start lock $lock',
    async ({ take, started }) => {
      const installed = enrolled();
      await take(installed);
      const daemon = standInDaemon();

      expect(await start(installed, daemon.spawnDaemon)).toEqual(started);
      expect(daemon.children).toEqual([]);
      expect(recordText(installed)).toBeUndefined();
    },
  );

  it('spawns and records nothing and names the socket when a program already answers there', async () => {
    const installed = enrolled();
    const listener = await listenOnSocket(installed.socketPath, 'closes');
    onTestFinished(listener.close);
    const daemon = standInDaemon();

    expect(await start(installed, daemon.spawnDaemon)).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'socket-answers', path: installed.socketPath },
    });
    expect(daemon.children).toEqual([]);
    expect(recordText(installed)).toBeUndefined();
  });

  it('records release_files_missing and names the missing file when the running release is incomplete', async () => {
    const installed = enrolled();
    const unlock = passphraseRead();
    const spawnDaemon = spawnEnrollmentDaemonAs(undefined, () =>
      internalProgramLaunchIn(
        {
          kind: 'release',
          program: '/opt/stendar/bin/stendar',
          shipped: { kind: 'not-a-release', detail: '/opt/stendar/README.md is missing' },
        },
        'daemon',
      ),
    );

    expect(await start(installed, spawnDaemon, { readUnlockPassphrase: unlock.effect })).toEqual({
      kind: 'start-failed',
      reason: 'release_files_missing',
      detail: matching.stringContaining('/opt/stendar/README.md is missing'),
    });
    expect(recorded(installed)).toEqual(failedToStart('release_files_missing'));
    expect(unlock.bytes.every((byte) => byte === 0)).toBe(true);
  });

  it.each(daemonStartupFailureReasons)(
    'reports and records the reason %s that the daemon hands over before it exits',
    async (reason) => {
      const installed = enrolled();
      const daemon = standInDaemon({ says: reason, exits: 'after-saying' });

      expect(await start(installed, daemon.spawnDaemon)).toEqual({ kind: 'start-failed', reason });
      expect(recorded(installed)).toEqual(failedToStart(reason));
    },
  );

  it.each([
    { said: 'nothing', says: undefined },
    {
      said: 'a message beside the reason',
      says: Buffer.from(
        `${JSON.stringify({ version: 'daemon-startup-failure.v1', reason: 'unlock_passphrase_rejected', message: 'secret path' })}\n`,
      ),
    },
    {
      said: 'more than the size limit',
      says: Buffer.concat([
        Buffer.alloc(daemonStartupFailureByteLimit * 64, 0x20),
        daemonStartupFailureFrame('unlock_passphrase_rejected'),
      ]),
    },
  ])('reports and records an exit as untyped when the daemon said $said', async ({ says }) => {
    const installed = enrolled();
    const daemon = standInDaemon({ says, exits: 'after-saying' });

    expect(await start(installed, daemon.spawnDaemon)).toEqual({
      kind: 'start-failed',
      reason: 'untyped',
    });
    expect(recorded(installed)).toEqual(failedToStart('untyped'));
  });

  it('gives the daemon program the passphrase and still reads the reason of one that has already exited', async () => {
    const installed = enrolled();
    const handed = path.join(installed.root, 'handed');
    const program = `
const fs = require('node:fs');
fs.writeFileSync(process.argv[1], fs.readFileSync(4));
fs.writeSync(5, Buffer.from(process.argv[2], 'base64'));
process.exitCode = 1;
`;
    const spawnDaemon = spawnEnrollmentDaemonAs(undefined, () => ({
      command: process.execPath,
      args: [
        '-e',
        program,
        handed,
        daemonStartupFailureFrame('lineage_mismatch').toString('base64'),
      ],
    }));
    const exitedBeforeItIsRead: SpawnDaemon = (input) =>
      spawnDaemon(input).pipe(
        Effect.tap(({ child }) =>
          Effect.promise(async () => {
            if (runs(child)) await once(child, 'exit');
            await delay(20);
          }),
        ),
      );

    expect(await start(installed, exitedBeforeItIsRead)).toEqual({
      kind: 'start-failed',
      reason: 'lineage_mismatch',
    });
    expect(readFileSync(handed, 'utf8')).toBe(passphrase);
    expect(recorded(installed)).toEqual(failedToStart('lineage_mismatch'));
  });

  it('keeps the reason of a failed start and adds a warning when the failure cannot be recorded', async () => {
    const installed = enrolled();
    blockRunRecord(installed);
    const daemon = standInDaemon({
      recordsItself: false,
      says: 'lineage_mismatch',
      exits: 'after-saying',
    });

    expect(await start(installed, daemon.spawnDaemon)).toEqual({
      kind: 'start-failed',
      reason: 'lineage_mismatch',
      historyDetail: 'the daemon run history could not be updated (EISDIR)',
    });
  });

  it('records a failed start under an unknown boot when the boot ID of the host cannot be read', async () => {
    const installed = enrolled();
    const daemon = standInDaemon({ says: 'lineage_mismatch', exits: 'after-saying' });

    await start(installed, daemon.spawnDaemon, {
      host: { ...defaultHostFacts, bootIdentity: () => ({ kind: 'unknown' }) },
    });

    expect(recorded(installed)).toMatchObject({
      boot: { kind: 'unknown' },
      end: { kind: 'failed_to_start', reason: 'lineage_mismatch' },
    });
  });

  it('ends a daemon that says nothing for ninety seconds with one SIGTERM and records readiness_timeout', async () => {
    const installed = enrolled();
    const daemon = standInDaemon({ says: undefined });
    withFakeTimeouts();
    const pending = start(installed, daemon.spawnDaemon);
    const { child, sent } = await waitingLaunch(installed, daemon);

    await vi.advanceTimersByTimeAsync(readinessMilliseconds - 1);
    const sentBeforeTheLimit = sent();
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual({ kind: 'start-failed', reason: 'readiness_timeout' });
    expect(sentBeforeTheLimit).toEqual([]);
    expect(sent()).toEqual(['SIGTERM']);
    expect(child.signalCode).toBe('SIGTERM');
    expect(recorded(installed)).toEqual(failedToStart('readiness_timeout'));
  });

  it('records no failed start while the daemon that it could not end keeps the daemon lock', async () => {
    const installed = enrolled();
    const daemon = standInDaemon({ says: undefined, exits: 'on-sigkill' });
    withFakeTimeouts();
    const pending = start(installed, daemon.spawnDaemon);
    const { child, kill, sent } = await waitingLaunch(installed, daemon);
    onTestFinished(() => kill.mockRestore());
    kill.mockReturnValue(true);

    await vi.advanceTimersByTimeAsync(readinessMilliseconds);
    await until(() => sent().length === 1);
    await vi.advanceTimersByTimeAsync(exitWaitMilliseconds);
    await until(() => sent().length === 2);
    await vi.advanceTimersByTimeAsync(exitWaitMilliseconds);

    expect(await pending).toEqual({ kind: 'start-failed', reason: 'readiness_timeout' });
    expect(sent()).toEqual(['SIGTERM', 'SIGKILL']);
    expect(runs(child)).toBe(true);
    expect(recorded(installed)).toEqual(startedBy(child));
    expect(existsSync(installed.startLockPath)).toBe(false);
  });

  const ext4Root = '/dev/sdc / ext4 rw,relatime 0 0\n';
  const windowsDrive = (mountPoint: string): string =>
    `C:\\134 ${mountPoint} 9p rw,noatime,aname=drvfs;path=C:\\134;uid=1000;gid=1000 0 0\n`;
  const wslHost = (mountTable: () => string): HostFacts => ({
    ...defaultHostFacts,
    kernelRelease: () => '5.15.167.4-microsoft-standard-WSL2',
    mountTable,
  });

  it.each([
    {
      mounts: 'has a Windows drive elsewhere',
      table: () => `${ext4Root}${windowsDrive('/mnt/c')}`,
    },
    {
      mounts: 'cannot be read',
      table: () => {
        throw new Error('EACCES');
      },
    },
  ])('starts the daemon under WSL when the mount table $mounts', async ({ table }) => {
    const installed = enrolled();
    const daemon = standInDaemon();

    expect(await start(installed, daemon.spawnDaemon, { host: wslHost(table) })).toEqual({
      kind: 'started',
      pid: pidOf(onlyChildOf(daemon)),
    });
  });

  it('refuses a state directory on a Windows drive mount without spawning, locking, or recording a daemon', async () => {
    const installed = installation();
    const daemon = standInDaemon();

    expect(
      await start(
        { ...installed, env: { ...installed.env, HOME: path.join(installed.root, 'home') } },
        daemon.spawnDaemon,
        { host: wslHost(() => `${ext4Root}${windowsDrive(installed.stateDirectory)}`) },
      ),
    ).toEqual({
      kind: 'refused',
      reason: 'directory_refused',
      refusal: {
        kind: 'windows-mounted-directory',
        directory: 'state',
        path: installed.stateDirectory,
        mountPoint: installed.stateDirectory,
        fileSystem: '9p',
      },
    });
    expect(daemon.children).toEqual([]);
    expect(readdirSync(installed.root)).toEqual([]);
  });
});

describe('a daemon that ignores SIGTERM', () => {
  it.each([
    {
      command: 'a start that heard nothing',
      behaviour: { says: undefined },
      launch: start,
      givesUpAfter: readinessMilliseconds,
      result: { kind: 'start-failed', reason: 'readiness_timeout' },
    },
    {
      command: 'a setup that read a malformed admission reply',
      behaviour: { says: undefined, admission: 'not-json' },
      launch: setUp,
      givesUpAfter: 0,
      result: matching.objectContaining({
        spawned: true,
        admission: { kind: 'unavailable', detail: 'malformed admission response' },
      }),
    },
  ])(
    'gets SIGKILL ten seconds later from $command, which holds the start lock and records nothing until then',
    async ({ behaviour, launch, givesUpAfter, result }) => {
      const installed = enrolled();
      const daemon = standInDaemon({ ...behaviour, exits: 'on-sigkill' });
      const signals: unknown[] = [];
      withFakeTimeouts();
      let reported = false;
      const pending = launch(installed, (input) =>
        daemon.spawnDaemon(input).pipe(
          Effect.tap(({ child }) =>
            Effect.sync(() => {
              const kill = child.kill.bind(child);
              vi.spyOn(child, 'kill').mockImplementation((signal) => {
                signals.push(signal);
                return kill(signal);
              });
            }),
          ),
        ),
      ).finally(() => {
        reported = true;
      });
      await until(() => recordText(installed) !== undefined && vi.getTimerCount() > 0);
      await vi.advanceTimersByTimeAsync(givesUpAfter);
      await until(() => signals.length === 1 && vi.getTimerCount() > 0);
      await vi.advanceTimersByTimeAsync(exitWaitMilliseconds - 1);

      const child = onlyChildOf(daemon);
      const second = standInDaemon();
      expect(await start(installed, second.spawnDaemon)).toEqual({
        kind: 'start-failed',
        reason: 'start_in_progress',
      });
      expect(second.children).toEqual([]);
      expect(recorded(installed)).toEqual(startedBy(child));
      expect({ reported, signals: [...signals] }).toEqual({
        reported: false,
        signals: ['SIGTERM'],
      });

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual(result);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(child.signalCode).toBe('SIGKILL');
      expect(recorded(installed)).toEqual(failedToStart('readiness_timeout'));
      expect(existsSync(installed.startLockPath)).toBe(false);
    },
  );
});

describe('unlocking the daemon', () => {
  it('refuses and signals nothing when a different daemon takes the installation during the prompt', async () => {
    const installed = enrolled();
    const locked = { says: 'locked', marker: installed.lockMarker } as const;
    const first = await runningDaemon(installed, locked);
    let second: ChildProcess | undefined;
    const prompt = promptDuring(async () => {
      await killed(first);
      second = await runningDaemon(installed, locked);
    });
    const unlockedDaemon = standInDaemon();

    const result = await Effect.runPromise(
      unlockRecordedDaemon({
        platform: 'linux',
        env: installed.env,
        readUnlockPassphrase: prompt.effect,
        host: defaultHostFacts,
        dependencies: {
          spawnDaemon: unlockedDaemon.spawnDaemon,
          spawnLockedDaemon: unlockedDaemon.spawnDaemon,
        },
      }),
    );

    expect(result).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'runs', run: { pid: pidOf(second) } },
      made: { entries: [] },
    });
    await delay(100);
    expect(second === undefined ? false : runs(second)).toBe(true);
    expect(unlockedDaemon.children).toEqual([]);
    expect(recorded(installed)).toMatchObject({ pid: pidOf(second), end: { kind: 'started' } });
    expect(prompt.bytes.every((byte) => byte === 0)).toBe(true);
  });
});

describe("setup's daemon start", () => {
  it.each([
    {
      answer: 'admits the enrollment',
      reply: admitted,
      admission: { kind: 'admitted', attemptId: 'attempt-1' },
    },
    {
      answer: 'rejects the enrollment',
      reply: rejected,
      admission: { kind: 'rejected', reason: 'attempt-pending' },
    },
  ])(
    'hands over the ready daemon that $answer while setup still holds the start lock, and leaves it running',
    async ({ reply, admission: decided }) => {
      const installed = withState();
      const daemon = standInDaemon({ admission: reply });
      const kept: unknown[] = [];

      const prepared = await setUp(installed, daemon.spawnDaemon, {
        onDaemonKept: (handed) => {
          kept.push({
            admission: handed.admission,
            startLockHeld: existsSync(installed.startLockPath),
          });
        },
      });

      const child = onlyChildOf(daemon);
      expect(prepared).toEqual({ spawned: true, admission: decided, child });
      expect(kept).toEqual([{ admission: decided, startLockHeld: true }]);
      expect(existsSync(installed.startLockPath)).toBe(false);
      expect(runs(child)).toBe(true);
      expect(recorded(installed)).toEqual(startedBy(child));
    },
  );

  it('records encrypted-file custody before it spawns the daemon and hands the daemon the unlock passphrase', async () => {
    const installed = withState();
    const daemon = standInDaemon({ admission: admitted });
    const unlock = passphraseRead();
    const custodyAtSpawn: unknown[] = [];

    await setUp(
      installed,
      (input) => {
        custodyAtSpawn.push(JSON.parse(readFileSync(installed.custodyPath, 'utf8')));
        return daemon.spawnDaemon(input);
      },
      { readUnlockPassphrase: unlock.effect },
    );

    expect(custodyAtSpawn).toEqual([{ version: 'custody.v1', mode: 'encrypted-file' }]);
    expect(statSync(installed.custodyPath).mode & 0o777).toBe(0o600);
    expect(daemon.passphrases).toEqual([passphrase]);
    expect(unlock.bytes.every((byte) => byte === 0)).toBe(true);
  });

  it('creates a missing state directory readable only by its owner under a permissive umask', async () => {
    const installed = installation();
    const previousUmask = process.umask(0o022);
    onTestFinished(() => {
      process.umask(previousUmask);
    });

    const prepared = await setUp(installed, standInDaemon({ admission: admitted }).spawnDaemon);

    expect(prepared.admission).toEqual({ kind: 'admitted', attemptId: 'attempt-1' });
    expect(statSync(installed.stateDirectory).mode & 0o777).toBe(0o700);
  });

  it('reports a state directory that it cannot create with the error code and no path', async () => {
    const installed = installation();
    writeFileSync(path.join(installed.root, 'blocker'), '');
    const daemon = standInDaemon();

    expect(
      await setUp(
        {
          env: {
            ...installed.env,
            STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(installed.root, 'blocker', 'state'),
          },
        },
        daemon.spawnDaemon,
      ),
    ).toEqual({
      spawned: false,
      admission: {
        kind: 'unavailable',
        detail: 'setup could not create the daemon state directory (ENOTDIR)',
      },
      child: undefined,
    });
    expect(daemon.children).toEqual([]);
    expect(readdirSync(installed.root)).toEqual(['blocker']);
  });

  const refusals: readonly {
    readonly when: string;
    readonly arrange?: (installed: Installation) => Promise<unknown>;
    readonly atPrompt?: (installed: Installation) => Promise<unknown>;
    readonly refuses?: boolean;
    readonly admission: unknown;
  }[] = [
    {
      when: 'a daemon already runs',
      arrange: runningDaemon,
      admission: { kind: 'daemon-running' },
    },
    {
      when: 'a program answers on the daemon socket',
      arrange: async ({ socketPath }) => {
        onTestFinished((await listenOnSocket(socketPath, 'closes')).close);
      },
      admission: {
        kind: 'occupied',
        occupied: { kind: 'socket-answers', path: matching.stringMatching(/runtime\.sock$/u) },
      },
    },
    ...startLockFaults.map(({ lock, take, setUp: detail }) => ({
      when: `the start lock ${lock}`,
      arrange: take,
      admission: { kind: 'unavailable', detail },
    })),
    {
      when: 'a directory is in the place of the start lock',
      arrange: async ({ startLockPath }) => mkdirSync(startLockPath),
      admission: {
        kind: 'unavailable',
        detail: matching.stringMatching(
          /^daemon start lock \S+composed-daemon-start\.lock could not be taken \(is a directory, not a regular file\)$/u,
        ),
      },
    },
    {
      when: 'the unlock passphrase is refused',
      refuses: true,
      admission: { kind: 'unlock-refused', message: 'refused unlock' },
    },
    {
      when: 'another process takes the daemon lock during the prompt',
      atPrompt: ({ stateDirectory }) => holdDaemonLock(stateDirectory),
      admission: {
        kind: 'occupied',
        occupied: { kind: 'lock-held', path: matching.stringMatching(/occupancy\.sqlite$/u) },
      },
    },
    {
      when: 'another daemon starts during the prompt',
      atPrompt: runningDaemon,
      admission: { kind: 'daemon-running' },
    },
  ];

  it.each(refusals)(
    'spawns nothing and records neither the release nor custody when $when',
    async ({ arrange, atPrompt, refuses, admission: expected }) => {
      const installed = withState();
      await arrange?.(installed);
      let before = recordText(installed);
      const prompts = vi.fn(async () => {
        await atPrompt?.(installed);
        before = recordText(installed);
      });
      const prompt = promptDuring(prompts);
      const daemon = standInDaemon();
      const recordRelease = vi.fn(() => undefined);

      expect(
        await setUp(installed, daemon.spawnDaemon, {
          recordRelease,
          readUnlockPassphrase: refuses
            ? Effect.succeed(refusedWithoutAPrompt('refused unlock'))
            : prompt.effect,
        }),
      ).toMatchObject({ spawned: false, admission: expected, child: undefined });
      expect(prompts).toHaveBeenCalledTimes(atPrompt === undefined ? 0 : 1);
      expect(daemon.children).toEqual([]);
      expect(recordRelease).not.toHaveBeenCalled();
      expect(existsSync(installed.custodyPath)).toBe(false);
      expect(recordText(installed)).toBe(before);
    },
  );

  it('spawns no daemon and wipes the unlock passphrase when the custody record cannot be written', async () => {
    const installed = withState();
    mkdirSync(path.join(installed.custodyPath, 'occupied'), { recursive: true });
    const daemon = standInDaemon();
    const unlock = passphraseRead();

    expect(
      await setUp(installed, daemon.spawnDaemon, { readUnlockPassphrase: unlock.effect }),
    ).toEqual({
      spawned: false,
      admission: { kind: 'unavailable', detail: 'setup could not record the custody mode' },
      child: undefined,
    });
    expect(daemon.children).toEqual([]);
    expect(unlock.bytes.every((byte) => byte === 0)).toBe(true);
    expect(recordText(installed)).toBeUndefined();
  });

  it('records release_files_missing and wipes the unlock passphrase when the daemon program is missing', async () => {
    const installed = withState();
    const unlock = passphraseRead();
    const spawnDaemon = spawnEnrollmentDaemonAs(undefined, () =>
      internalProgramLaunchIn(
        {
          kind: 'release',
          program: '/opt/stendar/bin/stendar',
          shipped: { kind: 'not-a-release', detail: '/opt/stendar/README.md is missing' },
        },
        'daemon',
      ),
    );

    expect(await setUp(installed, spawnDaemon, { readUnlockPassphrase: unlock.effect })).toEqual({
      spawned: false,
      admission: {
        kind: 'unavailable',
        detail: matching.stringContaining('/opt/stendar/README.md is missing'),
      },
      child: undefined,
    });
    expect(recorded(installed)).toEqual(failedToStart('release_files_missing'));
    expect(unlock.bytes.every((byte) => byte === 0)).toBe(true);
  });

  const blockedMigration =
    'The daemon exited before it became reachable: migration_blocked. This build cannot open the stored state. If a newer build last ran this state, install that build again. If a build from before the beta wrote it, start over with the steps under "Start over on the same version" on the Installation page. Otherwise keep the state directory as it is and send this report to support.';

  it.each([
    {
      exit: 'exits without an answer or a reason',
      behaviour: { says: undefined },
      admission: { kind: 'unavailable', detail: 'daemon exited 1' },
      reason: 'untyped',
    },
    {
      exit: 'exits with the refused unlock passphrase',
      behaviour: { says: 'unlock_passphrase_rejected' },
      admission: { kind: 'unlock-refused', message: 'unlock passphrase rejected' },
      reason: 'unlock_passphrase_rejected',
    },
    {
      exit: 'answers admission and then exits because the migration is blocked',
      behaviour: { says: 'migration_blocked', admission: admitted },
      admission: { kind: 'unavailable', detail: blockedMigration },
      reason: 'migration_blocked',
    },
    {
      exit: 'answers admission and then exits because the socket is in use',
      behaviour: { says: 'socket_in_use', admission: admitted },
      admission: {
        kind: 'occupied',
        occupied: { kind: 'socket-answers', path: matching.stringMatching(/runtime\.sock$/u) },
      },
      reason: 'socket_in_use',
    },
    {
      exit: 'answers admission and then exits because the socket is not private',
      behaviour: { says: 'socket_not_private', admission: admitted },
      admission: {
        kind: 'unavailable',
        detail:
          'Another user owns the daemon socket or its directory, or others can open it. Remove it, then start again.',
      },
      reason: 'socket_not_private',
    },
  ] as const)(
    'reports and records why the daemon ended when it $exit',
    async ({ behaviour, admission: expected, reason }) => {
      const installed = withState();
      const daemon = standInDaemon({ ...behaviour, exits: 'after-saying' });

      const prepared = await setUp(installed, daemon.spawnDaemon);

      expect(prepared.admission).toMatchObject(expected);
      expect(recorded(installed)).toEqual(failedToStart(reason));
    },
  );

  it('reports a refused unlock when the daemon has exited before setup reads its reason', async () => {
    const installed = withState();
    const daemon = standInDaemon({ says: 'unlock_passphrase_rejected', exits: 'after-saying' });

    const prepared = await setUp(installed, afterItsExit(daemon));

    expect(prepared.admission).toEqual({
      kind: 'unlock-refused',
      message: 'unlock passphrase rejected',
    });
    expect(recorded(installed)).toEqual(failedToStart('unlock_passphrase_rejected'));
  });

  it('keeps the reason of a failed start in its answer when the failure cannot be recorded', async () => {
    const installed = withState();
    blockRunRecord(installed);
    const daemon = standInDaemon({
      recordsItself: false,
      says: 'socket_in_use',
      exits: 'after-saying',
      admission: admitted,
    });

    const prepared = await setUp(installed, daemon.spawnDaemon);

    expect(prepared.admission).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'socket-answers', path: installed.socketPath },
      made: {
        entries: matching.arrayContaining([
          { change: { kind: 'daemon-start' }, outcome: 'ended' },
          { change: { kind: 'run-history' }, outcome: 'unfinished' },
        ]),
      },
    });
  });

  const failingSocket = (child: ChildProcess): void => {
    const socket = child.stdio[3];
    if (!(socket instanceof Socket)) throw new Error('the daemon has no admission channel');
    socket.once('resume', () => {
      socket.destroy(new Error('read ECONNRESET'));
    });
  };

  it.each([
    { fault: 'closes without an answer', reply: '', detail: 'enrollment admission closed' },
    {
      fault: 'fails',
      reply: undefined,
      arrange: failingSocket,
      detail: 'read ECONNRESET',
    },
    { fault: 'is malformed', reply: 'not-json', detail: 'malformed admission response' },
    {
      fault: 'names an empty human ID',
      reply: admission({ kind: 'initialized', humanId: '' }),
      detail: 'unexpected admission response',
    },
    {
      fault: 'names a human ID over 128 characters',
      reply: admission({ kind: 'initialized', humanId: 'h'.repeat(129) }),
      detail: 'unexpected admission response',
    },
    {
      fault: 'names a human ID with a control character',
      reply: admission({ kind: 'initialized', humanId: 'human\u0007present' }),
      detail: 'unexpected admission response',
    },
  ])(
    'stops the live daemon with one SIGTERM and records readiness_timeout when the admission reply $fault',
    async ({ reply, arrange, detail }) => {
      const installed = withState();
      const daemon = standInDaemon({ says: undefined, admission: reply });
      const signals: (() => unknown)[] = [];

      const prepared = await setUp(installed, (input) =>
        daemon.spawnDaemon(input).pipe(
          Effect.tap(({ child }) =>
            Effect.sync(() => {
              signals.push(signalsTo(child).sent);
              arrange?.(child);
            }),
          ),
        ),
      );

      const child = onlyChildOf(daemon);
      expect(prepared).toEqual({
        spawned: true,
        admission: { kind: 'unavailable', detail },
        child,
      });
      expect(signals.map((sent) => sent())).toEqual([['SIGTERM']]);
      expect(child.signalCode).toBe('SIGTERM');
      expect(recorded(installed)).toEqual(failedToStart('readiness_timeout'));
    },
    15_000,
  );

  it.each([
    {
      silence: 'never answers admission',
      reply: undefined,
      waits: enrollmentAdmissionResponseTimeoutMilliseconds,
      detail: 'enrollment admission timed out',
    },
    {
      silence: 'admits the enrollment and never becomes ready',
      reply: admitted,
      waits: readinessMilliseconds,
      detail: 'daemon did not become ready',
    },
    {
      silence: 'rejects the enrollment and never becomes ready',
      reply: rejected,
      waits: readinessMilliseconds,
      detail: 'daemon did not become ready',
    },
  ])(
    'stops the daemon and records readiness_timeout when it $silence',
    async ({ reply, waits, detail }) => {
      const installed = withState();
      const daemon = standInDaemon({ says: undefined, admission: reply });
      let answered = reply === undefined;
      withFakeTimeouts();
      const pending = setUp(installed, (input) =>
        daemon.spawnDaemon(input).pipe(
          Effect.tap(({ child }) =>
            Effect.sync(() => {
              child.stdio[3]?.once('close', () => {
                answered = true;
              });
            }),
          ),
        ),
      );
      await until(() => answered && recordText(installed) !== undefined && vi.getTimerCount() > 0);
      const child = onlyChildOf(daemon);
      const { sent } = signalsTo(child);

      await vi.advanceTimersByTimeAsync(waits);

      expect((await pending).admission).toEqual({ kind: 'unavailable', detail });
      expect(sent()).toEqual(['SIGTERM']);
      expect(recorded(installed)).toEqual(failedToStart('readiness_timeout'));
    },
  );
});

describe('a platform that cannot verify process ownership', () => {
  const detail = 'Detached daemon lifecycle requires Linux/WSL for process ownership verification.';

  it.each(['darwin', 'win32'] as const)(
    'gets no detached daemon from start or setup on %s',
    async (platform) => {
      const daemon = standInDaemon();
      const base = {
        readUnlockPassphrase: passphraseRead().effect,
        platform,
        env: {},
        dependencies: { spawnDaemon: daemon.spawnDaemon },
      };

      expect(await Effect.runPromise(startRecordedDaemon(base))).toEqual({
        kind: 'unavailable',
        detail,
      });
      expect(
        await Effect.runPromise(
          prepareDaemonAdmission({
            ...base,
            recordRelease: () => undefined,
            publicKey: new Uint8Array(32),
          }),
        ),
      ).toEqual({
        spawned: false,
        admission: { kind: 'unavailable', detail },
        child: undefined,
      });
      expect(daemon.children).toEqual([]);
    },
  );
});

const missingNodeHarness = fileURLToPath(new URL('./missing-node-harness.ts', import.meta.url));
const daemonDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));

const runCliWithoutNodeExecutable = async (argv: readonly string[], stdin: string) => {
  const { root, stateDirectory, env } = enrolled();
  for (const name of ['home', 'tmp']) mkdirSync(path.join(root, name), { mode: 0o700 });
  if (argv[0] === 'setup') rmSync(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, { recursive: true });
  const cli = spawn(process.execPath, ['--import', 'tsx', missingNodeHarness], {
    cwd: daemonDirectory,
    env: {
      ...env,
      PATH: process.env.PATH,
      HOME: path.join(root, 'home'),
      TMPDIR: path.join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(
        stateDirectory,
        'protected-secrets.enc.json',
      ),
      STENDAR_INTEGRATION_ARGV: JSON.stringify([
        ...argv,
        '--unlock-secret-fd',
        '3',
        '--automation',
      ]),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  onTestFinished(() => killed(cli));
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
  if (!(unlock instanceof Socket)) throw new Error('the CLI child has no unlock descriptor');
  unlock.on('error', () => undefined);
  unlock.end(passphrase);
  await once(cli, 'close');
  return { code: cli.exitCode, signal: cli.signalCode, stdout, stderr };
};

describe('daemon launch when the Node executable is missing', () => {
  it('daemon start reports a failed start without signalling its own process group', async () => {
    const ran = await runCliWithoutNodeExecutable(['daemon', 'start'], '');

    expect(ran, ran.stderr).toMatchObject({ signal: null, code: 3 });
    expect(JSON.parse(ran.stdout)).toMatchObject({
      result: { kind: 'command-failed', code: 'untyped' },
    });
  }, 60_000);

  it('setup reports a connection failure without signalling its own process group', async () => {
    const ran = await runCliWithoutNodeExecutable(
      ['setup', '--route', 'global', '--recovery-codes', 'decline'],
      'stendar-setup-passphrase\n',
    );

    expect(ran, ran.stderr).toMatchObject({ signal: null, code: 4 });
    expect(JSON.parse(ran.stdout)).toMatchObject({
      result: { kind: 'command-failed', code: 'CONNECTION_FAILURE' },
    });
  }, 60_000);
});
