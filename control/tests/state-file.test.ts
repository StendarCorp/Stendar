import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { requireLane } from '../../tests/applicability.js';
import {
  createStateFile,
  createStateFileSync,
  nodeAsyncStateFileSystem,
  nodeStateFileSystem,
  replaceStateFile,
  replaceStateFileSync,
  requireCreated,
  requireReplaced,
  StateFileShortWrite,
  type AsyncStateFileSystem,
  type StateFileCreation,
  type StateFileReplacement,
  type StateFileSystem,
  type StateFileWrite,
} from '../src/resources/state-file.js';
import { matching } from '../../tests/matchers.js';

interface Faults {
  readonly writeLimit?: number;
  readonly stallAfterFirstWrite?: boolean;
  readonly failFileSync?: boolean;
  readonly failDirectorySync?: boolean;
  readonly duringWrite?: () => void;
}

const inputOutputError = (): Error => Object.assign(new Error('i/o error'), { code: 'EIO' });

const faultySyncSystem = (faults: Faults): StateFileSystem => {
  let placed = false;
  let writes = 0;
  return {
    writeSync: (fd, bytes, offset, length) => {
      writes += 1;
      faults.duringWrite?.();
      if (faults.stallAfterFirstWrite === true && writes > 1) return 0;
      return nodeStateFileSystem.writeSync(
        fd,
        bytes,
        offset,
        Math.min(length, faults.writeLimit ?? length),
      );
    },
    fsyncSync: (fd) => {
      if ((placed ? faults.failDirectorySync : faults.failFileSync) === true)
        throw inputOutputError();
      nodeStateFileSystem.fsyncSync(fd);
    },
    renameSync: (from, to) => {
      nodeStateFileSystem.renameSync(from, to);
      placed = true;
    },
    linkSync: (from, to) => {
      nodeStateFileSystem.linkSync(from, to);
      placed = true;
    },
  };
};

const faultyAsyncSystem = (faults: Faults): AsyncStateFileSystem => {
  let placed = false;
  let writes = 0;
  return {
    write: async (file, bytes, offset, length) => {
      writes += 1;
      faults.duringWrite?.();
      if (faults.stallAfterFirstWrite === true && writes > 1) return 0;
      return nodeAsyncStateFileSystem.write(
        file,
        bytes,
        offset,
        Math.min(length, faults.writeLimit ?? length),
      );
    },
    sync: async (file) => {
      if ((placed ? faults.failDirectorySync : faults.failFileSync) === true)
        throw inputOutputError();
      await nodeAsyncStateFileSystem.sync(file);
    },
    rename: async (from, to) => {
      await nodeAsyncStateFileSystem.rename(from, to);
      placed = true;
    },
    link: async (from, to) => {
      await nodeAsyncStateFileSystem.link(from, to);
      placed = true;
    },
  };
};

interface Implementation {
  readonly name: string;
  readonly replace: (write: StateFileWrite, faults?: Faults) => Promise<StateFileReplacement>;
  readonly create: (write: StateFileWrite, faults?: Faults) => Promise<StateFileCreation>;
}

const implementations: readonly Implementation[] = [
  {
    name: 'synchronous',
    replace: async (write, faults = {}) => replaceStateFileSync(write, faultySyncSystem(faults)),
    create: async (write, faults = {}) => createStateFileSync(write, faultySyncSystem(faults)),
  },
  {
    name: 'asynchronous',
    replace: (write, faults = {}) => replaceStateFile(write, faultyAsyncSystem(faults)),
    create: (write, faults = {}) => createStateFile(write, faultyAsyncSystem(faults)),
  },
];

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const stateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-state-file-'));
  directories.push(directory);
  return directory;
};

const oldContents = 'old record\n';
const newContents = `${'new record '.repeat(40)}\n`;

const withOldRecord = (): string => {
  const target = path.join(stateDirectory(), 'record.json');
  const created = createStateFileSync({ path: target, contents: oldContents, mode: 0o600 });
  expect(created).toEqual({ kind: 'created' });
  return target;
};

