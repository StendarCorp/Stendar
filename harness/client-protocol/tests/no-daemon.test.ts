import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Effect } from 'effect';
import { onTestFinished, describe, expect, it, vi } from 'vitest';
import {
  readHostBootIdentity,
  readProcessStartTime,
  recordEncryptedFileCustody,
  recordFailedDaemonStart,
  recordStoppedDaemon,
  writeSetupReleaseRecord,
  type DaemonRunHost,
} from '../src/installation.js';
import {
  DaemonHold,
  UserInstallation,
  type InstallationQuestion,
  type LaunchTurn,
  type NoDaemon,
} from '../src/no-daemon.js';
import { requireLane } from '../../../tests/applicability.js';

const host: DaemonRunHost = {
  bootIdentity: readHostBootIdentity,
  processStartTime: readProcessStartTime,
};

const installationIn = (parent: string, name: string): UserInstallation => {
  const installation = UserInstallation.of({
    profile: 'same-user',
    configDirectory: path.join(parent, name, 'config'),
    stateDirectory: path.join(parent, name, 'state'),
    socketPath: path.join(parent, name, 'runtime.sock'),
  });
  if (installation === undefined) throw new Error('the test installation belongs to this user');
  mkdirSync(installation.stateDirectory, { recursive: true, mode: 0o700 });
  return installation;
};

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-no-daemon-'));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
};

const lockFile = (installation: UserInstallation): string =>
  path.join(installation.stateDirectory, 'occupancy.sqlite');

const identityOf = (entry: string): string => {
  const { dev, ino } = statSync(entry);
  return `${String(dev)}:${String(ino)}`;
};

const runRecord = (installation: UserInstallation): string =>
  path.join(installation.stateDirectory, 'daemon-process.json');

const whileHeld = <T>(
  installation: UserInstallation,
  work: (held: NoDaemon) => Promise<T> | T,
  question: Partial<InstallationQuestion> = {},
) => DaemonHold.onInstallation({ installation, host, ...question }).settledWhileNoDaemonRuns(work);

const canBeLocked = (installation: UserInstallation): boolean => {
  const database = new DatabaseSync(lockFile(installation), { timeout: 0 });
  try {
    database.exec('BEGIN EXCLUSIVE');
    return true;
  } catch {
    return false;
  } finally {
    database.close();
  }
};

const otherProcess = async (program: string, argument: string): Promise<ChildProcess> => {
  const child = spawn(
    process.execPath,
    ['-e', `${program};process.stdout.write('up');setInterval(() => undefined, 1000)`, argument],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  onTestFinished(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  });
  await once(child.stdout, 'data');
  return child;
};

const locking = `const database = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
database.exec('BEGIN EXCLUSIVE')`;

const recordOf = (child: ChildProcess, installation: UserInstallation) => ({
  version: 'daemon-process.v2',
  boot: readHostBootIdentity(),
  pid: child.pid,
  startTimeTicks: child.pid === undefined ? '0' : readProcessStartTime(child.pid),
  startedAt: '2026-10-26T12:00:00.000Z',
  end: { kind: 'started' },
  place: {
    directory: identityOf(installation.stateDirectory),
    lockFile: identityOf(lockFile(installation)),
  },
});

const writeRecord = (installation: UserInstallation, record: unknown): void => {
  writeFileSync(runRecord(installation), `${JSON.stringify(record)}\n`, { mode: 0o600 });
};

const lostAt = (installation: UserInstallation) => ({
  kind: 'lock-lost',
  path: lockFile(installation),
  detail: 'its file was removed or replaced',
});

const replaceLock = (installation: UserInstallation): void => {
  writeFileSync(`${lockFile(installation)}.new`, '');
  renameSync(`${lockFile(installation)}.new`, lockFile(installation));
};

const recordedRun = {
  version: 'daemon-process.v2',
  boot: { kind: 'unknown' },
  pid: 4_194_304,
  startTimeTicks: '100',
  startedAt: '2026-10-26T12:00:00.000Z',
  end: { kind: 'started' },
  place: { directory: '1:1', lockFile: '1:1' },
} as const;

const launching = (held: NoDaemon, start: Effect.Effect<string> = Effect.succeed('')) =>
  Effect.runPromise(held.launch({ kind: 'daemon-start' }, () => start));

