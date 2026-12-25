import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmodSync,
  chownSync,
  existsSync,
  linkSync,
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
  AbsentStateDirectory,
  daemonLockPath,
  HeldDaemonLock,
  lookAtDaemonLock,
  takeDaemonLock,
} from '../src/daemon-lock.js';
import { interruptedBefore, type StepSource } from '../../../tests/between-steps.js';
import { matching } from '../../../tests/matchers.js';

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

    expect(lookAtDaemonLock(state)).toEqual({ kind: 'free' });
    expect(lookAtDaemonLock(path.join(state, 'absent'))).toEqual({ kind: 'free' });
    expect(readdirSync(state)).toEqual([]);
  });

  it('goes to one process at a time and is free once that process is killed', async () => {
    const state = stateDirectory();
    const holder = await inAnotherProcess(state, "database.exec('BEGIN EXCLUSIVE');");
    const held = { kind: 'lock-held', path: daemonLockPath(state) };

    expect(lookAtDaemonLock(state)).toEqual(held);
    expect(HeldDaemonLock.take(state)).toEqual(held);

    await kill(holder);

    expect(lookAtDaemonLock(state)).toEqual({ kind: 'free' });
    taken(state).letGo();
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

    expect(lookAtDaemonLock(state).kind).toBe('lock-held');
    expect(HeldDaemonLock.take(state).kind).toBe('lock-held');
  });

  it('is never called free when its file cannot be used', () => {
    for (const { place, fault } of [
      {
        fault: 'unusable',
        place: (file: string) => writeFileSync(file, 'not a database '.repeat(900)),
      },
      { fault: 'not-a-file', place: (file: string) => mkdirSync(file) },
      { fault: 'not-a-file', place: (file: string) => symlinkSync(`${file}-elsewhere`, file) },
    ]) {
      const state = stateDirectory();
      place(daemonLockPath(state));
      const unreadable = {
        kind: 'lock-unreadable',
        path: daemonLockPath(state),
        detail: matching.any(String),
        fault,
      };

      expect(lookAtDaemonLock(state)).toEqual(unreadable);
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

    expect(lookAtDaemonLock(state)).toEqual({ kind: 'free' });
    taken(state).letGo();
  });

  it('leaves behind only what was there before', () => {
    const empty = stateDirectory();
    const used = stateDirectory();
    writeFileSync(daemonLockPath(used), '');

    for (const state of [empty, used]) {
      const lock = taken(state);
      expect(statSync(daemonLockPath(state)).mode & 0o077).toBe(state === empty ? 0 : 0o044);
      lock.letGo();
      expect(() => lock.lost()).toThrow('was released');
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

    lock.letGo();

    expect(readdirSync(state).toSorted()).toEqual(['kept', 'occupancy.sqlite']);
  });

  it('is let go when a directory takes the place of its file just before the removal', async () => {
    const state = stateDirectory();
    const lock = taken(state);

    const { outcome } = await interruptedBefore({
      step: 1,
      sources: [{ owner: fs, methods: ['rmSync'] }],
      interrupt: () => {
        renameSync(daemonLockPath(state), path.join(state, 'kept'));
        mkdirSync(daemonLockPath(state));
      },
      work: () => {
        lock.letGo();
        return 'let go';
      },
    });

    expect(outcome).toBe('let go');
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

    expect(lookAtDaemonLock(to).kind).toBe('lock-held');
    expect(lookAtDaemonLock(from)).toEqual({ kind: 'free' });
    const second = taken(from);
    lock.letGo();
    expect(lookAtDaemonLock(from).kind).toBe('lock-held');
    second.letGo();
    expect([readdirSync(from), readdirSync(to)]).toEqual([[], []]);
  });
});

describe('the daemon lock at the path of the file that was locked', () => {
  const changes: readonly (readonly [string, (file: string) => void])[] = [
    ['is removed', (file) => rmSync(file)],
    [
      'is replaced',
      (file) => {
        writeFileSync(`${file}.new`, '');
        renameSync(`${file}.new`, file);
      },
    ],
    [
      'becomes a link to the locked file',
      (file) => {
        renameSync(file, `${file}.moved`);
        symlinkSync(`${file}.moved`, file);
      },
    ],
    [
      'goes with its directory',
      (file) => renameSync(path.dirname(file), `${path.dirname(file)}-gone`),
    ],
  ];

  it.each(changes)('is no longer held once the file %s', (_label, change) => {
    const parent = stateDirectory();
    const state = path.join(parent, 'state');
    mkdirSync(state);
    const lock = taken(state);
    expect(lock.lost()).toBeUndefined();

    change(daemonLockPath(state));

    expect(lock.lost()).toEqual({
      kind: 'lock-lost',
      path: daemonLockPath(state),
      detail: 'its file was removed or replaced',
    });
    lock.letGo();
  });

  it.each(changes.slice(0, 2))(
    'reads as free once a look finds that the file %s, although the old one stays locked',
    (_label, change) => {
      const state = stateDirectory();
      const lock = taken(state);

      change(daemonLockPath(state));

      expect(lookAtDaemonLock(state)).toEqual({ kind: 'free' });
      lock.letGo();
    },
  );
});

