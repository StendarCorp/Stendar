import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable, Writable } from 'node:stream';
import {
  resolveRunningInstallationLayout,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { DaemonHold, UserInstallation } from '@stendar/client-protocol/no-daemon';
import {
  processRunning,
  signalProcess,
  stopChild,
  stopProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { spawnEnrollmentDaemonAs, startRecordedDaemon } from '../src/integration/daemon-launch.js';
import { defaultHostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
import { recordCustody, requireFuser, writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock, type LockHolder } from './daemon-lock-holder.js';
import { TypedTerminal } from './passphrase-terminal-harness.js';

const sqliteBusy = 5;

type LockedDaemonInput = Parameters<ReturnType<typeof spawnEnrollmentDaemonAs>>[0];

interface InstallationFiles {
  readonly root: string;
  readonly lockPath: string;
  readonly recordPath: string;
}

const installations: InstallationFiles[] = [];
const unlockPassphrase = 'stendar-daemon-lock-unlock-passphrase';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-lock-'));
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  for (const directory of [state, config, path.join(root, 'home'), path.join(root, 'tmp')]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  recordCustody(config);
  writeEnrollmentClient(config, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_daemon_lock',
    receipt: { kind: 'enrolled' },
  });
  const installed = {
    root,
    state,
    lockPath: path.join(state, 'occupancy.sqlite'),
    recordPath: path.join(state, 'daemon-process.json'),
    env: {
      HOME: path.join(root, 'home'),
      TMPDIR: path.join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(state, 'protected-secrets.enc.json'),
      PATH: process.env.PATH,
    } satisfies NodeJS.ProcessEnv,
  };
  installations.push(installed);
  return installed;
};

type Installation = ReturnType<typeof installation>;

const userInstallationOf = (env: NodeJS.ProcessEnv): UserInstallation => {
  const layout = resolveRunningInstallationLayout({ platform: 'linux', env });
  const found = layout.kind === 'located' ? UserInstallation.of(layout) : undefined;
  if (found === undefined) throw new Error('the test installation belongs to this user');
  return found;
};

const lockIsHeld = (installed: InstallationFiles): boolean => {
  const database = new DatabaseSync(installed.lockPath, { readOnly: true, timeout: 0 });
  try {
    database.exec('SELECT count(*) FROM sqlite_schema');
    return false;
  } catch (cause) {
    if (cause instanceof Error && 'errcode' in cause && cause.errcode === sqliteBusy) return true;
    throw cause;
  } finally {
    database.close();
  }
};

const recordedDaemon = (installed: InstallationFiles): RecordedProcess => {
  const parsed: unknown = JSON.parse(readFileSync(installed.recordPath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('pid' in parsed && typeof parsed.pid === 'number') ||
    !('startTimeTicks' in parsed && typeof parsed.startTimeTicks === 'string')
  ) {
    throw new Error('the run record names no process');
  }
  return { pid: parsed.pid, startTime: parsed.startTimeTicks };
};

const opensOfLock = (installed: InstallationFiles, pid: number): number =>
  readdirSync(`/proc/${String(pid)}/fd`).filter((entry) => {
    try {
      return readlinkSync(`/proc/${String(pid)}/fd/${entry}`) === installed.lockPath;
    } catch {
      return false;
    }
  }).length;

const lockOwner = (installed: Installation): number => {
  expect(lockIsHeld(installed)).toBe(true);
  const { pid } = recordedDaemon(installed);
  expect(opensOfLock(installed, pid)).toBe(1);
  return pid;
};

const daemonToStop = (installed: InstallationFiles): RecordedProcess | undefined => {
  try {
    const daemon = recordedDaemon(installed);
    return opensOfLock(installed, daemon.pid) > 0 ? daemon : undefined;
  } catch {
    return undefined;
  }
};

afterEach(async () => {
  for (const installed of installations.splice(0)) {
    const daemon = daemonToStop(installed);
    if (daemon !== undefined) await stopProcess(daemon, { signal: 'SIGKILL' });
    rmSync(installed.root, { recursive: true, force: true });
  }
});

const run = async (
  argv: readonly string[],
  installed: Installation,
  input: { readonly stdin?: SecretInputStream } = {},
) => {
  let out = '';
  let err = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: input.stdin ?? (Readable.from([]) as SecretInputStream),
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: installed.env,
    platform: 'linux',
    stdinIsTTY: input.stdin !== undefined,
    nodeEngineRange: cliPackage.engines.node,
  });
  const parsed: unknown = JSON.parse(out.trim().split('\n').at(-1) ?? 'null');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const startLocked = async (installed: Installation): Promise<number> => {
  const started = await run(['daemon', 'start', '--locked'], installed);
  expect(started, started.err).toMatchObject({ code: 0, result: { kind: 'locked' } });
  return lockOwner(installed);
};

const startUnlocked = async (installed: Installation): Promise<number> => {
  const secret = path.join(installed.root, 'unlock-passphrase');
  writeFileSync(secret, unlockPassphrase, { mode: 0o600 });
  const started = await run(
    ['daemon', 'start', '--unlock-secret-fd', String(openSync(secret, 'r')), '--automation'],
    installed,
  );
  expect(started, started.err).toMatchObject({ code: 0, result: { kind: 'started' } });
  return lockOwner(installed);
};

const unlock = (installed: Installation, typed: string) =>
  run(['daemon', 'unlock'], installed, { stdin: new TypedTerminal([typed]) });

const daemonCommands = [
  { command: ['stop'], outcome: 'Stendar sent no signal.', again: '`stendar daemon stop` again' },
  {
    command: ['start', '--locked'],
    outcome: 'Stendar started nothing.',
    again: '`stendar daemon start` again',
  },
  { command: ['unlock'], outcome: 'Nothing was unlocked.', again: '`stendar daemon unlock` again' },
] as const;

const runRecord = (pid: number, version: 'daemon-process.v1' | 'daemon-process.v2') => ({
  version,
  boot: defaultHostFacts.bootIdentity(),
  pid,
  startTimeTicks: defaultHostFacts.processStartTime(pid) ?? 'unknown',
  startedAt: '2026-11-15T06:00:00.000Z',
  end: { kind: 'started' as const },
});

const recordsThatNameNoHolder = [
  { record: 'is missing', write: () => undefined },
  {
    record: 'names it in the version that a launcher wrote',
    write: (installed: Installation, holder: LockHolder) =>
      writeRunRecord(installed.state, runRecord(holder.pid, 'daemon-process.v1')),
  },
  {
    record: 'names it with another start time',
    write: (installed: Installation, holder: LockHolder) =>
      writeRunRecord(installed.state, {
        ...runRecord(holder.pid, 'daemon-process.v2'),
        startTimeTicks: '1',
      }),
  },
  {
    record: 'names it from another boot',
    write: (installed: Installation, holder: LockHolder) =>
      writeRunRecord(installed.state, {
        ...runRecord(holder.pid, 'daemon-process.v2'),
        boot: { kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' },
      }),
  },
] as const;

const recordIn = (installed: Installation): string | undefined =>
  existsSync(installed.recordPath) ? readFileSync(installed.recordPath, 'utf8') : undefined;

const commandIn = (message: string, program: string): string => {
  const command = new RegExp(`\`(${program} [^\`]+)\``, 'u').exec(message)?.[1];
  if (command === undefined) throw new Error(`the message names no ${program} command`);
  return command;
};

describe('a daemon lock that another process holds', { timeout: 60_000 }, () => {
  it.each(recordsThatNameNoHolder)(
    'makes every daemon command give the command that finds the holder and touch nothing when the run record $record',
    async ({ write }) => {
      const installed = installation();
      const holder = await holdDaemonLock(installed.state);
      write(installed, holder);
      const written = recordIn(installed);

      for (const { command, outcome, again } of daemonCommands) {
        const next = command[0] === 'unlock' ? '`stendar daemon start`' : again;
        expect(await run(['daemon', ...command], installed)).toMatchObject({
          code: 3,
          result: { kind: 'command-failed', code: 'daemon_unconfirmed' },
          err: `A process holds the daemon lock ${installed.lockPath}, and the daemon run record does not name it. ${outcome} Find that process with \`fuser ${installed.lockPath}\`. If no other stendar command runs, end it. If that shows no process, restart this computer, then run ${next}.\n`,
        });
      }
      const status = await run(['daemon', 'status'], installed);

      expect(status).toMatchObject({
        code: 3,
        result: { runState: 'unknown' },
        err: `A daemon may still run: a process holds the daemon lock ${installed.lockPath}, and the daemon run record does not name it. Find that process with \`fuser ${installed.lockPath}\`. If no other stendar command runs, end it. If that shows no process, restart this computer.\n`,
      });
      expect(holder.runs()).toBe(true);
      expect(recordIn(installed)).toBe(written);
    },
  );

  it('lets the commands through once the process that the named command finds has ended', async (context) => {
    requireFuser(context);
    const installed = installation();
    const holder = await holdDaemonLock(installed.state);
    const refused = await run(['daemon', 'stop'], installed);

    const found = execFileSync('/bin/sh', ['-c', commandIn(refused.err, 'fuser')], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    expect(found.toString('utf8').trim()).toBe(String(holder.pid));
    await holder.end();

    expect(await run(['daemon', 'stop'], installed)).toMatchObject({
      code: 0,
      result: { kind: 'not-running' },
    });
    expect(processRunning(await startLocked(installed))).toBe(true);
  });

  it.each([
    [
      'has a damaged header',
      (file: string) => writeFileSync(file, 'x'.repeat(100), { flag: 'r+' }),
    ],
    ['was emptied', (file: string) => truncateSync(file)],
    ['was overwritten', (file: string) => writeFileSync(file, 'not a database '.repeat(900))],
  ])('stays held when the file %s afterwards', async (_label, damage) => {
    const installed = installation();
    const holder = await holdDaemonLock(installed.state);
    damage(installed.lockPath);

    const refused = await run(['daemon', 'stop'], installed);
    const status = await run(['daemon', 'status'], installed);

    expect(refused.err).toContain(`A process holds the daemon lock ${installed.lockPath}`);
    expect(status.err).toContain(`a process holds the daemon lock ${installed.lockPath}`);
    expect(holder.runs()).toBe(true);
  });
});

describe('a daemon lock that nobody holds', { timeout: 60_000 }, () => {
  it.each(['daemon-process.v1', 'daemon-process.v2'] as const)(
    'makes a %s record that names a live process mean nothing, so that process gets no signal',
    async (version) => {
      const installed = installation();
      const other = spawn('sleep', ['600'], { stdio: 'ignore' });
      onTestFinished(async () => {
        await stopChild(other);
      });
      const pid = other.pid ?? 0;
      await vi.waitFor(() => expect(defaultHostFacts.processStartTime(pid)).toBeDefined());
      writeRunRecord(installed.state, runRecord(pid, version));
      const written = recordIn(installed);

      const status = await run(['daemon', 'status'], installed);
      const stopped = await run(['daemon', 'stop'], installed);
      const unlocked = await run(['daemon', 'unlock'], installed);

      expect(status).toMatchObject({ code: 0, result: { runState: 'exited_unexpectedly' } });
      expect(stopped).toMatchObject({ code: 0, result: { kind: 'not-running' } });
      expect(unlocked).toMatchObject({ code: 2, result: { code: 'not_running' } });
      expect(recordIn(installed)).toBe(written);
      expect(other.signalCode).toBeNull();
      expect(processRunning(pid)).toBe(true);
    },
  );

  it.each([
    {
      file: 'a damaged file',
      place: (lock: string) => writeFileSync(lock, 'not a database '.repeat(900), { mode: 0o600 }),
      step: (lock: string) =>
        `Let this account read and write that file, on a disk that supports file locks. If it is damaged, check with \`fuser ${lock}\` that no process has it open, then remove it`,
    },
    {
      file: 'a link to a sound lock file',
      place: (lock: string) => {
        const elsewhere = `${lock}.elsewhere`;
        const database = new DatabaseSync(elsewhere);
        database.exec('PRAGMA user_version = 1');
        database.close();
        symlinkSync(elsewhere, lock);
      },
      step: (lock: string) => `Remove ${lock}, which is not a lock file that Stendar made`,
    },
    {
      file: 'a link to nothing',
      place: (lock: string) => symlinkSync(`${lock}.missing`, lock),
      step: (lock: string) => `Remove ${lock}, which is not a lock file that Stendar made`,
    },
    {
      file: 'a directory',
      place: (lock: string) => {
        mkdirSync(lock);
      },
      step: (lock: string) => `Remove ${lock}, which is not a lock file that Stendar made`,
    },
    {
      file: 'a named pipe',
      place: (lock: string) => {
        execFileSync('mkfifo', [lock]);
      },
      step: (lock: string) => `Remove ${lock}, which is not a lock file that Stendar made`,
    },
  ])(
    'reads as unknown with $file at its path, and every command works again after the step it names',
    async ({ place, step }) => {
      const installed = installation();
      const { lockPath } = installed;
      place(lockPath);

      const status = await run(['daemon', 'status'], installed);

      expect(status).toMatchObject({ code: 3, result: { runState: 'unknown' } });
      expect(status.err).toContain(
        `A daemon may still run: Stendar could not tell whether a daemon holds the lock ${lockPath} (`,
      );
      expect(status.err.endsWith(`). ${step(lockPath)}.\n`), status.err).toBe(true);
      for (const { command, outcome, again } of daemonCommands) {
        const refused = await run(['daemon', ...command], installed);
        expect(refused).toMatchObject({ code: 3, result: { code: 'daemon_unconfirmed' } });
        expect(
          refused.err.endsWith(`). ${outcome} ${step(lockPath)}, then run ${again}.\n`),
          refused.err,
        ).toBe(true);
      }

      rmSync(lockPath, { recursive: true });
      expect(await run(['daemon', 'stop'], installed)).toMatchObject({
        code: 0,
        result: { kind: 'not-running' },
      });
      expect(processRunning(await startLocked(installed))).toBe(true);
    },
  );
});

describe('the lock of a running daemon', { timeout: 120_000 }, () => {
  it('stays with the recorded process when a locked daemon unlocks and when it locks again', async () => {
    const installed = installation();
    const pids = [await startUnlocked(installed)];
    expect(await run(['daemon', 'stop'], installed)).toMatchObject({ code: 0 });
    expect(lockIsHeld(installed)).toBe(false);
    pids.push(await startLocked(installed));

    expect(await unlock(installed, 'a-wrong-unlock-passphrase')).toMatchObject({
      result: { kind: 'unlock-failed', relocked: true },
    });
    pids.push(lockOwner(installed));
    const unlocked = await unlock(installed, unlockPassphrase);
    pids.push(lockOwner(installed));

    expect(unlocked).toMatchObject({ code: 0, result: { kind: 'unlocked', pid: pids.at(-1) } });
    expect(new Set(pids).size).toBe(4);
    expect(pids.map((pid) => processRunning(pid))).toEqual([false, false, false, true]);
  });

  it.each([
    ['locked', startLocked],
    ['unlocked', startUnlocked],
  ] as const)(
    'comes back by itself after its file is removed or replaced under a %s daemon',
    async (_label, start) => {
      const installed = installation();
      const pid = await start(installed);

      rmSync(installed.lockPath);
      await vi.waitFor(() => expect(lockOwner(installed)).toBe(pid), 20_000);
      copyFileSync(installed.lockPath, `${installed.lockPath}.copy`);
      renameSync(`${installed.lockPath}.copy`, installed.lockPath);
      await vi.waitFor(() => expect(lockOwner(installed)).toBe(pid), 20_000);

      expect(await run(['daemon', 'stop'], installed)).toMatchObject({
        code: 0,
        result: { kind: 'stopped', pid },
      });
    },
  );

  it.each([
    ['locked', startLocked],
    ['unlocked', startUnlocked],
  ] as const)(
    'ends a %s daemon once another process keeps the lock at its path, and the next start works when that process has ended',
    async (_label, start) => {
      const installed = installation();
      const pid = await start(installed);
      const elsewhere = path.join(installed.root, 'elsewhere');
      mkdirSync(elsewhere);
      const holder = await holdDaemonLock(elsewhere);

      renameSync(path.join(elsewhere, 'occupancy.sqlite'), installed.lockPath);

      await vi.waitFor(() => expect(processRunning(pid)).toBe(false), 20_000);
      expect(readFileSync(path.join(installed.state, 'daemon-stderr.log'), 'utf8')).toContain(
        'OccupancyLost',
      );
      expect(await run(['daemon', 'stop'], installed)).toMatchObject({
        code: 3,
        result: { code: 'daemon_unconfirmed' },
      });
      expect(holder.runs()).toBe(true);
      await holder.end();
      expect(await startLocked(installed)).not.toBe(pid);
    },
  );

  it('is never missed by a status that is asked without a pause while a daemon starts, and stays with that daemon while its file is replaced', async () => {
    const installed = installation();
    const seen: unknown[] = [];
    const askUntil = async (work: Promise<unknown>): Promise<void> => {
      const ended = work.then(
        () => 'ended',
        () => 'ended',
      );
      while ((await Promise.race([ended, Promise.resolve('goes on')])) !== 'ended') {
        const { result } = await run(['daemon', 'status'], installed);
        seen.push(
          typeof result === 'object' && result !== null && 'runState' in result
            ? result.runState
            : result,
        );
      }
      await work;
    };

    await askUntil(startLocked(installed));
    const { pid } = recordedDaemon(installed);
    const started = seen.findIndex((state) => state !== 'never_started');
    expect(seen.slice(started)).not.toContain('never_started');
    expect(['never_started', 'not_responding', 'locked']).toEqual(
      matching.arrayContaining([...new Set(seen)]),
    );

    const replaceFile = async (): Promise<void> => {
      for (let time = 0; time < 5; time += 1) {
        copyFileSync(installed.lockPath, `${installed.lockPath}.copy`);
        renameSync(`${installed.lockPath}.copy`, installed.lockPath);
        await vi.waitFor(() => expect(lockOwner(installed)).toBe(pid), 20_000);
      }
    };
    await askUntil(replaceFile());

    expect(processRunning(pid)).toBe(true);
    expect((await run(['daemon', 'status'], installed)).result).toMatchObject({
      runState: 'locked',
    });
  });

  it('names nobody by the run record of another installation, so stop ends neither daemon', async () => {
    const installed = installation();
    const other = installation();
    const pid = await startLocked(installed);
    const otherPid = await startLocked(other);
    const own = readFileSync(installed.recordPath);
    copyFileSync(other.recordPath, installed.recordPath);

    expect((await run(['daemon', 'status'], installed)).result).toMatchObject({
      runState: 'unknown',
    });
    expect(await run(['daemon', 'stop'], installed)).toMatchObject({
      code: 3,
      result: { code: 'daemon_unconfirmed' },
    });
    expect([pid, otherPid].map((daemon) => processRunning(daemon))).toEqual([true, true]);

    writeFileSync(installed.recordPath, own);
    expect(await run(['daemon', 'stop'], installed)).toMatchObject({
      code: 0,
      result: { kind: 'stopped', pid },
    });
    expect(processRunning(otherPid)).toBe(true);
  });

  it('names nobody in a hard-linked copy of a running installation, although both share one lock file', async () => {
    const installed = installation();
    const copy = installation();
    const pid = await startLocked(installed);
    rmSync(copy.state, { recursive: true });
    execFileSync('cp', ['-al', installed.state, copy.state]);

    expect(await run(['daemon', 'stop'], copy)).toMatchObject({
      code: 3,
      result: { code: 'daemon_unconfirmed' },
    });
    expect(processRunning(pid)).toBe(true);
    rmSync(copy.state, { recursive: true });
  });

  it('keeps its marker and stays a locked daemon when a start took the lock while its file was gone', async () => {
    const installed = installation();
    const pid = await startLocked(installed);
    const first = recordedDaemon(installed);
    signalProcess(first, 'SIGSTOP');
    rmSync(installed.lockPath);

    const second = await Effect.runPromise(
      startRecordedDaemon({
        platform: 'linux',
        env: installed.env,
        locked: true,
        dependencies: {
          spawnLockedDaemon: (input) =>
            Effect.gen(function* () {
              signalProcess(first, 'SIGCONT');
              yield* Effect.promise(() =>
                vi.waitFor(() => expect(lockOwner(installed)).toBe(pid), 20_000),
              );
              return yield* spawnEnrollmentDaemonAs(undefined)(input);
            }),
        },
      }),
    );

    expect(second).toEqual({ kind: 'start-failed', reason: 'installation_occupied' });
    expect((await run(['daemon', 'status'], installed)).result).toMatchObject({
      runState: 'locked',
    });
    expect(await run(['daemon', 'start', '--locked'], installed)).toMatchObject({
      code: 0,
      result: { kind: 'already-locked', pid },
    });
  });

  it('is recorded as soon as the record can be written, also when that was not so at the start', async () => {
    const installed = installation();
    mkdirSync(installed.recordPath);

    const started = await run(['daemon', 'start', '--locked'], installed);
    rmSync(installed.recordPath, { recursive: true });
    await vi.waitFor(() => expect(existsSync(installed.recordPath)).toBe(true), 20_000);

    expect(started).toMatchObject({ code: 0, result: { kind: 'locked' } });
    expect(await run(['daemon', 'stop'], installed)).toMatchObject({
      code: 0,
      result: { kind: 'stopped' },
    });
  });

  it('survives every other read of the state directory, because the daemon opens the file once', async () => {
    const installed = installation();
    const pid = await startUnlocked(installed);

    await run(['daemon', 'status'], installed);
    await run(['doctor'], installed);
    await run(['support-bundle', path.join(installed.root, 'bundle.json')], installed);

    expect(existsSync(path.join(installed.root, 'bundle.json'))).toBe(true);
    expect(lockOwner(installed)).toBe(pid);
  });

  it('is needed for each daemon process, because a turn starts one', async () => {
    const installed = installation();
    const started = path.join(installed.root, 'started');
    const spawnDaemon = spawnEnrollmentDaemonAs(undefined, () => ({
      command: '/bin/sh',
      args: ['-c', `echo one >> ${started}`],
    }));
    const hold = DaemonHold.onInstallation({
      installation: userInstallationOf(installed.env),
      host: defaultHostFacts,
    });

    const both = hold.settledWhileNoDaemonRuns((held) =>
      Effect.runPromise(
        held.launch({ kind: 'daemon-start' }, (turn) =>
          Effect.gen(function* () {
            const input = {
              turn,
              locked: true as const,
              env: installed.env,
              stateDirectory: installed.state,
              logDescriptor: openSync(path.join(installed.root, 'log'), 'a', 0o600),
            };
            const { child } = yield* spawnDaemon(input);
            yield* Effect.promise(async () => {
              if (child.exitCode === null) await once(child, 'exit');
            });
            yield* spawnDaemon(input);
          }),
        ),
      ),
    );

    await expect(both).rejects.toThrow('this launch turn is over');
    expect(readFileSync(started, 'utf8')).toBe('one\n');
  });

  it('goes to one daemon when a second one takes it between the check and the launch', async () => {
    const installed = installation();
    const spawnDaemon = (input: LockedDaemonInput) =>
      spawnEnrollmentDaemonAs(undefined)(input).pipe(
        Effect.tap(({ child }) =>
          Effect.sync(() => {
            onTestFinished(async () => {
              await stopChild(child);
            });
          }),
        ),
      );
    let first: number | undefined;
    const result = await Effect.runPromise(
      startRecordedDaemon({
        platform: 'linux',
        env: installed.env,
        locked: true,
        dependencies: {
          spawnLockedDaemon: (input) =>
            Effect.gen(function* () {
              yield* DaemonHold.onInstallation({
                installation: userInstallationOf(installed.env),
                host: defaultHostFacts,
              }).whileNoDaemonRuns((held) =>
                held.launch({ kind: 'daemon-start' }, (turn) =>
                  Effect.map(spawnDaemon({ ...input, turn }), ({ child }) => {
                    first = child.pid;
                  }),
                ),
              );
              yield* Effect.promise(() =>
                vi.waitFor(() => expect(lockOwner(installed)).toBe(first), 20_000),
              );
              return yield* spawnDaemon(input);
            }),
        },
      }),
    );

    expect(result).toEqual({ kind: 'start-failed', reason: 'installation_occupied' });
    expect(first).toBeDefined();
    expect(lockOwner(installed)).toBe(first);
    expect(await run(['daemon', 'start', '--locked'], installed)).toMatchObject({
      code: 0,
      result: { kind: 'already-locked', pid: first },
    });
  });
});