describe('work that needs an installation without a daemon', () => {
  it('holds the lock from before the socket is asked until the work ends, also when it fails', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const free: Record<string, boolean> = {};

    await expect(
      whileHeld(
        installation,
        () => {
          free['during the work'] = canBeLocked(installation);
          throw new Error('the work failed');
        },
        {
          observeListener: async () => {
            free['during the question'] = canBeLocked(installation);
            return { kind: 'absent' };
          },
        },
      ),
    ).rejects.toThrow('the work failed');

    expect(free).toEqual({ 'during the question': false, 'during the work': false });
    expect(readdirSync(installation.stateDirectory)).toEqual([]);
  });

  it('does not run when the lock file is replaced while the socket is asked', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const work = vi.fn();

    expect(
      await whileHeld(installation, work, {
        observeListener: async () => {
          replaceLock(installation);
          return { kind: 'absent' };
        },
      }),
    ).toMatchObject({
      kind: 'occupied',
      occupied: lostAt(installation),
    });
    expect(work).not.toHaveBeenCalled();
  });

  it.each<[string, (held: NoDaemon, installation: UserInstallation) => unknown]>([
    [
      'swallows the refused write',
      (held, installation) => {
        replaceLock(installation);
        try {
          held.requireHeld();
        } catch {
          return 'went on';
        }
        return 'was not refused';
      },
    ],
    [
      'fails for another reason',
      (_held, installation) => {
        replaceLock(installation);
        throw new Error('no such file');
      },
    ],
    [
      'finishes without asking for the lock',
      (_held, installation) => {
        replaceLock(installation);
        return 'finished';
      },
    ],
    [
      'gets its lock file back after a refused write',
      (held, installation) => {
        const file = lockFile(installation);
        renameSync(file, `${file}.kept`);
        expect(held.isHeld).toBe(false);
        renameSync(`${file}.kept`, file);
        return 'finished';
      },
    ],
  ])('gives the answer of a lost lock when the work loses it and %s', async (_label, work) => {
    const installation = installationIn(temporaryDirectory(), 'one');

    expect(await whileHeld(installation, (held) => work(held, installation))).toMatchObject({
      kind: 'occupied',
      occupied: lostAt(installation),
    });
  });

  it('keeps the result of work that handed the lock over, whatever happens to the file afterwards', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');

    const outcome = await whileHeld(installation, async (held) => {
      await launching(held);
      replaceLock(installation);
      return held.isHeld;
    });

    expect(outcome).toEqual({ kind: 'done', value: false });
  });

  it('covers the old and the new state directory once the work has moved the state and taken the lock again', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const moved = `${installation.stateDirectory}-old`;
    const hold = DaemonHold.onInstallation({ installation, host });
    const losing = (lost: (current: string, old: string) => string) =>
      hold.settledWhileNoDaemonRuns(async (held, takeAgain) => {
        rmSync(moved, { recursive: true, force: true });
        held.moveState(moved);
        mkdirSync(installation.stateDirectory, { mode: 0o700 });
        expect(await takeAgain()).toBeUndefined();
        held.requireHeld();
        rmSync(lost(lockFile(installation), path.join(moved, 'occupancy.sqlite')));
      });

    expect(await losing((current) => current)).toMatchObject({
      kind: 'occupied',
      occupied: lostAt(installation),
    });
    expect(await losing((_current, old) => old)).toMatchObject({
      kind: 'occupied',
      occupied: { ...lostAt(installation), path: path.join(moved, 'occupancy.sqlite') },
    });
  });

  it('does not run while a program answers on the socket, and leaves the lock free', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const server = createServer((contact) => {
      contact.destroy();
    });
    server.listen(installation.socketPath);
    await once(server, 'listening');
    onTestFinished(() => {
      server.close();
    });
    const work = vi.fn();

    expect(await whileHeld(installation, work)).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'socket-answers', path: installation.socketPath },
    });
    expect(work).not.toHaveBeenCalled();
    expect(readdirSync(installation.stateDirectory)).toEqual([]);
  });

  it('can use the proof up once, which frees the lock at that moment', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');

    const used = await whileHeld(installation, async (held) => {
      await launching(held);
      const free = canBeLocked(installation);
      return { free, again: () => held.requireHeld() };
    });

    if (used.kind !== 'done') throw new Error('the installation is occupied');
    expect(used.value.free).toBe(true);
    expect(used.value.again).toThrow('was handed over');
  });
});

describe('the turn to launch', () => {
  it('can be spent once, and not at all when the launch is over', async () => {
    const installation = installationIn(temporaryDirectory(), 'turn');
    const turns: LaunchTurn[] = [];
    const launch = (spend: (turn: LaunchTurn) => void) =>
      whileHeld(installation, (held) =>
        Effect.runPromise(
          held.launch({ kind: 'daemon-start' }, (turn) =>
            Effect.sync(() => {
              turns.push(turn);
              spend(turn);
            }),
          ),
        ),
      );

    await launch((turn) => {
      turn.spend();
      expect(() => turn.spend()).toThrow('this launch turn is over');
    });
    await launch(() => undefined);

    expect(turns).toHaveLength(2);
    for (const turn of turns) expect(() => turn.spend()).toThrow('this launch turn is over');
  });
});