describe('a state directory that is not there', () => {
  it('counts as held until it appears, can be moved as a link without a target, and gets no lock file', () => {
    const parent = stateDirectory();
    const state = path.join(parent, 'state');
    symlinkSync(path.join(parent, 'gone'), state);
    const attempt = takeDaemonLock(state);
    if (attempt.kind !== 'taken') throw new Error(`the lock is ${attempt.kind}`);
    const { lock } = attempt;
    expect(lock).toBeInstanceOf(AbsentStateDirectory);

    expect(lock.lost()).toBeUndefined();
    lock.moveDirectory({ from: state, to: `${state}-old` });
    expect(readdirSync(parent)).toEqual(['state-old']);
    mkdirSync(state);
    expect(lock.lost()).toBeUndefined();
    mkdirSync(path.join(parent, 'gone'));

    expect(lock.lost()).toMatchObject({
      kind: 'lock-lost',
      detail: matching.stringContaining('appeared meanwhile'),
    });
  });
});

describe('a state directory that cannot be read', () => {
  const unreadableState = () => {
    const parent = path.join(stateDirectory(), 'parent');
    return {
      state: path.join(parent, 'state'),
      breakPath: () => {
        rmSync(parent, { recursive: true, force: true });
        symlinkSync('parent', parent);
      },
    };
  };

  it('is never called absent or free, and gives no lock', () => {
    const { state, breakPath } = unreadableState();
    breakPath();
    const unreadable = {
      kind: 'lock-unreadable',
      path: daemonLockPath(state),
      detail: matching.stringContaining('ELOOP'),
      fault: 'unreachable',
    };

    expect(takeDaemonLock(state)).toEqual(unreadable);
    expect(HeldDaemonLock.take(state)).toEqual(unreadable);
    expect(lookAtDaemonLock(state)).toEqual(unreadable);
  });

  it.each([
    ['its lock file', (state: string) => mkdirSync(state, { recursive: true }), 'its file'],
    ['its absence', () => undefined, 'state'],
  ] as const)('ends the hold on %s and says that it could not be read', (_label, make, what) => {
    const { state, breakPath } = unreadableState();
    make(state);
    const attempt = takeDaemonLock(state);
    if (attempt.kind !== 'taken') throw new Error(`the lock is ${attempt.kind}`);

    expect(attempt.lock.lost()).toBeUndefined();
    breakPath();

    expect(attempt.lock.lost()).toEqual({
      kind: 'lock-lost',
      path: daemonLockPath(state),
      detail: matching.stringMatching(
        new RegExp(`^Stendar could not read .*${what} any more$`, 'u'),
      ),
    });
  });
});

describe('the daemon lock while another process acts between two steps', () => {
  const steps: readonly StepSource[] = [
    { owner: fs, methods: ['lstatSync', 'rmSync'] },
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
      if (outcome.kind === 'taken') outcome.lock.letGo();
      return { step: reached, found: [outcome.kind, contender === undefined] };
    });

    expect(taken.length).toBeGreaterThanOrEqual(3);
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
      if (outcome.kind === 'taken') outcome.lock.letGo();
      return { step: reached, found: both };
    });

    expect(taken.length).toBeGreaterThanOrEqual(3);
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
        work: () => lookAtDaemonLock(state),
      });
      daemon?.close();
      return { step: reached, found: outcome.kind };
    });

    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.filter(([, kind]) => kind !== 'lock-held')).toEqual([]);
  });

  it('is looked at again when the first look at its file fails, and cannot be told when the last one does', async () => {
    const failing = {
      sources: [{ owner: fs, methods: ['lstatSync'] }],
      interrupt: () => {
        throw Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' });
      },
    };
    const looks = await atEveryStep(async (state, step) => {
      writeFileSync(daemonLockPath(state), '');
      const { step: reached, outcome } = await interruptedBefore({
        ...failing,
        step,
        work: () => lookAtDaemonLock(state),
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
      if (outcome.kind === 'taken') outcome.lock.letGo();
      return { step: reached, found: [outcome.kind, contender === undefined] };
    });

    expect(looks.map(([, kind]) => kind)).toEqual(['free', 'lock-unreadable']);
    expect(attempts.map(([, found]) => found)).toEqual([
      ['taken', true],
      ['lock-unreadable', false],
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
          lock.letGo();
        },
      });
      const found = lookAtDaemonLock(state).kind;
      daemon?.close();
      return { step: reached, found: [daemon === undefined ? 'free' : 'lock-held', found] };
    });

    expect(released.map(([step]) => step?.split(' ')[1])).toEqual([
      'lstatSync',
      'rmSync',
      'lstatSync',
      'close',
    ]);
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
        kind: 'lock-lost',
        detail: matching.stringContaining('replaced each time'),
      });
    } finally {
      exec.mockRestore();
    }
  });
});

describe('a daemon lock file that goes away while it is opened', () => {
  it('counts as lost, also when its directory goes with it', async () => {
    for (const gone of [daemonLockPath, (state: string) => state]) {
      const state = stateDirectory();
      const { outcome } = await interruptedBefore({
        step: 'each',
        sources: [{ owner: fs, methods: ['lstatSync'] }],
        interrupt: () => rmSync(gone(state), { recursive: true, force: true }),
        work: () => HeldDaemonLock.take(state),
      });

      expect(outcome).toEqual({
        kind: 'lock-lost',
        path: daemonLockPath(state),
        detail: 'its file was removed while Stendar opened it',
      });
      directories.splice(directories.indexOf(state), 1);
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
      kind: 'lock-unreadable',
      path: file,
      detail: matching.any(String),
      fault: 'unusable',
    });
    expect(asOrdinaryUser(state, () => lookAtDaemonLock(state))).toEqual({ kind: 'free' });
  });
});
