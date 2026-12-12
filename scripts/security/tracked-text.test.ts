import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { png, pngChunk } from '../../tests/png-fixture.ts';
import { readTrackedFile } from './tracked-text.ts';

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

const refusal = (at: string, reason: string) => ({
  kind: 'refused',
  failure: `${at}: this tracked file ${reason}, so it was not checked. Fix: save the file as UTF-8 text with no NUL characters, or commit an image as a PNG that holds only picture chunks.`,
});

describe('tracked text for the privacy checks', () => {
  it('reads UTF-8 text as it is stored, keeping a byte order mark', () => {
    const root = repositoryWith({ 'page.md': '\ufefftext\n' });

    expect(readTrackedFile({ repoRoot: root, file: 'page.md' })).toEqual({
      kind: 'text',
      source: '\ufefftext\n',
    });
  });

  it('skips a tracked symlink', () => {
    const root = repositoryWith({});
    mkdirSync(join(root, 'docs'));
    symlinkSync('docs', join(root, 'linked'));

    expect(readTrackedFile({ repoRoot: root, file: 'linked' })).toEqual({ kind: 'skipped' });
  });

  it('refuses bytes that are not UTF-8, such as UTF-16 with a byte order mark, and names the fix', () => {
    const root = repositoryWith({ 'page.txt': Buffer.from('\ufeffhello\n', 'utf16le') });

    expect(readTrackedFile({ repoRoot: root, file: 'page.txt' })).toEqual(
      refusal('page.txt', 'is not UTF-8 text'),
    );
  });

  it('refuses text that holds a NUL character, such as UTF-16 without a byte order mark, at the line of the first one', () => {
    const root = repositoryWith({
      'page.txt': Buffer.concat([Buffer.from('one\n'), Buffer.from('two\n', 'utf16le')]),
    });

    expect(readTrackedFile({ repoRoot: root, file: 'page.txt' })).toEqual(
      refusal('page.txt:2', 'holds a NUL character'),
    );
  });

  it('skips a PNG that holds only picture chunks', () => {
    const root = repositoryWith({ 'picture.png': png() });

    expect(readTrackedFile({ repoRoot: root, file: 'picture.png' })).toEqual({ kind: 'skipped' });
  });

  it('refuses a PNG with a chunk that can hold text', () => {
    const root = repositoryWith({
      'tagged.png': png(pngChunk('tEXt', Buffer.from('Comment\0hello'))),
    });

    expect(readTrackedFile({ repoRoot: root, file: 'tagged.png' })).toEqual(
      refusal('tagged.png', 'is not UTF-8 text'),
    );
  });
});
