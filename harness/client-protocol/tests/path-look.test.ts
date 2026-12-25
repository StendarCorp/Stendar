import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { matching } from '../../../tests/matchers.js';
import {
  foundIn,
  lookAt,
  lookAtLink,
  lookAtOwnFile,
  lookForRealPath,
  lookInto,
  lookThrough,
  readBounded,
  readWhole,
  requireFound,
} from '../src/path-look.js';

const scratch = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stendar-path-look-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const at = (name: string) => path.join(root, name);
  writeFileSync(at('file'), 'text');
  mkdirSync(at('directory'));
  symlinkSync('file', at('link'));
  symlinkSync('missing', at('dangling'));
  symlinkSync(at('loop'), at('loop'));
  return at;
};

const looks = {
  lookAt,
  lookThrough,
  lookAtOwnFile,
  lookAtLink,
  lookForRealPath,
  lookInto,
} as const;

describe.each(Object.entries(looks))('%s', (_name, look) => {
  it('calls only a missing file and a missing directory absent', () => {
    const at = scratch();
    expect(look(at('missing'))).toMatchObject({ kind: 'absent' });
    expect(look(at('missing/entry'))).toMatchObject({ kind: 'absent' });
    expect(look(at('file/entry'))).toMatchObject({ kind: 'absent' });
  });

  it.each([
    { code: 'ELOOP', name: 'loop/entry' },
    { code: 'ENAMETOOLONG', name: 'n'.repeat(300) },
  ])('answers unreadable with the cause for $code', ({ code, name }) => {
    expect(look(scratch()(name))).toEqual({
      kind: 'unreadable',
      cause: matching.objectContaining({ code }),
    });
  });
});

describe('what a look finds', () => {
  it('names the entry itself, or what a link leads to', () => {
    const at = scratch();
    expect(
      ['file', 'directory', 'link', 'dangling'].map((name) => foundIn(lookAt(at(name)))?.entry),
    ).toEqual(['file', 'directory', 'link', 'link']);
    expect(
      ['file', 'directory', 'link', 'dangling'].map(
        (name) => foundIn(lookThrough(at(name)))?.entry,
      ),
    ).toEqual(['file', 'directory', 'file', undefined]);
    expect(foundIn(lookAtLink(at('link')))).toBe('file');
    expect(foundIn(lookForRealPath(at('link')))).toBe(at('file'));
    expect(foundIn(lookInto(at('directory')))).toEqual([]);
  });

  it('is never handed on when the look could not tell', () => {
    const at = scratch();
    expect(() => foundIn(lookAt(at('loop/entry')))).toThrow(/ELOOP/u);
    expect(() => requireFound(lookAt(at('loop/entry')))).toThrow(/ELOOP/u);
    expect(() => requireFound(lookAt(at('missing')))).toThrow(/ENOENT.*missing/u);
  });
});

describe('what a read gives', () => {
  it('keeps a file that is not there apart from one that cannot be read', () => {
    const at = scratch();
    for (const read of [readWhole, (file: string) => readBounded(file, 4)]) {
      expect(read(at('missing'))).toEqual({ kind: 'absent' });
      expect(read(at('loop'))).toEqual({ kind: 'unreadable' });
      expect(read(at('directory'))).toEqual({ kind: 'unreadable' });
      expect(read(at('file'))).toEqual({ kind: 'read', bytes: Buffer.from('text') });
    }
    expect(readBounded(at('file'), 3)).toEqual({ kind: 'unreadable' });
    expect(readBounded(at('file'), 4, () => false)).toEqual({ kind: 'unreadable' });
  });
});
