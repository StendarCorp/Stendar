import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  daemonLockHolders,
  daemonLockPath,
  HeldDaemonLock,
  listedDaemonLock,
  observeDaemonLock,
  possibleDaemonLockHolders,
} from '../src/installation.js';
import { interruptedBefore, type StepSource } from '../../../tests/between-steps.js';
import { matching } from '../../../tests/matchers.js';
import { requireLane } from '../../../tests/applicability.js';

const directories: string[] = [];
const children: ChildProcess[] = [];

const stateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-daemon-lock-'));
  directories.push(directory);
  return directory;
};

const inAnotherProcess = async (state: string, program: string): Promise<ChildProcess> => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
const database = new DatabaseSync(process.argv[1]);
${program}
process.stdout.write('ready');
setInterval(() => undefined, 1000);`,
      daemonLockPath(state),
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  children.push(child);
  if (child.stdout === null) throw new Error('the other process has no output');
  await once(child.stdout, 'data');
  return child;
};

const observeInAnotherProcess = (state: string): string =>
  execFileSync(
    process.execPath,
    [
      '-e',
      `const { DatabaseSync } = require('node:sqlite');
const database = new DatabaseSync(process.argv[1]);
try { database.exec('BEGIN EXCLUSIVE'); process.stdout.write('free'); } catch { process.stdout.write('held'); }`,
      daemonLockPath(state),
    ],
    { encoding: 'utf8' },
  );

const kill = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
};

const taken = (state: string): HeldDaemonLock => {
  const attempt = HeldDaemonLock.take(state);
  if (attempt.kind !== 'taken') throw new Error(`the lock is ${attempt.kind}`);
  return attempt.lock;
};

afterEach(async () => {
  await Promise.all(children.splice(0).map(kill));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

describe('the daemon lock', () => {
  it('is free without a file or a state directory, and looking creates nothing', () => {
    const state = stateDirectory();

    expect(observeDaemonLock(state)).toEqual({ kind: 'free' });
    expect(observeDaemonLock(path.join(state, 'absent'))).toEqual({ kind: 'free' });
    expect(readdirSync(state)).toEqual([]);
  });

  it('goes to one process at a time, names the process that has it, and is free once that process is killed', async () => {
    const state = stateDirectory();
    const holder = await inAnotherProcess(state, "database.exec('BEGIN EXCLUSIVE');");
    const held = { kind: 'held', path: daemonLockPath(state) };

    expect(observeDaemonLock(state)).toEqual(held);
    expect(HeldDaemonLock.take(state)).toEqual(held);
    if (process.platform === 'linux') {
      expect(daemonLockHolders(daemonLockPath(state))).toEqual({
        kind: 'listed',
        processes: [holder.pid],
      });
    }

    await kill(holder);

    expect(observeDaemonLock(state)).toEqual({ kind: 'free' });
    taken(state).release();
    expect(daemonLockHolders(daemonLockPath(state))).toEqual({ kind: 'unlisted' });
  });

  it.each([
    ['emptied', (file: string) => truncateSync(file, 0)],
    ['overwritten', (file: string) => writeFileSync(file, 'not a database '.repeat(900))],
  ])('reads as held while its file is %s under the process that has it', async (_label, damage) => {
    const state = stateDirectory();
    await inAnotherProcess(
      state,
      "database.exec('CREATE TABLE holder (id INTEGER)'); database.exec('BEGIN EXCLUSIVE');",
    );
    damage(daemonLockPath(state));

    expect(observeDaemonLock(state).kind).toBe('held');
    expect(HeldDaemonLock.take(state).kind).toBe('held');
  });

  it('is never called free when its file cannot be used', () => {
    for (const place of [
      (file: string) => writeFileSync(file, 'not a database '.repeat(900)),
      (file: string) => mkdirSync(file),
    ]) {
      const state = stateDirectory();
      place(daemonLockPath(state));
      const unreadable = {
        kind: 'unreadable',
        path: daemonLockPath(state),
        detail: matching.any(String),
      };

      expect(observeDaemonLock(state)).toEqual(unreadable);
      expect(HeldDaemonLock.take(state)).toEqual(unreadable);
    }
  });

  it('is free after a process died in the middle of a write to its file', async () => {
    const state = stateDirectory();
    const writer = await inAnotherProcess(
      state,
      `database.exec('PRAGMA cache_size = 1; CREATE TABLE filler (text TEXT)');
