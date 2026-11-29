import { execFileSync, spawn, type StdioOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { writeEnrollmentClient } from '@stendar/client-protocol/installation';
import {
  callerDescriptorRefusal,
  claimCallerDescriptors,
  type DescriptorFacts,
  type DescriptorStats,
} from '../src/integration/secret-input.js';
import { builtCliProcessesAtOnce, mapWithAtMost } from './limited-concurrency.js';

const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));
const harness = fileURLToPath(new URL('./unlock-descriptor-harness.ts', import.meta.url));
const tsxDirectory = fileURLToPath(new URL('../../../apps/local-runtime/', import.meta.url));
const childBoundMilliseconds = 15_000;
const firstNodeOwnedDescriptor = 3;
const lastProbedNodeOwnedDescriptor = 24;
const unreadableMessage =
  'The unlock passphrase descriptor could not be read. Pass it with --unlock-secret-fd.';
const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

interface Bounded {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

const bounded = (input: {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: StdioOptions;
  readonly feed?: (descriptor: Writable) => void;
}): Promise<Bounded> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, input.argv, {
      cwd: input.cwd,
      env: input.env,
      stdio: input.stdio,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, childBoundMilliseconds);
    const descriptor = child.stdio[3];
    if (input.feed !== undefined && descriptor !== null && descriptor !== undefined) {
      if (!('write' in descriptor)) throw new Error('descriptor 3 is not writable');
      descriptor.on('error', () => undefined);
      input.feed(descriptor);
    }
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });

const temporaryRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-unlock-descriptor-'));
  roots.push(root);
  return root;
};

const readThroughHarness = (input: {
  readonly fd: number;
  readonly stdio: StdioOptions;
  readonly feed?: (descriptor: Writable) => void;
}): Promise<Bounded> =>
  bounded({
    argv: ['--import', 'tsx', harness, String(input.fd)],
    cwd: tsxDirectory,
    env: { PATH: process.env.PATH },
    stdio: input.stdio,
    ...(input.feed === undefined ? {} : { feed: input.feed }),
  });

const harnessResult = (result: Bounded): unknown => {
  expect(result.timedOut, result.stderr).toBe(false);
  expect(result.signal, result.stderr).toBeNull();
  expect(result.code, result.stderr).toBe(0);
  const line = result.stdout.trim().split('\n').at(-1) ?? '';
  return JSON.parse(line);
};

