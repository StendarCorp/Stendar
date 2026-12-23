import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  readSync,
  readdirSync,
  writeSync,
  type Stats,
} from 'node:fs';

export type DescriptorIdentity = Readonly<Pick<Stats, 'dev' | 'ino' | 'mode' | 'rdev'>>;

export type DescriptorStats = Pick<
  Stats,
  'isFile' | 'isFIFO' | 'isSocket' | 'dev' | 'ino' | 'mode' | 'rdev'
>;

export type DescriptorListing =
  | { readonly kind: 'listed'; readonly descriptors: readonly number[] }
  | { readonly kind: 'unlisted' };

export interface DescriptorFacts {
  readonly platform: NodeJS.Platform;
  readonly openedAtClaim: ReadonlyMap<number, DescriptorIdentity> | undefined;
  readonly stat: (fd: number) => DescriptorStats;
  readonly openDescriptors: () => DescriptorListing;
  readonly writable: (fd: number) => boolean;
  readonly pipeListing: () => string | undefined;
}

type ProcessDescriptors = Omit<DescriptorFacts, 'openedAtClaim'>;

const openDescriptorDirectory = '/dev/fd';
const darwinOpenFileLister = '/usr/sbin/lsof';
const darwinListingBoundMilliseconds = 10_000;
const darwinListingByteLimit = 1 << 20;
const darwinPipePeerPattern = /^->(0x[0-9a-f]+)(?:,|$)/u;

const identityOf = (stats: DescriptorStats): DescriptorIdentity => ({
  dev: stats.dev,
  ino: stats.ino,
  mode: stats.mode,
  rdev: stats.rdev,
});

const sameIdentity = (left: DescriptorIdentity, right: DescriptorIdentity): boolean =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  (left.mode & constants.S_IFMT) === (right.mode & constants.S_IFMT) &&
  left.rdev === right.rdev;

const listOpenDescriptors = (): DescriptorListing => {
  try {
    const descriptors = readdirSync(openDescriptorDirectory)
      .filter((entry) => /^\d+$/u.test(entry))
      .map(Number);
    return { kind: 'listed', descriptors };
  } catch {
    return { kind: 'unlisted' };
  }
};

const snapshotOpenDescriptors = (): ReadonlyMap<number, DescriptorIdentity> | undefined => {
  const listing = listOpenDescriptors();
  if (listing.kind === 'unlisted') return undefined;
  const snapshot = new Map<number, DescriptorIdentity>();
  for (const fd of listing.descriptors) {
    try {
      snapshot.set(fd, identityOf(fstatSync(fd)));
    } catch {
      continue;
    }
  }
  return snapshot;
};

const isWritableDescriptor = (fd: number): boolean => {
  try {
    writeSync(fd, Buffer.alloc(0));
    return true;
  } catch {
    return false;
  }
};

export const outputDescriptorWritable = (fd: number): boolean => isWritableDescriptor(fd);

export const descriptorSharesAny = (fd: number, others: readonly number[]): boolean => {
  if (others.includes(fd)) return true;
  let target: DescriptorIdentity;
  try {
    target = identityOf(fstatSync(fd));
  } catch {
    return false;
  }
  return others.some((other) => {
    try {
      return sameIdentity(target, identityOf(fstatSync(other)));
    } catch {
      return false;
    }
  });
};

const darwinPipeListing = (): string | undefined => {
  try {
    return execFileSync(
      darwinOpenFileLister,
      ['-w', '-n', '-P', '-p', String(process.pid), '-F', 'ftdn'],
      {
        encoding: 'utf8',
        env: {},
        maxBuffer: darwinListingByteLimit,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: darwinListingBoundMilliseconds,
      },
    );
  } catch {
    return undefined;
  }
};

const processDescriptors: ProcessDescriptors = {
  platform: process.platform,
  stat: fstatSync,
  openDescriptors: listOpenDescriptors,
  writable: isWritableDescriptor,
  pipeListing: darwinPipeListing,
};

const currentDescriptorFacts = (): DescriptorFacts => ({
  ...processDescriptors,
  openedAtClaim: snapshotOpenDescriptors(),
});

interface ListedFile {
  readonly type: string | undefined;
  readonly device: string | undefined;
  readonly name: string | undefined;
}

const listedFiles = (listing: string): ReadonlyMap<number, ListedFile> => {
  const files = new Map<number, ListedFile>();
  let current: { fd: number | undefined; type?: string; device?: string; name?: string } = {
    fd: undefined,
  };
  const flush = () => {
    if (current.fd === undefined) return;
    files.set(current.fd, { type: current.type, device: current.device, name: current.name });
  };
  for (const line of listing.split('\n')) {
    const field = line.slice(0, 1);
    const value = line.slice(1);
    if (field === 'p') {
      flush();
      current = { fd: undefined };
    } else if (field === 'f') {
      flush();
      current = { fd: /^\d+$/u.test(value) ? Number(value) : undefined };
    } else if (field === 't') current.type = value;
    else if (field === 'd') current.device = value;
    else if (field === 'n') current.name = value;
  }
  flush();
  return files;
};

const darwinPipeWrittenHere = (fd: number, listing: string | undefined): boolean => {
  if (listing === undefined) return true;
  const files = listedFiles(listing);
  const named = files.get(fd);
  if (named === undefined) return true;
  if (named.type === 'FIFO') return false;
  if (named.type !== 'PIPE') return true;
  const peer = darwinPipePeerPattern.exec(named.name ?? '')?.[1];
  if (peer === undefined) return false;
  for (const [other, file] of files) {
    if (other !== fd && file.type === 'PIPE' && file.device === peer) return true;
  }
  return false;
};