describe('the record of what a command changed', () => {
  const own = (file: string) => ({ kind: 'own-file' as const, path: file });

  it('says for each change whether it was made, only began, or never came because the lock was lost', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const hold = DaemonHold.onInstallation({ installation, host });

    const answer = await hold.settledWhileNoDaemonRuns(async (held) => {
      held.change(own('a'), () => undefined);
      expect(() =>
        held.change(own('b'), () => {
          throw new Error('the disk is full');
        }),
      ).toThrow('the disk is full');
      await held.changeByCommand({ kind: 'service-enable' }, async () => ({ code: 0 }));
      await held.changeByCommand({ kind: 'service-disable' }, async () => ({ code: 1 }));
      replaceLock(installation);
      held.change(own('c'), () => undefined);
    });

    expect(answer).toMatchObject({ kind: 'occupied', occupied: lostAt(installation) });
    expect(answer.kind === 'occupied' && answer.made.entries).toEqual([
      { change: own('a'), outcome: 'done' },
      { change: own('b'), outcome: 'unfinished' },
      { change: { kind: 'service-enable' }, outcome: 'done' },
      { change: { kind: 'service-disable' }, outcome: 'unfinished' },
    ]);
  });

  it('covers all that one command does with its hold, from the stop signal to the launch and its end', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    const holder = await otherProcess(locking, lockFile(installation));
    writeRecord(installation, recordOf(holder, installation));
    const hold = DaemonHold.onInstallation({
      installation,
      host,
      signal: ({ pid }) => (holder.kill('SIGKILL') && pid === holder.pid ? 'sent' : 'gone'),
    });
    const moved = `${installation.stateDirectory}-old`;

    const exited = once(holder, 'exit');
    const found = await hold.settledWhileNoDaemonRuns(() => undefined);
    if (found.kind === 'occupied' && found.occupied.kind === 'runs') found.occupied.stop();
    await exited;
    await hold.requestStop(
      { kind: 'service-stop' },
      () => 'refused',
      (said) => said === 'done',
    );
    await hold.settledWhileNoDaemonRuns(async (held) => {
      held.moveState(moved);
      const { launched, hasEnded } = await launching(held, Effect.succeed('a daemon'));
      expect(launched).toBe('a daemon');
      expect(hold.made.outcomeOf('daemon-start')).toBe('done');
      hasEnded();
    });
    await hold.settledWhileNoDaemonRuns(async (held) => {
      await Effect.runPromise(
        held.launch(
          { kind: 'service-start' },
          () => Effect.succeed('refused'),
          (said) => said === 'done',
        ),
      );
    });

    expect(hold.made.entries).toEqual([
      { change: { kind: 'daemon-stop', pid: holder.pid }, outcome: 'done' },
      { change: { kind: 'service-stop' }, outcome: 'unfinished' },
      {
        change: {
          kind: 'moved-aside',
          directory: 'state',
          from: installation.stateDirectory,
          to: moved,
        },
        outcome: 'done',
      },
      { change: { kind: 'daemon-start' }, outcome: 'ended' },
      { change: { kind: 'service-start' }, outcome: 'unfinished' },
    ]);
    expect(hold.made.outcomeOf('service-enable')).toBeUndefined();
  });
});