const throughShell = (script: string, values: readonly string[]): Promise<Bounded> =>
  new Promise((resolve) => {
    const child = spawn(
      'bash',
      ['-c', script, 'unlock-descriptor', process.execPath, harness, ...values],
      {
        cwd: tsxDirectory,
        env: { PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, childBoundMilliseconds);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });

const unlockedReport = (passphrase: string, open: boolean) => ({
  kind: 'unlock',
  byteLength: passphrase.length,
  sha256: createHash('sha256').update(passphrase).digest('hex'),
  open,
});

describe('the unlock passphrase descriptor', () => {
  it('refuses every descriptor Node opened for itself with a typed exit-2 refusal, never an abort or a hang, and records nothing', async () => {
    const isolatedInstall = async () => {
      const root = await temporaryRoot();
      const config = join(root, 'config');
      const state = join(root, 'state');
      await Promise.all(
        [config, state, join(root, 'home'), join(root, 'tmp')].map((directory) =>
          mkdir(directory, { mode: 0o700 }),
        ),
      );
      const env = {
        PATH: process.env.PATH,
        HOME: join(root, 'home'),
        TMPDIR: join(root, 'tmp'),
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      };
      writeEnrollmentClient(config, {
        version: 'enrollment-client.v1',
        attemptId: 'enr_unlock_descriptor',
        receipt: { kind: 'enrolled' },
      });
      return { root, config, state, env };
    };
    const descriptors = Array.from(
      { length: lastProbedNodeOwnedDescriptor - firstNodeOwnedDescriptor + 1 },
      (_, index) => index + firstNodeOwnedDescriptor,
    );
    const results = await mapWithAtMost(descriptors, builtCliProcessesAtOnce, async (fd) => {
      const install = await isolatedInstall();
      const result = await bounded({
        argv: [builtCli, 'daemon', 'start', '--unlock-secret-fd', String(fd), '--automation'],
        cwd: install.root,
        env: install.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return {
        fd,
        result,
        config: await readdir(install.config),
        state: await readdir(install.state),
      };
    });
    for (const { fd, result, config, state } of results) {
      const outcome = `fd ${String(fd)}: ${result.stdout}${result.stderr}`;
      expect(result.timedOut, outcome).toBe(false);
      expect(result.signal, outcome).toBeNull();
      expect(result.code, outcome).toBe(2);
      expect(result.stderr, outcome).toContain(unreadableMessage);
      expect({ config, state }, outcome).toEqual({
        config: ['enrollment-receipt.json'],
        state: [],
      });
    }
  }, 120_000);

  it('refuses a pipe this process can write, which could never end, before it reads', async () => {
    const root = await temporaryRoot();
    const fifo = join(root, 'unlock.fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    const readWrite = openSync(fifo, constants.O_RDWR);
    try {
      expect(
        harnessResult(
          await readThroughHarness({
            fd: 3,
            stdio: ['ignore', 'pipe', 'pipe', readWrite],
          }),
        ),
      ).toEqual({ kind: 'rejected', message: unreadableMessage, open: true });
    } finally {
      closeSync(readWrite);
    }
  }, 30_000);

  it('refuses a closed descriptor and a directory descriptor with the same typed refusal', async () => {
    expect(
      harnessResult(await readThroughHarness({ fd: 40, stdio: ['ignore', 'pipe', 'pipe'] })),
    ).toEqual({ kind: 'rejected', message: unreadableMessage, open: false });
    const directory = openSync(await temporaryRoot(), 'r');
    try {
      expect(
        harnessResult(
          await readThroughHarness({
            fd: 3,
            stdio: ['ignore', 'pipe', 'pipe', directory],
          }),
        ),
      ).toEqual({ kind: 'rejected', message: unreadableMessage, open: true });
    } finally {
      closeSync(directory);
    }
  }, 30_000);

  it('refuses a descriptor whose writer closes it without writing as an empty passphrase', async () => {
    expect(
      harnessResult(
        await readThroughHarness({
          fd: 3,
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          feed: (descriptor) => {
            descriptor.end();
          },
        }),
      ),
    ).toEqual({ kind: 'rejected', message: 'The unlock passphrase is empty.', open: false });
  }, 30_000);

  it('waits for a writer that holds the descriptor open without writing, then refuses it as empty once it closes', async () => {
    const result = await readThroughHarness({
      fd: 3,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      feed: (descriptor) => {
        setTimeout(() => {
          descriptor.end();
        }, 1_000);
      },
    });
    expect(harnessResult(result)).toEqual({
      kind: 'rejected',
      message: 'The unlock passphrase is empty.',
      open: false,
    });
  }, 30_000);

  it('refuses a descriptor value that is not a descriptor number with a typed exit-2 refusal', async () => {
    const root = await temporaryRoot();
    writeEnrollmentClient(join(root, 'config'), {
      version: 'enrollment-client.v1',
      attemptId: 'enr_unlock_descriptor',
      receipt: { kind: 'enrolled' },
    });
    for (const value of ['abc', '3x', '2147483648', '9007199254740993']) {
      const result = await bounded({
        argv: [builtCli, 'daemon', 'start', '--unlock-secret-fd', value, '--automation'],
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
          STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const outcome = `${value}: ${result.stdout}${result.stderr}`;
      expect(result.timedOut, outcome).toBe(false);
      expect(result.signal, outcome).toBeNull();
      expect(result.code, outcome).toBe(2);
      expect(result.stderr, outcome).toContain('--unlock-secret-fd');
    }
  }, 60_000);

  it('reads a passphrase a slow writer sends in pieces, and prints none of it', async () => {
    const passphrase = 'slow-writer-unlock-passphrase';
    const result = await readThroughHarness({
      fd: 3,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      feed: (descriptor) => {
        setTimeout(() => {
          descriptor.write(passphrase.slice(0, 9));
        }, 300);
        setTimeout(() => {
          descriptor.end(`${passphrase.slice(9)}\n`);
        }, 900);
      },
    });
    expect(harnessResult(result)).toEqual({
      kind: 'unlock',
      byteLength: passphrase.length,
      sha256: createHash('sha256').update(passphrase).digest('hex'),
      open: false,
    });
    expect(`${result.stdout}${result.stderr}`).not.toContain(passphrase);
  }, 30_000);

  it('reads a caller pipe in the common shell forms and closes only the descriptors above stderr', async () => {
    const passphrase = 'caller-pipe-unlock-passphrase';
    const fifo = join(await temporaryRoot(), 'caller.fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    const forms = [
      {
        name: 'process substitution',
        open: false,
        script: 'exec "$1" --import tsx "$2" 3 3< <(printf "%s\\n" "$3")',
      },
      { name: 'here-string', open: false, script: 'exec "$1" --import tsx "$2" 3 3<<<"$3"' },
      {
        name: 'pipeline on stdin',
        open: true,
        script: 'printf "%s\\n" "$3" | "$1" --import tsx "$2" 0',
      },
      {
        name: 'stdin duplicated onto 3',
        open: false,
        script: 'printf "%s\\n" "$3" | "$1" --import tsx "$2" 3 3<&0',
      },
      {
        name: 'stdin read while 3 duplicates it',
        open: true,
        script: 'printf "%s\\n" "$3" | "$1" --import tsx "$2" 0 3<&0',
      },
      {
        name: 'named FIFO with a writer in another process',
        open: false,
        script:
          '( sleep 0.3; printf "%s\\n" "$3" > "$4" ) & "$1" --import tsx "$2" 3 3<"$4"; status=$?; wait; exit $status',
      },
    ];
    for (const form of forms) {
      const result = await throughShell(form.script, [passphrase, fifo]);
      expect(harnessResult(result), form.name).toEqual(unlockedReport(passphrase, form.open));
      expect(`${result.stdout}${result.stderr}`, form.name).not.toContain(passphrase);
    }
  }, 120_000);

  it('refuses a caller pipe whose write end the caller also handed to this process, without waiting for it', async () => {
    const result = await throughShell(
      'exec "$1" --import tsx "$2" 3 3< <(sleep 30) 4>/dev/fd/3',
      [],
    );
    expect(harnessResult(result)).toEqual({
      kind: 'rejected',
      message: unreadableMessage,
      open: true,
    });
  }, 30_000);

  it('leaves a caller descriptor open when reading it fails', async () => {
    const file = join(await temporaryRoot(), 'write-only');
    await writeFile(file, 'not-a-passphrase\n', { mode: 0o600 });
    const result = await throughShell('exec "$1" --import tsx "$2" 3 3>>"$3"', [file]);
    expect(harnessResult(result)).toEqual({
      kind: 'rejected',
      message: unreadableMessage,
      open: true,
    });
  }, 30_000);

  it('refuses a pipe this process opened after the command started, before it reads, and closes neither end', async () => {
    const fifo = join(await temporaryRoot(), 'self.fifo');
    execFileSync('mkfifo', ['-m', '600', fifo]);
    const readFileDescriptor = claimCallerDescriptors();
    const readEnd = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    const writeEnd = openSync(fifo, constants.O_WRONLY);
    try {
      expect(() => readFileDescriptor({ fd: readEnd, limit: 16 })).toThrow(
        'The secret input descriptor was opened after the command started',
      );
      expect(fstatSync(readEnd).isFIFO()).toBe(true);
      expect(writeSync(writeEnd, Buffer.alloc(0))).toBe(0);
    } finally {
      closeSync(readEnd);
      closeSync(writeEnd);
    }
    expect(existsSync(fifo)).toBe(true);
  });
});

const stats = (input: {
  readonly kind: 'fifo' | 'file' | 'socket' | 'directory';
  readonly ino: number;
  readonly dev?: number;
  readonly permissions?: number;
}): DescriptorStats => ({
  isFIFO: () => input.kind === 'fifo',
  isFile: () => input.kind === 'file',
  isSocket: () => input.kind === 'socket',
  dev: input.dev ?? 0,
  ino: input.ino,
  mode:
    { fifo: 0o010000, file: 0o100000, socket: 0o140000, directory: 0o040000 }[input.kind] |
    (input.permissions ??
      { fifo: 0o600, file: 0o600, socket: 0o777, directory: 0o700 }[input.kind]),
  rdev: 0,
});

const simulatedProcess = (input: {
  readonly platform: NodeJS.Platform;
  readonly descriptors: ReadonlyMap<number, DescriptorStats>;
  readonly writable?: readonly number[];
  readonly listing?: string;
  readonly listable?: boolean;
  readonly claimed?: boolean;
  readonly openedLater?: ReadonlyMap<number, DescriptorStats>;
}): DescriptorFacts => {
  const current = new Map([...input.descriptors, ...(input.openedLater ?? [])]);
  return {
    platform: input.platform,
    openedAtClaim:
      input.claimed === false
        ? undefined
        : new Map(
            [...input.descriptors].map(([fd, descriptor]) => [
              fd,
              {
                dev: descriptor.dev,
                ino: descriptor.ino,
                mode: descriptor.mode,
                rdev: descriptor.rdev,
              },
            ]),
          ),
    stat: (fd) => {
      const descriptor = current.get(fd);
      if (descriptor === undefined) throw new Error('EBADF');
      return descriptor;
    },
    openDescriptors: () =>
      input.listable === false
        ? { kind: 'unlisted' }
        : { kind: 'listed', descriptors: [...current.keys()] },
    writable: (fd) => input.writable?.includes(fd) === true,
    pipeListing: () => input.listing,
  };
};

const pipeWrite = 'The secret input descriptor names a pipe this process writes';
const standardStream = 'The secret input descriptor names standard output or standard error';

describe('the caller descriptor check', () => {
  const macOsAnonymousPair = new Map([
    [5, stats({ kind: 'fifo', ino: 0x51 })],
    [6, stats({ kind: 'fifo', ino: 0x52 })],
  ]);
  const macOsListing = [
    'p4242',
    'f5',
    'tPIPE',
    'd0x51',
    'n->0x52, cnt=1',
    'f6',
    'tPIPE',
    'd0x52',
    'n->0x51, cnt=1',
    '',
  ].join('\n');

  it('refuses an anonymous pipe on macOS, whose two ends report different inodes, because the open-file listing shows this process holds its write end', () => {
    expect(
      callerDescriptorRefusal(
        5,
        simulatedProcess({
          platform: 'darwin',
          descriptors: macOsAnonymousPair,
          writable: [6],
          listing: macOsListing,
        }),
      ),
    ).toBe(pipeWrite);
  });

  it('accepts a macOS caller pipe whose write end belongs to another process, and a named FIFO', () => {
    const descriptors = new Map([
      [3, stats({ kind: 'fifo', ino: 0x61 })],
      [4, stats({ kind: 'fifo', ino: 0x71, dev: 9 })],
    ]);
    const listing = [
      'p4242',
      'f3',
      'tPIPE',
      'd0x61',
      'n->0x62, cnt=12',
      'f4',
      'tFIFO',
      'd0x9',
      'n/tmp/caller.fifo',
      '',
    ].join('\n');
    const facts = simulatedProcess({ platform: 'darwin', descriptors, listing });
    expect(callerDescriptorRefusal(3, facts)).toBeUndefined();
    expect(callerDescriptorRefusal(4, facts)).toBeUndefined();
  });

  it('accepts a macOS pipe whose writer has already closed', () => {
    const descriptors = new Map([[3, stats({ kind: 'fifo', ino: 0x61 })]]);
    const listing = ['p4242', 'f3', 'tPIPE', 'd0x61', ''].join('\n');
    expect(
      callerDescriptorRefusal(3, simulatedProcess({ platform: 'darwin', descriptors, listing })),
    ).toBeUndefined();
  });

  it('refuses a macOS FIFO-typed descriptor the listing does not show as a pipe, or when the listing fails', () => {
    const descriptors = new Map([[3, stats({ kind: 'fifo', ino: 0x81 })]]);
    const kqueue = ['p4242', 'f3', 'tKQUEUE', 'ncount=0, state=0x8', ''].join('\n');
    expect(
      callerDescriptorRefusal(
        3,
        simulatedProcess({ platform: 'darwin', descriptors, listing: kqueue }),
      ),
    ).toBe(pipeWrite);
    expect(callerDescriptorRefusal(3, simulatedProcess({ platform: 'darwin', descriptors }))).toBe(
      pipeWrite,
    );
    expect(
      callerDescriptorRefusal(
        3,
        simulatedProcess({
          platform: 'darwin',
          descriptors,
          listing: ['p4242', 'f4', 'tPIPE', ''].join('\n'),
        }),
      ),
    ).toBe(pipeWrite);
  });

  it('accepts a duplicate read end of a caller pipe and refuses one this process can write', () => {
    const descriptors = new Map([
      [0, stats({ kind: 'fifo', ino: 0x91, dev: 12 })],
      [3, stats({ kind: 'fifo', ino: 0x91, dev: 12 })],
    ]);
    expect(
      callerDescriptorRefusal(3, simulatedProcess({ platform: 'linux', descriptors })),
    ).toBeUndefined();
    expect(
      callerDescriptorRefusal(
        3,
        simulatedProcess({ platform: 'linux', descriptors, writable: [0] }),
      ),
    ).toBe(pipeWrite);
  });

  it('refuses a pipe when the open descriptors cannot be listed, and says the check could not run', () => {
    const descriptors = new Map([[3, stats({ kind: 'fifo', ino: 0x91, dev: 12 })]]);
    expect(
      callerDescriptorRefusal(
        3,
        simulatedProcess({ platform: 'linux', descriptors, listable: false }),
      ),
    ).toBe(
      'The secret input descriptor names a pipe, and the open descriptors of this process cannot be listed to show that it does not write that pipe',
    );
  });

  it('refuses a descriptor this process opened after it started, or one whose number now names another file', () => {
    const descriptors = new Map([[3, stats({ kind: 'file', ino: 0xa1, dev: 12 })]]);
    for (const platform of ['linux', 'darwin'] as const) {
      expect(
        callerDescriptorRefusal(
          21,
          simulatedProcess({
            platform,
            descriptors,
            openedLater: new Map([[21, stats({ kind: 'socket', ino: 0xb1, dev: 8 })]]),
          }),
        ),
      ).toBe('The secret input descriptor was opened after the command started');
      expect(
        callerDescriptorRefusal(
          3,
          simulatedProcess({
            platform,
            descriptors,
            openedLater: new Map([[3, stats({ kind: 'file', ino: 0xa2, dev: 12 })]]),
          }),
        ),
      ).toBe('The secret input descriptor was opened after the command started');
      expect(
        callerDescriptorRefusal(3, simulatedProcess({ platform, descriptors })),
      ).toBeUndefined();
    }
  });

  it('accepts a caller socket whose permission bits changed after the command started, but refuses one whose file type changed', () => {
    const descriptors = new Map([
      [3, stats({ kind: 'socket', ino: 0xc1, dev: 8, permissions: 0o666 })],
    ]);
    for (const platform of ['linux', 'darwin'] as const) {
      expect(
        callerDescriptorRefusal(
          3,
          simulatedProcess({
            platform,
            descriptors,
            openedLater: new Map([
              [3, stats({ kind: 'socket', ino: 0xc1, dev: 8, permissions: 0o444 })],
            ]),
          }),
        ),
      ).toBeUndefined();
      expect(
        callerDescriptorRefusal(
          3,
          simulatedProcess({
            platform,
            descriptors,
            openedLater: new Map([
              [3, stats({ kind: 'file', ino: 0xc1, dev: 8, permissions: 0o666 })],
            ]),
          }),
        ),
      ).toBe('The secret input descriptor was opened after the command started');
    }
  });

  it('refuses a descriptor other than standard input that names standard output or standard error', () => {
    const shared = stats({ kind: 'socket', ino: 0xd1, dev: 8 });
    const errors = stats({ kind: 'file', ino: 0xd2, dev: 12 });
    const descriptors = new Map([
      [0, shared],
      [1, shared],
      [2, errors],
      [3, shared],
      [4, errors],
    ]);
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const facts = simulatedProcess({ platform, descriptors });
      expect(
        [0, 1, 2, 3, 4].map((fd) => callerDescriptorRefusal(fd, facts)),
        platform,
      ).toEqual([undefined, ...Array.from({ length: 4 }, () => standardStream)]);
    }
  });

  it('refuses every descriptor when the open descriptors could not be listed as the command started', () => {
    const descriptors = new Map([
      [3, stats({ kind: 'file', ino: 0xa1, dev: 12 })],
      [4, stats({ kind: 'socket', ino: 0xa3, dev: 8 })],
    ]);
    for (const platform of ['linux', 'darwin'] as const) {
      const facts = simulatedProcess({ platform, descriptors, claimed: false });
      expect(callerDescriptorRefusal(3, facts)).toBe(
        'The secret input descriptor was opened after the command started',
      );
      expect(callerDescriptorRefusal(4, facts)).toBe(
        'The secret input descriptor was opened after the command started',
      );
    }
  });
});