describe.each(implementations)('$name state file replace', ({ replace, create }) => {
  it('replaces the file with the whole contents in the requested mode and leaves no temporary file', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'POSIX modes do not apply on Windows',
    });
    const target = withOldRecord();
    const previousUmask = process.umask(0o077);
    let replaced: StateFileReplacement;
    try {
      replaced = await replace({ path: target, contents: newContents, mode: 0o644 });
    } finally {
      process.umask(previousUmask);
    }

    expect(replaced).toEqual({ kind: 'replaced' });
    expect(readFileSync(target, 'utf8')).toBe(newContents);
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(readdirSync(path.dirname(target))).toEqual(['record.json']);
  });

  it('keeps writing after a short write so the file holds the whole contents', async () => {
    const target = withOldRecord();

    const replaced = await replace(
      { path: target, contents: newContents, mode: 0o600 },
      { writeLimit: 7 },
    );

    expect(replaced).toEqual({ kind: 'replaced' });
    expect(readFileSync(target, 'utf8')).toBe(newContents);
  });

  it('reports a write that stops making progress as not replaced and keeps the old file', async () => {
    const target = withOldRecord();

    const replaced = await replace(
      { path: target, contents: newContents, mode: 0o600 },
      { writeLimit: 7, stallAfterFirstWrite: true },
    );

    expect(replaced).toEqual({
      kind: 'not-replaced',
      cause: matching.any(StateFileShortWrite),
    });
    expect(replaced.kind === 'not-replaced' ? replaced.cause : undefined).toMatchObject({
      written: 7,
      expected: Buffer.byteLength(newContents),
    });
    expect(readFileSync(target, 'utf8')).toBe(oldContents);
    expect(readdirSync(path.dirname(target))).toEqual(['record.json']);
  });

  it('reports a file sync failure before the rename as not replaced and keeps the old file', async () => {
    const target = withOldRecord();

    const replaced = await replace(
      { path: target, contents: newContents, mode: 0o600 },
      { failFileSync: true },
    );

    expect(replaced).toEqual({
      kind: 'not-replaced',
      cause: matching.objectContaining({ code: 'EIO' }),
    });
    expect(readFileSync(target, 'utf8')).toBe(oldContents);
    expect(readdirSync(path.dirname(target))).toEqual(['record.json']);
  });

  it('reports a directory sync failure after the rename as replaced but unsynced', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'Windows cannot sync a directory, so the helper skips that step there',
    });
    const target = withOldRecord();

    const replaced = await replace(
      { path: target, contents: newContents, mode: 0o600 },
      { failDirectorySync: true },
    );

    expect(replaced).toEqual({
      kind: 'replaced-unsynced',
      cause: matching.objectContaining({ code: 'EIO' }),
    });
    expect(readFileSync(target, 'utf8')).toBe(newContents);
  });

  it('shows a reader the whole old file while the new one is being written', async () => {
    const target = withOldRecord();
    const seen: string[] = [];

    const replaced = await replace(
      { path: target, contents: newContents, mode: 0o600 },
      {
        writeLimit: 7,
        duringWrite: () => {
          seen.push(readFileSync(target, 'utf8'));
        },
      },
    );

    expect(replaced).toEqual({ kind: 'replaced' });
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set([oldContents]));
  });

  it('reports a failed rename as not replaced and removes the temporary file', async () => {
    const directory = stateDirectory();
    const target = path.join(directory, 'record.json');
    mkdirSync(path.join(target, 'occupied'), { recursive: true });

    const replaced = await replace({ path: target, contents: newContents, mode: 0o600 });

    expect(replaced).toEqual({
      kind: 'not-replaced',
      cause: matching.objectContaining({ syscall: 'rename' }),
    });
    expect(readdirSync(directory)).toEqual(['record.json']);
  });

  it('keeps an existing temporary file it did not create', async () => {
    const target = withOldRecord();
    const temporaryPath = `${target}.partial`;
    expect(await create({ path: temporaryPath, contents: 'other writer', mode: 0o600 })).toEqual({
      kind: 'created',
    });

    const replaced = await replace({
      path: target,
      temporaryPath,
      contents: newContents,
      mode: 0o600,
    });

    expect(replaced).toEqual({
      kind: 'not-replaced',
      cause: matching.objectContaining({ code: 'EEXIST' }),
    });
    expect(readFileSync(temporaryPath, 'utf8')).toBe('other writer');
    expect(readFileSync(target, 'utf8')).toBe(oldContents);
  });
});