type PipeWriters = 'written-here' | 'not-written-here' | 'unchecked';

const sameInodePipeWriters = (
  fd: number,
  pipe: DescriptorStats,
  facts: ProcessDescriptors,
): PipeWriters => {
  if (facts.writable(fd)) return 'written-here';
  const listing = facts.openDescriptors();
  if (listing.kind === 'unlisted') return 'unchecked';
  for (const other of listing.descriptors) {
    if (other === fd) continue;
    let stats: DescriptorStats;
    try {
      stats = facts.stat(other);
    } catch {
      continue;
    }
    if (stats.isFIFO() && stats.dev === pipe.dev && stats.ino === pipe.ino) {
      if (facts.writable(other)) return 'written-here';
    }
  }
  return 'not-written-here';
};

const tracksOpenDescriptors = (platform: NodeJS.Platform): boolean =>
  platform === 'linux' || platform === 'darwin';

const contentRefusal = (
  fd: number,
  descriptor: DescriptorStats,
  facts: ProcessDescriptors,
): string | undefined => {
  if (!descriptor.isFile() && !descriptor.isFIFO() && !descriptor.isSocket()) {
    return 'The secret input descriptor must name a file, pipe, or socket';
  }
  if (!descriptor.isFIFO()) return undefined;
  const writers = sameInodePipeWriters(fd, descriptor, facts);
  if (writers === 'written-here') {
    return 'The secret input descriptor names a pipe this process writes';
  }
  if (writers === 'unchecked') {
    return 'The secret input descriptor names a pipe, and the open descriptors of this process cannot be listed to show that it does not write that pipe';
  }
  if (facts.platform === 'darwin' && darwinPipeWrittenHere(fd, facts.pipeListing())) {
    return 'The secret input descriptor names a pipe this process writes';
  }
  return undefined;
};

const namesStandardStreams = (descriptor: DescriptorStats, facts: DescriptorFacts): boolean =>
  [1, 2].some((stream) => {
    try {
      return sameIdentity(identityOf(facts.stat(stream)), identityOf(descriptor));
    } catch {
      return false;
    }
  });

export const callerDescriptorRefusal = (fd: number, facts: DescriptorFacts): string | undefined => {
  let descriptor: DescriptorStats;
  try {
    descriptor = facts.stat(fd);
  } catch {
    return 'The secret input descriptor is not open';
  }
  if (tracksOpenDescriptors(facts.platform)) {
    if (facts.openedAtClaim === undefined) {
      return 'The open descriptors of this process could not be listed when the command started, so the secret input descriptor cannot be shown to come from its caller';
    }
    const claimed = facts.openedAtClaim.get(fd);
    if (claimed === undefined || !sameIdentity(claimed, identityOf(descriptor))) {
      return 'The secret input descriptor was opened after the command started';
    }
  }
  const refusal = contentRefusal(fd, descriptor, facts);
  if (refusal !== undefined) return refusal;
  if (fd !== 0 && namesStandardStreams(descriptor, facts)) {
    return 'The secret input descriptor names standard output or standard error';
  }
  return undefined;
};

const readDescriptorBytes = (fd: number, limit: number): Buffer => {
  const chunks: Buffer[] = [];
  const scratch = Buffer.alloc(4096);
  let total = 0;
  try {
    while (total < limit) {
      const count = readSync(fd, scratch, 0, Math.min(scratch.length, limit - total), null);
      if (count === 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, count)));
      total += count;
    }
    return Buffer.concat(chunks);
  } finally {
    scratch.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
};

const closeAfterRead = (fd: number, bytes: Buffer): Buffer => {
  try {
    closeSync(fd);
  } catch (cause) {
    bytes.fill(0);
    throw cause;
  }
  return bytes;
};

export class CallerDescriptorRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallerDescriptorRefused';
  }
}

export type ReadFileDescriptor = (input: { readonly fd: number; readonly limit: number }) => Buffer;

const acceptCallerDescriptor = (fd: number, facts: DescriptorFacts): void => {
  const refusal = callerDescriptorRefusal(fd, facts);
  if (refusal !== undefined) throw new CallerDescriptorRefused(refusal);
};

const closingOnFailure = <A>(fd: number, use: () => A): A => {
  try {
    return use();
  } catch (cause) {
    try {
      closeSync(fd);
    } catch {
      throw cause;
    }
    throw cause;
  }
};

export const claimCallerDescriptors =
  (facts: DescriptorFacts = currentDescriptorFacts()): ReadFileDescriptor =>
  ({ fd, limit }) => {
    acceptCallerDescriptor(fd, facts);
    const bytes = readDescriptorBytes(fd, limit);
    return fd > 2 ? closeAfterRead(fd, bytes) : bytes;
  };

export const claimHandedOverDescriptors =
  (facts: DescriptorFacts = currentDescriptorFacts()): ReadFileDescriptor =>
  ({ fd, limit }) => {
    acceptCallerDescriptor(fd, facts);
    return closeAfterRead(
      fd,
      closingOnFailure(fd, () => readDescriptorBytes(fd, limit)),
    );
  };

export const readOpenedFile: ReadFileDescriptor = ({ fd, limit }) =>
  closeAfterRead(
    fd,
    closingOnFailure(fd, () => {
      const refusal = contentRefusal(fd, fstatSync(fd), processDescriptors);
      if (refusal !== undefined) throw new CallerDescriptorRefused(refusal);
      return readDescriptorBytes(fd, limit);
    }),
  );
