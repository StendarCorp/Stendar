import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pngContents } from './png-chunks.ts';

export const encodingCompliantPath = 'save the file as UTF-8 text with no NUL characters';
export const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const textCompliantPath = `${encodingCompliantPath}, or commit an image as a PNG that holds only picture chunks`;

class UnreadableText extends Error {
  readonly at: string;

  constructor({ at, reason }: { readonly at: string; readonly reason: string }) {
    super(reason);
    this.at = at;
  }
}

const failureCode = (cause: unknown): string =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : cause instanceof Error
      ? cause.message
      : String(cause);

const notRegularFile = (fullPath: string): Error =>
  new Error(`${fullPath} is not a regular file or a symbolic link`);

function decodeText(file: string, bytes: Buffer): string {
  let source;
  try {
    source = strictUtf8.decode(bytes);
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new UnreadableText({ at: file, reason: 'is not UTF-8 text' });
  }
  const nul = source.indexOf('\0');
  if (nul !== -1) {
    const line = source.slice(0, nul).split('\n').length;
    throw new UnreadableText({ at: `${file}:${line}`, reason: 'holds a NUL character' });
  }
  return source;
}

export function readTrackedText(repoRoot: string, file: string): string | undefined {
  const fullPath = join(repoRoot, file);
  const stats = lstatSync(fullPath);
  if (stats.isSymbolicLink()) return undefined;
  if (!stats.isFile()) throw notRegularFile(fullPath);
  const bytes = readFileSync(fullPath);
  if (pngContents(bytes).kind === 'picture-only') return undefined;
  return decodeText(file, bytes);
}

export const unreadableTrackedFile = (file: string, cause: unknown): string => {
  if (cause instanceof UnreadableText)
    return `${cause.at}: this tracked file ${cause.message}, so it was not checked. Fix: ${textCompliantPath}.`;
  const reason = failureCode(cause);
  const step =
    reason === 'ENOENT'
      ? 'Restore it, or remove it from the index with git rm.'
      : 'Make it a readable regular file, then run the check again.';
  return `${file}: this tracked file could not be read (${reason}), so it was not checked. ${step}`;
};
