import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  claimCallerDescriptors,
  claimHandedOverDescriptors,
  type DescriptorFacts,
  type DescriptorStats,
  readOpenedFile,
} from '@stendar/control/resources/caller-descriptors';
import { trackSecretBuffers } from './passphrase-terminal-harness.js';

const descriptors = {
  failingCloses: new Set<number>(),
  served: new Map<number, Buffer | Error>(),
  closed: [] as number[],
};

const actual = { closeSync: fs.closeSync, readSync: fs.readSync };

beforeAll(() => {
  fs.closeSync = (fd) => {
    if (descriptors.failingCloses.delete(fd)) {
      throw new Error('the descriptor could not be closed');
    }
    if (descriptors.served.has(fd)) {
      descriptors.closed.push(fd);
      return;
    }
    actual.closeSync(fd);
  };
  Reflect.set(
    fs,
    'readSync',
    (
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: fs.ReadPosition | null,
    ): number => {
      const served = descriptors.served.get(fd);
      if (served === undefined) return actual.readSync(fd, buffer, offset, length, position);
      if (served instanceof Error) throw served;
      const count = served.copy(buffer, offset, 0, length);
      descriptors.served.set(fd, served.subarray(count));
      return count;
    },
  );
  syncBuiltinESMExports();
});

afterAll(() => {
  Object.assign(fs, actual);
  syncBuiltinESMExports();
});

afterEach(() => {
  descriptors.failingCloses.clear();
  descriptors.served.clear();
  descriptors.closed.length = 0;
});

describe('a secret read from an opened file whose descriptor fails to close', () => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'stendar-secret-close-'));

  afterAll(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('refuses the read with the close failure and leaves no copy of the secret it read', () => {
    const secret = randomBytes(16).toString('hex');
    const path = join(directory, 'secret');
    fs.writeFileSync(path, secret);
    const fd = fs.openSync(path, 'r');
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
      fs.closeSync(fd);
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

describe('an accepted descriptor whose read fails', () => {
  const failing = 'EIO: i/o error, read';

  const readFailing = (
    claim: typeof claimCallerDescriptors,
    facts: (fd: number) => DescriptorFacts = callerFile,
  ) => {
    descriptors.served.set(3, new Error(failing));
    const read = claim(facts(3));
    let failure: unknown;
    try {
      read({ fd: 3, limit: 64 });
    } catch (cause) {
      failure = cause;
    }
    return { failure: String(failure), closed: [...descriptors.closed] };
  };

  it('is closed exactly once when the launcher handed it over', () => {
    expect(readFailing(claimHandedOverDescriptors)).toEqual({
      failure: `Error: ${failing}`,
      closed: [3],
    });
  });

  it('stays with the caller that still owns it', () => {
    expect(readFailing(claimCallerDescriptors)).toEqual({
      failure: `Error: ${failing}`,
      closed: [],
    });
  });

  it.each([
    ['handed over', claimHandedOverDescriptors],
    ['kept by the caller', claimCallerDescriptors],
  ] as const)('is never read or closed when it is refused, %s', (_owner, claim) => {
    const unopened = (fd: number): DescriptorFacts => ({
      ...callerFile(fd),
      openedAtClaim: new Map(),
    });

    expect(readFailing(claim, unopened)).toEqual({
      failure:
        'CallerDescriptorRefused: The secret input descriptor was opened after the command started',
      closed: [],
    });
  });

  it('is closed exactly once after a read that succeeds, when the launcher handed it over', () => {
    descriptors.served.set(3, Buffer.from('caller-secret'));

    const read = claimHandedOverDescriptors(callerFile(3))({ fd: 3, limit: 64 });

    expect({ read: read.toString('utf8'), closed: descriptors.closed }).toEqual({
      read: 'caller-secret',
      closed: [3],
    });
  });
});