database.exec('BEGIN EXCLUSIVE');
const insert = database.prepare('INSERT INTO filler VALUES (?)');
for (let row = 0; row < 200; row += 1) insert.run('x'.repeat(4000));`,
    );
    await kill(writer);
    expect(existsSync(`${daemonLockPath(state)}-journal`)).toBe(true);

    expect(observeDaemonLock(state)).toEqual({ kind: 'free' });
    taken(state).release();
  });

  it('leaves behind only what was there before', () => {
    const empty = stateDirectory();
    const used = stateDirectory();
    writeFileSync(daemonLockPath(used), '');

    for (const state of [empty, used]) {
      const lock = taken(state);
      expect(statSync(daemonLockPath(state)).mode & 0o077).toBe(state === empty ? 0 : 0o044);
      lock.release();
      expect(() => {
        lock.requireHeld();
      }).toThrow('was released');
    }

    expect(readdirSync(empty)).toEqual([]);
    expect(readdirSync(used)).toEqual(['occupancy.sqlite']);
  });

  it('removes no file that took the place of the one it made', () => {
    const state = stateDirectory();
    const lock = taken(state);
    rmSync(daemonLockPath(state));
    new DatabaseSync(daemonLockPath(state)).close();
    linkSync(daemonLockPath(state), path.join(state, 'kept'));

    lock.release();

    expect(readdirSync(state).toSorted()).toEqual(['kept', 'occupancy.sqlite']);
  });

  it('goes with a directory that it moves, and covers nothing at the old path', () => {
    const parent = stateDirectory();
    const from = path.join(parent, 'state');
    const to = path.join(parent, 'state-old');
    mkdirSync(from);
    const lock = taken(from);

    expect(() => {
      lock.moveDirectory({ from: parent, to });
    }).toThrow('does not cover');
    lock.moveDirectory({ from, to });
    mkdirSync(from);

    expect(observeDaemonLock(to).kind).toBe('held');
    expect(observeDaemonLock(from)).toEqual({ kind: 'free' });
    const second = taken(from);
    lock.release();
    expect(observeDaemonLock(from).kind).toBe('held');
    second.release();
    expect([readdirSync(from), readdirSync(to)]).toEqual([[], []]);
  });
});

describe('the daemon lock while another process acts between two steps', () => {
  const steps: readonly StepSource[] = [
    { owner: fs, methods: ['statSync', 'rmSync'] },
    { owner: DatabaseSync.prototype, methods: ['exec', 'close'] },
  ];

  const lockedElsewhere = (file: string): DatabaseSync | undefined => {
    const database = new DatabaseSync(file, { timeout: 0 });
    try {
      database.exec('BEGIN EXCLUSIVE');
      return database;
    } catch {
      database.close();
      return undefined;
    }
  };

  const replace = (file: string): void => {
    writeFileSync(`${file}.new`, '');
    renameSync(`${file}.new`, file);
  };

  const atEveryStep = async <T>(
    act: (state: string, step: number) => Promise<{ step: string | undefined; found: T }>,
  ): Promise<readonly (readonly [step: string, found: T])[]> => {
    const all: [string, T][] = [];
    for (let step = 1; ; step += 1) {
      const { step: reached, found } = await act(stateDirectory(), step);
      if (reached === undefined) return all;
      all.push([reached, found]);
    }
  };

  it.each([
    ['removes the file', (file: string) => rmSync(file, { force: true })],
    ['replaces the file', replace],
  ])('is held at the path when a user %s while a command takes it', async (_label, change) => {
    const taken = await atEveryStep(async (state, step) => {
      const file = daemonLockPath(state);
      writeFileSync(file, '');
      const { step: reached, outcome } = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          change(file);
        },
        work: () => HeldDaemonLock.take(state),
      });
      const contender = lockedElsewhere(file);
      contender?.close();
      if (outcome.kind === 'taken') outcome.lock.release();
      return { step: reached, found: [outcome.kind, contender === undefined] };
    });

    expect(taken.length).toBeGreaterThan(3);
    expect(taken.filter(([, [kind, held]]) => kind !== 'taken' || held !== true)).toEqual([]);
  });

  it.each([
    ['the file that is there', () => undefined],
    ['a file that it puts in its place', replace],
  ])('goes to one side when a daemon locks %s while a command takes it', async (_label, change) => {
    const taken = await atEveryStep(async (state, step) => {
      const file = daemonLockPath(state);
      writeFileSync(file, '');
      let daemon: DatabaseSync | undefined;
      const { step: reached, outcome } = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          change(file);
          daemon = lockedElsewhere(file);
        },
        work: () => HeldDaemonLock.take(state),
      });
      const both = daemon !== undefined && outcome.kind === 'taken';
      daemon?.close();
      if (outcome.kind === 'taken') outcome.lock.release();
      return { step: reached, found: both };
    });

    expect(taken.length).toBeGreaterThan(3);
    expect(taken.filter(([, both]) => both)).toEqual([]);
  });

  it('never reads as free while a running daemon moves its lock to a file that took the place of the old one', async () => {
    const seen = await atEveryStep(async (state, step) => {
      const file = daemonLockPath(state);
      let daemon = lockedElsewhere(file);
      const { step: reached, outcome } = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          const abandoned = daemon;
          replace(file);
          daemon = lockedElsewhere(file);
          abandoned?.close();
        },
        work: () => observeDaemonLock(state),
      });
      daemon?.close();
      return { step: reached, found: outcome.kind };
    });

    expect(seen.length).toBeGreaterThan(3);
    expect(seen.filter(([, kind]) => kind !== 'held')).toEqual([]);
  });

  it('is looked at again when the first look at its file fails, and cannot be told when the last one does', async () => {
    const failing = {
      sources: [{ owner: fs, methods: ['statSync'] }],
      interrupt: () => {
        throw Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' });
      },
    };
    const looks = await atEveryStep(async (state, step) => {
      writeFileSync(daemonLockPath(state), '');
      const { step: reached, outcome } = await interruptedBefore({
        ...failing,
        step,
        work: () => observeDaemonLock(state),
      });
      return { step: reached, found: outcome.kind };
    });
    const attempts = await atEveryStep(async (state, step) => {
      const file = daemonLockPath(state);
      writeFileSync(file, '');
      const { step: reached, outcome } = await interruptedBefore({
        ...failing,
        step,
        work: () => HeldDaemonLock.take(state),
      });
      const contender = lockedElsewhere(file);
      contender?.close();
      if (outcome.kind === 'taken') outcome.lock.release();
      return { step: reached, found: [outcome.kind, contender === undefined] };
    });

    expect(looks.map(([, kind]) => kind)).toEqual(['free', 'unreadable']);
    expect(attempts.map(([, found]) => found)).toEqual([
      ['taken', true],
      ['unreadable', false],
      ['unreadable', false],
    ]);
  });

  it('is let go without losing the file of a daemon that starts meanwhile, also when the command made the file', async () => {
    const released = await atEveryStep(async (state, step) => {
      const lock = taken(state);
      const file = daemonLockPath(state);
      let daemon: DatabaseSync | undefined;
      const { step: reached } = await interruptedBefore({
        step,
        sources: steps,
        interrupt: () => {
          daemon = lockedElsewhere(file);
        },
        work: () => {
          lock.release();
        },
      });
      const found = observeDaemonLock(state).kind;
      daemon?.close();
      return { step: reached, found: [daemon === undefined ? 'free' : 'held', found] };
    });

    expect(released.map(([step]) => step?.split(' ')[1])).toEqual(['statSync', 'rmSync', 'close']);
    expect(released.filter(([, [expected, found]]) => expected !== found)).toEqual([]);
  });

  it('is not taken while its file is replaced each time, and says so', async () => {
    const state = stateDirectory();
    const file = daemonLockPath(state);
    writeFileSync(file, '');
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(() => {
      replace(file);
    });
    try {
      expect(HeldDaemonLock.take(state)).toMatchObject({
        kind: 'unreadable',
        detail: matching.stringContaining('replaced each time'),
      });
    } finally {
      exec.mockRestore();
    }
  });
});

describe('a daemon lock file that this account may only read', () => {
  const asOrdinaryUser = <T>(state: string, work: () => T): T => {
    if (process.getuid?.() !== 0 || process.seteuid === undefined) return work();
    const user = 65_534;
    chownSync(state, user, user);
    process.seteuid(user);
    try {
      return work();
    } finally {
      process.seteuid(0);
    }
  };

  it('is not taken, because the account cannot lock it, and still reads as free or held', async () => {
    const state = stateDirectory();
    const file = daemonLockPath(state);
    writeFileSync(file, '');
    chmodSync(file, 0o444);

    expect(asOrdinaryUser(state, () => HeldDaemonLock.take(state))).toEqual({
      kind: 'unreadable',
      path: file,
      detail: matching.any(String),
    });
    expect(asOrdinaryUser(state, () => observeDaemonLock(state))).toEqual({ kind: 'free' });
  });
});

describe('the daemon lock as the kernel lists it', () => {
  const kernelListing = (state: string, files: { locks?: string; mounts?: string }): string => {
    const kernel = path.join(state, 'kernel');
    mkdirSync(path.join(kernel, 'self'), { recursive: true });
    if (files.locks !== undefined) writeFileSync(path.join(kernel, 'locks'), files.locks);
    if (files.mounts !== undefined) {
      writeFileSync(path.join(kernel, 'self', 'mountinfo'), files.mounts);
    }
    return kernel;
  };

  const lockOn = (device: string, inode: number, pid = 4321): string =>
    `7: POSIX  ADVISORY  WRITE ${String(pid)} ${device}:${String(inode)} 1073741826 1073742335\n`;

  const mountAt = (device: string, at: string): string =>
    `31 23 ${device} / ${at} rw,relatime shared:1 - btrfs /dev/sdb rw\n`;

  it('is free without a file or a state directory', () => {
    const state = stateDirectory();

    expect(listedDaemonLock(state)).toEqual({ kind: 'free' });
    expect(listedDaemonLock(path.join(state, 'absent'))).toEqual({ kind: 'free' });
    expect(readdirSync(state)).toEqual([]);
  });

  it('names the process that has it, also when its file is empty or damaged, and is free once that process ends', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    for (const damage of [
      () => undefined,
      (file: string) => truncateSync(file, 0),
      (file: string) => writeFileSync(file, 'not a database '.repeat(900)),
    ]) {
      const state = stateDirectory();
      const file = daemonLockPath(state);
      const holder = await inAnotherProcess(state, "database.exec('BEGIN EXCLUSIVE');");
      damage(file);

      expect(listedDaemonLock(state)).toEqual({
        kind: 'held',
        path: file,
        processes: [holder.pid],
      });
      await kill(holder);
      expect(listedDaemonLock(state)).toEqual({ kind: 'free' });
    }
  });

  it('is seen without opening the file, so a lock of this process survives the look', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const state = stateDirectory();
    const lock = taken(state);

    expect(listedDaemonLock(state)).toMatchObject({ kind: 'held', processes: [process.pid] });
    expect(observeInAnotherProcess(state)).toBe('held');
    lock.release();
    expect(observeInAnotherProcess(state)).toBe('free');
  });

  it('is never read through a link, or from a path that is not a file', async () => {
    const elsewhere = stateDirectory();
    await inAnotherProcess(elsewhere, "database.exec('BEGIN EXCLUSIVE');");
    for (const place of [
      (file: string) => symlinkSync(daemonLockPath(elsewhere), file),
      (file: string) => symlinkSync('missing', file),
      (file: string) => symlinkSync(file, file),
      (file: string) => mkdirSync(file),
    ]) {
      const state = stateDirectory();
      place(daemonLockPath(state));

      expect(listedDaemonLock(state)).toEqual({
        kind: 'unreadable',
        path: daemonLockPath(state),
        detail: 'it is not a regular file',
      });
    }
  });

  it('is held, without a name, when the kernel lists a holder that this process cannot see', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const state = stateDirectory();
    writeFileSync(daemonLockPath(state), '');
    const { dev, ino } = lstatSync(daemonLockPath(state));
    const device = [Math.trunc(dev / 256), dev % 256]
      .map((part) => part.toString(16).padStart(2, '0'))
      .join(':');

    for (const pid of [0, -1]) {
      const kernel = kernelListing(state, { locks: lockOn(device, ino, pid) });
      expect(listedDaemonLock(state, kernel)).toMatchObject({ kind: 'held', processes: [] });
    }
  });

  it('is never called free when the kernel files cannot be read or do not cover its disk', () => {
    const state = stateDirectory();
    writeFileSync(daemonLockPath(state), '');

    for (const files of [{}, { locks: '' }, { locks: '', mounts: '' }]) {
      const kernel = kernelListing(stateDirectory(), files);
      expect(listedDaemonLock(state, kernel)).toMatchObject({ kind: 'unreadable' });
    }
  });

  it('cannot be told when a lock is listed under the number of the mount and not of the file', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const parent = stateDirectory();
    const state = path.join(parent, 'state of\ta user');
    mkdirSync(state);
    writeFileSync(daemonLockPath(state), '');
    const { ino } = lstatSync(daemonLockPath(state));
    const at = state.replaceAll(' ', '\\040').replaceAll('\t', '\\011');
    const mounts = `${mountAt('0:1', '/')}${mountAt('0:171', at)}${mountAt('0:2', `${at}-other`)}`;

    const listing = (locks: string) =>
      listedDaemonLock(state, kernelListing(parent, { locks, mounts }));

    expect(listing(lockOn('00:ab', ino))).toEqual({
      kind: 'unreadable',
      path: daemonLockPath(state),
      detail: matching.stringContaining('lists a lock that may be on it'),
    });
    expect(listing(lockOn('00:ab', ino + 1))).toEqual({ kind: 'free' });
    expect(listing(`${lockOn('00:01', ino)}${lockOn('00:02', ino)}`)).toEqual({ kind: 'free' });
  });

  it('is never missed when other locks go away while the kernel hands out a long list in pieces', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const state = stateDirectory();
    writeFileSync(daemonLockPath(state), '');
    const { dev, ino } = lstatSync(daemonLockPath(state));
    const device = [Math.trunc(dev / 256), dev % 256]
      .map((part) => part.toString(16).padStart(2, '0'))
      .join(':');
    const others = (count: number): string =>
      Array.from({ length: count }, () => lockOn('00:01', 1)).join('');
    const listing = (before: number): string =>
      `${others(before)}${lockOn(device, ino)}${others(20)}`;
    const kernel = kernelListing(state, { mounts: mountAt('0:1', '/') });
    const kinds: string[] = [];
    for (let before = 50; before < 75; before += 1) {
      for (let step = 1; step <= 4; step += 1) {
        kernelListing(state, { locks: listing(before) });
        const { outcome } = await interruptedBefore({
          step,
          sources: [{ owner: fs, methods: ['readSync'] }],
          interrupt: () => {
            kernelListing(state, { locks: listing(before - 1) });
          },
          work: () => listedDaemonLock(state, kernel),
        });
        kinds.push(outcome.kind);
      }
    }

    expect(new Set(kinds)).toEqual(new Set(['held']));
  });

  it('names the processes that may hold it, also when the kernel lists them under the number of the mount', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const state = stateDirectory();
    writeFileSync(daemonLockPath(state), '');
    const { dev, ino } = lstatSync(daemonLockPath(state));
    const own = [Math.trunc(dev / 256), dev % 256]
      .map((part) => part.toString(16).padStart(2, '0'))
      .join(':');
    const mounts = mountAt('0:171', '/');
    const found = (locks: string) =>
      possibleDaemonLockHolders(state, kernelListing(state, { locks, mounts }));

    for (const device of [own, '00:ab']) {
      expect(found(lockOn(device, ino))).toEqual({ kind: 'listed', processes: [4321] });
      expect(found(lockOn(device, ino + 1))).toEqual({ kind: 'unlisted' });
    }
  });

  it('is not read from a file that a daemon has left for a new one at the same path', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: 'the kernel lists its file locks in /proc only on Linux',
    });
    const state = stateDirectory();
    const file = daemonLockPath(state);
    writeFileSync(file, '');
    const sources = [{ owner: fs, methods: ['lstatSync', 'openSync', 'readSync', 'readFileSync'] }];
    const kinds: string[] = [];
    for (let step = 1; ; step += 1) {
      let daemon: DatabaseSync | undefined;
      const { step: reached, outcome } = await interruptedBefore({
        step,
        sources,
        interrupt: () => {
          writeFileSync(`${file}.new`, '');
          daemon = new DatabaseSync(`${file}.new`);
          daemon.exec('BEGIN EXCLUSIVE');
          renameSync(`${file}.new`, file);
        },
        work: () => listedDaemonLock(state),
      });
      daemon?.close();
      if (reached === undefined) break;
      kinds.push(outcome.kind);
    }

    expect(kinds.length).toBeGreaterThan(2);
    expect(new Set(kinds)).toEqual(new Set(['held']));
  });
});
