import { randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimCallerDescriptors,
  type DescriptorFacts,
  type DescriptorStats,
  readOpenedFile,
} from '../src/integration/secret-input.js';
import { trackSecretBuffers } from './passphrase-terminal-harness.js';

const descriptors = vi.hoisted(() => ({
  failingCloses: new Set<number>(),
  served: new Map<number, Buffer>(),
  closed: [] as number[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    closeSync: (fd: number): void => {
      if (descriptors.failingCloses.delete(fd)) {
        throw new Error('the descriptor could not be closed');
      }
      if (descriptors.served.has(fd)) {
        descriptors.closed.push(fd);
        return;
      }
      actual.closeSync(fd);
    },
    readSync: (...args: Parameters<typeof actual.readSync>): number => {
      const [fd, buffer, offset, length] = args;
      const served = descriptors.served.get(fd);
      if (served === undefined) return actual.readSync(...args);
      if (!Buffer.isBuffer(buffer) || typeof offset !== 'number' || typeof length !== 'number') {
        throw new TypeError('the served descriptor reads into a buffer at an offset');
      }
      const count = served.copy(buffer, offset, 0, length);
      descriptors.served.set(fd, served.subarray(count));
      return count;
    },
  };
});

afterEach(() => {
  descriptors.failingCloses.clear();
  descriptors.served.clear();
  descriptors.closed.length = 0;
});

describe('a secret read from an opened file whose descriptor fails to close', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-secret-close-'));

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('refuses the read with the close failure and leaves no copy of the secret it read', () => {
    const secret = randomBytes(16).toString('hex');
    const path = join(directory, 'secret');
    writeFileSync(path, secret);
    const fd = openSync(path, 'r');
    descriptors.failingCloses.add(fd);
    const tracking = trackSecretBuffers(secret);
    let failure: unknown;
    let holding: number;
    try {
      readOpenedFile({ fd, limit: 64 });
    } catch (cause) {
      failure = cause;
    } finally {
      holding = tracking.holding();
      tracking.stop();
      closeSync(fd);
    }

    expect({ failure: String(failure), holding }).toEqual({
      failure: 'Error: the descriptor could not be closed',
      holding: 0,
    });
  });
});

const regularFile: DescriptorStats = {
  isFIFO: () => false,
  isFile: () => true,
  isSocket: () => false,
  dev: 7,
  ino: 0x5e,
  mode: 0o100600,
  rdev: 0,
};

const callerFile = (fd: number): DescriptorFacts => ({
  platform: 'linux',
  openedAtClaim: new Map([[fd, regularFile]]),
  stat: (asked) => {
    if (asked !== fd) throw new Error('EBADF');
    return regularFile;
  },
  openDescriptors: () => ({ kind: 'listed', descriptors: [fd] }),
  writable: () => false,
  pipeListing: () => undefined,
});

describe('a secret read from a caller descriptor', () => {
  it.each([
    ['standard input', 0, []],
    ['a descriptor above the standard streams', 3, [3]],
  ] as const)(
    'reads the secret from %s and closes only a descriptor above the standard streams',
    (_descriptor, fd, closed) => {
      descriptors.served.set(fd, Buffer.from('caller-secret'));

      const read = claimCallerDescriptors(callerFile(fd))({ fd, limit: 64 });

      expect({ read: read.toString('utf8'), closed: descriptors.closed }).toEqual({
        read: 'caller-secret',
        closed,
      });
    },
  );
});
