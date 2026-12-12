import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pngContents } from './png-chunks.ts';

export const encodingCompliantPath = 'save the file as UTF-8 text with no NUL characters';

const textCompliantPath = `${encodingCompliantPath}, or commit an image as a PNG that holds only picture chunks`;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeUtf8(
  bytes: Uint8Array,
): { readonly kind: 'text'; readonly source: string } | { readonly kind: 'not-utf8' } {
  try {
    return { kind: 'text', source: strictUtf8.decode(bytes) };
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    return { kind: 'not-utf8' };
  }
}

export type TrackedText =
  | { readonly kind: 'text'; readonly source: string }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'refused'; readonly failure: string };

const refused = ({
  at,
  reason,
}: {
  readonly at: string;
  readonly reason: string;
}): TrackedText => ({
  kind: 'refused',
  failure: `${at}: this tracked file ${reason}, so it was not checked. Fix: ${textCompliantPath}.`,
});

export type TrackedFile = { readonly repoRoot: string; readonly file: string };

export function readTrackedFile({ repoRoot, file }: TrackedFile): TrackedText {
  const fullPath = join(repoRoot, file);
  const stats = lstatSync(fullPath);
  if (stats.isSymbolicLink()) return { kind: 'skipped' };
  if (!stats.isFile()) throw new Error(`${fullPath} is not a regular file or a symbolic link`);
  const bytes = readFileSync(fullPath);
  if (pngContents(bytes).kind === 'picture-only') return { kind: 'skipped' };
  const decoded = decodeUtf8(bytes);
  if (decoded.kind === 'not-utf8') return refused({ at: file, reason: 'is not UTF-8 text' });
  const nul = decoded.source.indexOf('\0');
  if (nul === -1) return decoded;
  return refused({
    at: `${file}:${decoded.source.slice(0, nul).split('\n').length}`,
    reason: 'holds a NUL character',
  });
}

class RefusedTrackedText extends Error {}

export function readTrackedText(tracked: TrackedFile): string | undefined {
  const text = readTrackedFile(tracked);
  if (text.kind === 'refused') throw new RefusedTrackedText(text.failure);
  return text.kind === 'text' ? text.source : undefined;
}

const failureCode = (cause: unknown): string =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : cause instanceof Error
      ? cause.message
      : String(cause);

export const unreadableTrackedFile = ({
  file,
  cause,
}: {
  readonly file: string;
  readonly cause: unknown;
}): string => {
  if (cause instanceof RefusedTrackedText) return cause.message;
  const reason = failureCode(cause);
  const step =
    reason === 'ENOENT'
      ? 'Restore it, or remove it from the index with git rm.'
      : 'Make it a readable regular file, then run the check again.';
  return `${file}: this tracked file could not be read (${reason}), so it was not checked. ${step}`;
};