describe.each(implementations)('$name state file create', ({ create }) => {
  it('creates the file once and reports a second create as existing without changing it', async () => {
    const target = path.join(stateDirectory(), 'lock.json');

    const first = await create({ path: target, contents: oldContents, mode: 0o600 });
    const second = await create({ path: target, contents: newContents, mode: 0o600 });

    expect(first).toEqual({ kind: 'created' });
    expect(second).toEqual({ kind: 'exists' });
    expect(readFileSync(target, 'utf8')).toBe(oldContents);
    expect(readdirSync(path.dirname(target))).toEqual(['lock.json']);
  });

  it('never shows a reader an empty or partial file while it is created', async () => {
    const target = path.join(stateDirectory(), 'lock.json');
    const seen: string[] = [];

    const created = await create(
      { path: target, contents: newContents, mode: 0o600 },
      {
        writeLimit: 7,
        duringWrite: () => {
          seen.push(readdirSync(path.dirname(target)).includes('lock.json') ? 'present' : 'absent');
        },
      },
    );

    expect(created).toEqual({ kind: 'created' });
    expect(new Set(seen)).toEqual(new Set(['absent']));
    expect(readFileSync(target, 'utf8')).toBe(newContents);
  });

  it('reports a failed write as not created and leaves nothing behind', async () => {
    const target = path.join(stateDirectory(), 'lock.json');

    const created = await create(
      { path: target, contents: newContents, mode: 0o600 },
      { failFileSync: true },
    );

    expect(created).toEqual({
      kind: 'not-created',
      cause: matching.objectContaining({ code: 'EIO' }),
    });
    expect(readdirSync(path.dirname(target))).toEqual([]);
  });

  it('reports a directory sync failure after the link as created but unsynced', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'Windows cannot sync a directory, so the helper skips that step there',
    });
    const target = path.join(stateDirectory(), 'lock.json');

    const created = await create(
      { path: target, contents: newContents, mode: 0o600 },
      { failDirectorySync: true },
    );

    expect(created).toEqual({
      kind: 'created-unsynced',
      cause: matching.objectContaining({ code: 'EIO' }),
    });
    expect(readFileSync(target, 'utf8')).toBe(newContents);
  });
});

describe('state file paths', () => {
  it('refuses a temporary file in another directory than the state file', () => {
    const directory = stateDirectory();

    expect(() =>
      replaceStateFileSync({
        path: path.join(directory, 'record.json'),
        temporaryPath: path.join(tmpdir(), 'record.json.partial'),
        contents: newContents,
        mode: 0o600,
      }),
    ).toThrow(TypeError);
  });
});

describe('state file results that must be durable', () => {
  const cause = inputOutputError();

  it('accepts only a synced replace and raises the cause of any other result', () => {
    expect(() => requireReplaced({ kind: 'replaced' })).not.toThrow();
    expect(() => requireReplaced({ kind: 'replaced-unsynced', cause })).toThrow(cause);
    expect(() => requireReplaced({ kind: 'not-replaced', cause })).toThrow(cause);
  });

  it('accepts a synced create or an existing file and raises the cause of any other result', () => {
    expect(requireCreated({ kind: 'created' })).toBe('created');
    expect(requireCreated({ kind: 'exists' })).toBe('exists');
    expect(() => requireCreated({ kind: 'created-unsynced', cause })).toThrow(cause);
    expect(() => requireCreated({ kind: 'not-created', cause })).toThrow(cause);
  });
});
