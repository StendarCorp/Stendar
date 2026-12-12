import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { png, pngChunk } from './png-fixture.ts';
import { readTrackedText, unreadableTrackedFile } from './tracked-text.ts';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

function repositoryWith(files: Record<string, string | Uint8Array>): string {
  const root = mkdtempSync(join(tmpdir(), 'stendar-tracked-text-'));
  directories.push(root);
  for (const [file, contents] of Object.entries(files)) writeFileSync(join(root, file), contents);
  return root;
}

const outcome = (root: string, file: string): string | undefined => {
  try {
    return readTrackedText(root, file);
  } catch (cause) {
    return unreadableTrackedFile(file, cause);
  }
};

const fix =
  'Fix: save the file as UTF-8 text with no NUL characters, or commit an image as a PNG that holds only picture chunks.';

describe('tracked text for the privacy checks', () => {
  it('reads UTF-8 text as it is stored, keeping a byte order mark', () => {
    const root = repositoryWith({ 'page.md': '﻿text\n' });

    expect(readTrackedText(root, 'page.md')).toBe('﻿text\n');
  });

  it('skips a tracked symlink', () => {
    const root = repositoryWith({});
    mkdirSync(join(root, 'docs'));
    symlinkSync('docs', join(root, 'linked'));

    expect(readTrackedText(root, 'linked')).toBeUndefined();
  });

  it('refuses UTF-16 bytes, with or without a byte order mark, and text holding a NUL character, and names the fix', () => {
    const root = repositoryWith({
      'with-mark.txt': Buffer.from('﻿hello\n', 'utf16le'),
      'without-mark.txt': Buffer.from('hello\n', 'utf16le'),
      'nul.txt': 'one\ntwo\0\n',
    });

    expect(
      ['with-mark.txt', 'without-mark.txt', 'nul.txt'].map((file) => outcome(root, file)),
    ).toEqual([
      `with-mark.txt: this tracked file is not UTF-8 text, so it was not checked. ${fix}`,
      `without-mark.txt:1: this tracked file holds a NUL character, so it was not checked. ${fix}`,
      `nul.txt:2: this tracked file holds a NUL character, so it was not checked. ${fix}`,
    ]);
  });

  it('skips a PNG that holds only picture chunks and refuses one with a chunk that can hold text', () => {
    const root = repositoryWith({
      'picture.png': png(),
      'tagged.png': png(pngChunk('tEXt', Buffer.from('Comment\0hello'))),
    });

    expect([outcome(root, 'picture.png'), outcome(root, 'tagged.png')]).toEqual([
      undefined,
      `tagged.png: this tracked file is not UTF-8 text, so it was not checked. ${fix}`,
    ]);
  });
});