describe('the records that need the held lock', () => {
  const writes: Readonly<Record<string, (held: NoDaemon) => void>> = {
    'the custody mode': recordEncryptedFileCustody,
    'the release that set the installation up': (held) => {
      writeSetupReleaseRecord(held, '0.1.0-beta.3');
    },
    'a stop': (held) => {
      recordStoppedDaemon(held, recordedRun.pid);
    },
    'a failed start': (held) => {
      recordFailedDaemonStart(held, { host, reason: 'migration_blocked' });
    },
  };

  const filesOf = (installation: UserInstallation): Readonly<Record<string, string>> =>
    Object.fromEntries(
      [installation.configDirectory, installation.stateDirectory]
        .filter((directory) => existsSync(directory))
        .flatMap((directory) =>
          readdirSync(directory)
            .filter((name) => name !== 'occupancy.sqlite')
            .map((name) => [name, readFileSync(path.join(directory, name), 'utf8')]),
        ),
    );

  it.each(Object.entries(writes))(
    'writes %s only into the installation whose lock is held, and nothing once that lock is lost',
    async (_label, write) => {
      const parent = temporaryDirectory();
      const [held, other] = [installationIn(parent, 'held'), installationIn(parent, 'other')];
      writeRecord(held, recordedRun);
      writeRecord(other, recordedRun);
      const before = filesOf(held);

      expect(
        await whileHeld(held, (proof) => {
          replaceLock(held);
          write(proof);
        }),
      ).toMatchObject({ kind: 'occupied', occupied: lostAt(held), made: { entries: [] } });
      expect(filesOf(held)).toEqual(before);

      await whileHeld(held, write);
      expect(filesOf(held)).not.toEqual(before);
      expect(filesOf(other)).toEqual(before);
    },
  );

  it('are owner-only files with exactly what each one states', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    writeRecord(installation, recordedRun);
    const custody = path.join(installation.configDirectory, 'custody.json');
    mkdirSync(installation.configDirectory, { recursive: true });
    writeFileSync(custody, JSON.stringify({ version: 'custody.v1', mode: 'keychain' }));

    await whileHeld(installation, (held) => {
      recordEncryptedFileCustody(held);
      recordStoppedDaemon(held, recordedRun.pid);
    });

    expect(JSON.parse(readFileSync(custody, 'utf8'))).toEqual({
      version: 'custody.v1',
      mode: 'encrypted-file',
    });
    expect(statSync(custody).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(runRecord(installation), 'utf8'))).toEqual({
      ...recordedRun,
      end: { kind: 'stopped' },
    });
    expect(statSync(runRecord(installation)).mode & 0o777).toBe(0o600);
  });

  it('keep the run of another process, and cannot follow a record that is unreadable', async () => {
    const installation = installationIn(temporaryDirectory(), 'one');
    writeRecord(installation, recordedRun);
    const stopOf = (pid: number) =>
      whileHeld(installation, (held) => {
        recordStoppedDaemon(held, pid);
      });

    await stopOf(recordedRun.pid + 1);
    expect(JSON.parse(readFileSync(runRecord(installation), 'utf8'))).toEqual(recordedRun);

    writeFileSync(runRecord(installation), 'not a record');
    await expect(stopOf(recordedRun.pid)).rejects.toThrow('cannot be read');
  });

  it('refuse a release record that a later read would reject for its size', async () => {
    const parent = temporaryDirectory();
    const installation = UserInstallation.of({
      profile: 'same-user',
      configDirectory: path.join(parent, 'config'),
      stateDirectory: `${parent}/${'s'.repeat(200)}`,
      socketPath: path.join(parent, 'runtime.sock'),
    });
    if (installation === undefined) throw new Error('the test installation belongs to this user');

    await expect(
      whileHeld(installation, (held) => {
        writeSetupReleaseRecord(held, 'b'.repeat(4_100));
      }),
    ).rejects.toThrow('would exceed 4096 bytes');
    expect(existsSync(path.join(parent, 'config'))).toBe(false);
  });
});

describe('the daemon that an installation names', () => {
  it('is the process whose own record it is, only while the lock is held', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the start time of a process comes from /proc',
    });
    const parent = temporaryDirectory();
    const installation = installationIn(parent, 'one');
    const other = installationIn(parent, 'other');
    writeFileSync(lockFile(installation), '', { mode: 0o600 });
    const bystander = await otherProcess('undefined', '');
    writeRecord(installation, recordOf(bystander, installation));
    const signal = vi.fn();
    const question = { signal };

    expect(await whileHeld(installation, () => 'nothing runs', question)).toEqual({
      kind: 'done',
      value: 'nothing runs',
    });

    const daemon = await otherProcess(locking, lockFile(installation));
    const otherDaemon = await otherProcess(locking, lockFile(other));
    const named = recordOf(daemon, installation);
    for (const record of [
      { ...named, version: 'daemon-process.v1', place: undefined },
      { ...named, startTimeTicks: '1' },
      { ...named, boot: { kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' } },
      recordOf(otherDaemon, other),
      { ...named, place: { ...named.place, directory: identityOf(other.stateDirectory) } },
    ]) {
      writeRecord(installation, record);
      expect(await whileHeld(installation, () => undefined, question)).toMatchObject({
        kind: 'occupied',
        occupied: { kind: 'lock-held', path: lockFile(installation) },
      });
    }

    writeRecord(installation, named);
    const found = await whileHeld(installation, () => undefined, question);
    if (found.kind !== 'occupied' || found.occupied.kind !== 'runs') throw new Error('not named');
    expect(signal).not.toHaveBeenCalled();
    found.occupied.stop();
    expect(signal).toHaveBeenCalledExactlyOnceWith(
      { pid: daemon.pid, startTime: named.startTimeTicks },
      'SIGTERM',
    );
  });
});
