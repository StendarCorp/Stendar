import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { ForeignStateFile, ownStateFileAt } from '@stendar/control/resources/state-file';

const absentCodes: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR']);

export type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

export interface PathFacts extends FileIdentity {
  readonly entry: 'file' | 'directory' | 'link' | 'socket' | 'other';
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

export type Looked<Found> =
  | { readonly kind: 'absent'; readonly cause: Error }
  | { readonly kind: 'present'; readonly found: Found }
  | { readonly kind: 'unreadable'; readonly cause: Error };

export const isSystemError = (cause: unknown): cause is Error & { readonly code: string } =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string';

export const isAbsence = (cause: unknown): cause is Error =>
  isSystemError(cause) && absentCodes.has(cause.code);

const lookFor = <Found>(look: () => Found | undefined): Looked<Found> => {
  try {
    const found = look();
    return found === undefined
      ? { kind: 'absent', cause: new Error('The file does not exist') }
      : { kind: 'present', found };
  } catch (cause) {
    if (isAbsence(cause)) return { kind: 'absent', cause };
    if (isSystemError(cause) || cause instanceof ForeignStateFile) {
      return { kind: 'unreadable', cause };
    }
    throw cause;
  }
};

const entryOf = (stats: BigIntStats): PathFacts['entry'] => {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'link';
  return stats.isSocket() ? 'socket' : 'other';
};

const factsOf = (stats: BigIntStats): PathFacts => ({
  entry: entryOf(stats),
  uid: Number(stats.uid),
  gid: Number(stats.gid),
  mode: Number(stats.mode),
  dev: stats.dev,
  ino: stats.ino,
});

export const lookAt = (path: string): Looked<PathFacts> =>
  lookFor(() => factsOf(lstatSync(path, { bigint: true })));

export const lookThrough = (path: string): Looked<PathFacts> =>
  lookFor(() => factsOf(statSync(path, { bigint: true })));

export const lookAtOwnFile = (path: string): Looked<BigIntStats> =>
  lookFor(() => ownStateFileAt(path));

export const lookAtLink = (path: string): Looked<string> => lookFor(() => readlinkSync(path));

export interface ClosedDirectory {
  readonly directory: string;
  readonly owner: 'this-account' | 'another-account';
}

interface LastLook {
  readonly directory: string;
  readonly closed: boolean;
  readonly entry?: Looked<PathFacts>;
}

const isPermissionRefusal = (cause: unknown): boolean =>
  isSystemError(cause) && cause.code === 'EACCES';

const linksToFollow = 40;

const namesIn = (path: string): readonly string[] => path.split(sep).filter((name) => name !== '');

const lastLookOnTheWayTo = (path: string): LastLook | undefined => {
  if (!isAbsolute(path)) return undefined;
  let directory: string = sep;
  let links = 0;
  const names = [...namesIn(path)];
  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    const inside = lookAt(`${directory}${sep}.`);
    if (inside.kind !== 'present') {
      return inside.kind === 'unreadable' && isPermissionRefusal(inside.cause)
        ? { directory, closed: true }
        : undefined;
    }
    const next = join(directory, name);
    const entry = lookAt(next);
    if (entry.kind === 'present' && entry.found.entry === 'link') {
      const target = lookAtLink(next);
      links += 1;
      if (target.kind !== 'present' || links > linksToFollow) return undefined;
      if (isAbsolute(target.found)) directory = sep;
      names.unshift(...namesIn(target.found));
    } else if (names.length === 0) {
      return { directory, closed: false, entry };
    } else {
      directory = next;
    }
  }
  return undefined;
};

export const closedDirectoryOver = (path: string, cause: unknown): ClosedDirectory | undefined => {
  if (!isPermissionRefusal(cause)) return undefined;
  const last = lastLookOnTheWayTo(path);
  if (last === undefined) return undefined;
  const { directory, closed, entry } = last;
  const looked = lookAt(directory);
  if (looked.kind !== 'present') return undefined;
  const account = process.geteuid?.();
  if (looked.found.uid === account) {
    return closed ? { directory, owner: 'this-account' } : undefined;
  }
  return entry?.kind === 'unreadable' || (entry?.kind === 'present' && entry.found.uid === account)
    ? undefined
    : { directory, owner: 'another-account' };
};

export const lookForRealPath = (path: string): Looked<string> =>
  lookFor(() => realpathSync.native(path));

export const lookInto = (directory: string): Looked<readonly string[]> =>
  lookFor(() => readdirSync(directory));

export const foundIn = <Found>(looked: Looked<Found>): Found | undefined => {
  switch (looked.kind) {
    case 'absent':
      return undefined;
    case 'present':
      return looked.found;
    case 'unreadable':
      throw looked.cause;
  }
};

export const requireFound = <Found>(looked: Looked<Found>): Found => {
  if (looked.kind !== 'present') throw looked.cause;
  return looked.found;
};

export type ReadContents =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'read'; readonly bytes: Buffer };

export const readBounded = (
  path: string,
  byteLimit: number,
  trusted: (facts: PathFacts) => boolean = () => true,
): ReadContents => {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (cause) {
    return isSystemError(cause) && cause.code === 'ENOENT'
      ? { kind: 'absent' }
      : { kind: 'unreadable' };
  }
  try {
    const facts = factsOf(fstatSync(descriptor, { bigint: true }));
    if (facts.entry !== 'file' || !trusted(facts)) return { kind: 'unreadable' };
    const buffer = Buffer.alloc(byteLimit + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > byteLimit) return { kind: 'unreadable' };
    }
    return { kind: 'read', bytes: buffer.subarray(0, length) };
  } catch {
    return { kind: 'unreadable' };
  } finally {
    closeSync(descriptor);
  }
};

export const readWhole = (path: string): ReadContents => {
  try {
    return { kind: 'read', bytes: readFileSync(path) };
  } catch (cause) {
    return isSystemError(cause) && cause.code === 'ENOENT'
      ? { kind: 'absent' }
      : { kind: 'unreadable' };
  }
};

export const readTextOf = (path: string): Promise<string> => readFile(path, 'utf8');
