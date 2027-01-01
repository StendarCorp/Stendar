import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { addAbortListener } from 'node:events';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { finished, type Readable, type Writable } from 'node:stream';
import { ReadStream, WriteStream } from 'node:tty';
import { Secret } from '@stendar/control/resources';
import { recordedInstallationProfiles } from '@stendar/control/lifecycle';
import { exitingOnTermination } from '@stendar/control/resources/termination';
import { Effect, type Exit } from 'effect';
import type { WatchedScreen } from './watched-screen.js';

export const secretReadLimit = 12289;
export const forbiddenSecretMessage =
  'Pass the secret on stdin or with --secret-fd. Flags and environment variables are not accepted.';

export interface SecretInputStream extends Readable {
  isRaw?: boolean;
  setRawMode?(mode: boolean): this;
}

export interface SecretRejection {
  readonly kind: 'rejected';
  readonly message: string;
}

export type SecretRead = Secret | SecretRejection;

type NothingReadReason =
  | 'not-a-terminal'
  | 'output-not-terminal'
  | 'no-raw-mode'
  | 'descriptor'
  | 'before-the-prompt'
  | 'no-protected-read'
  | 'drained-by-the-read';

class NothingRead {
  readonly #reason: NothingReadReason;

  constructor(reason: NothingReadReason) {
    this.#reason = reason;
  }

  get reason(): NothingReadReason {
    return this.#reason;
  }
}

export type { NothingRead, NothingReadReason };

class SettledRefusal {
  readonly kind = 'rejected' as const;
  readonly message: string;
  readonly #settledBy: NothingReadReason | 'drained';

  constructor(settledBy: NothingRead | 'drained', message: string) {
    this.#settledBy = settledBy === 'drained' ? 'drained' : settledBy.reason;
    this.message = message;
  }

  get settledBy(): NothingReadReason | 'drained' {
    return this.#settledBy;
  }

  instead(message: string): SettledRefusal {
    return new SettledRefusal(
      this.#settledBy === 'drained' ? 'drained' : new NothingRead(this.#settledBy),
      message,
    );
  }
}

export type { SettledRefusal };

export type SettledSecretRead = Secret | SettledRefusal;

const nothingUnreadByTheRead = new NothingRead('drained-by-the-read');

const terminalsHeld = new WeakSet<Readable>();

const nothingUnreadWithoutRawMode = new NothingRead('no-raw-mode');

const refusedWithoutRawMode = (message: string): SettledRefusal =>
  new SettledRefusal(nothingUnreadWithoutRawMode, message);

export const nothingReadAtTheTerminal = (input: {
  readonly stdinIsTTY: boolean;
  readonly rawModeAvailable?: boolean | undefined;
  readonly outputIsTerminal?: boolean | undefined;
}): NothingRead | 'can-read' => {
  if (!input.stdinIsTTY) return new NothingRead('not-a-terminal');
  if (input.outputIsTerminal === false) return new NothingRead('output-not-terminal');
  if (input.rawModeAvailable === false) return new NothingRead('no-raw-mode');
  return 'can-read';
};

export const nothingReadOffTheTerminal = (input: {
  readonly stdinIsTTY: boolean;
  readonly descriptor: number | undefined;
}): NothingRead | 'at-the-terminal' => {
  if (input.descriptor !== undefined) return new NothingRead('descriptor');
  return input.stdinIsTTY ? 'at-the-terminal' : new NothingRead('not-a-terminal');
};

export const nothingReadBeforeThePrompt = (): NothingRead => new NothingRead('before-the-prompt');

export const refusedWithNothingUnread = (input: {
  readonly nothingUnread: NothingRead;
  readonly message: string;
}): SettledRefusal => new SettledRefusal(input.nothingUnread, input.message);

export const integrationCommands = {
  capabilities: 'capabilities',
  describe: 'describe',
  invoke: 'invoke',
  query: 'query',
  recover: 'operation-recover',
  wait: 'wait',
  setup: 'setup',
  status: 'status',
} as const;

export const commandTokens = (
  argv: readonly string[] | undefined,
  options: { readonly from?: string } | undefined,
): readonly string[] => {
  if (argv === undefined) return process.argv.slice(2);
  if (options?.from === 'user') return [...argv];
  return [...argv].slice(2);
};

const commandName = (tokens: readonly string[]): string | undefined => {
  for (const token of tokens) {
    if (token === '--') continue;
    if (!token.startsWith('-')) return token;
  }
  return undefined;
};

export const unreadableSecretDescriptorMessage =
  'The secret descriptor could not be read. Pass the secret on stdin or with --secret-fd.';

export const integrationOptions = {
  login: '--login',
  secretFd: '--secret-fd',
  requestId: '--request-id',
  input: '--input',
  contractVersion: '--contract-version',
  inputDigest: '--input-digest',
  outputDigest: '--output-digest',
  contractDigest: '--contract-digest',
  idempotencyKey: '--idempotency-key',
  arguments: '--arguments',
  after: '--after',
  for: '--for',
  route: '--route',
  recoveryCodes: '--recovery-codes',
  unlockSecretFd: '--unlock-secret-fd',
  receipt: '--receipt',
  attempt: '--attempt',
  human: '--human',
  system: '--system',
  unlockSource: '--unlock-source',
  profile: '--profile',
} as const;

export const integrationOptionDefinitions = {
  login: {
    syntax: integrationOptions.login,
    description: 'Establish a human session from a passphrase prompt',
    acceptsValue: false,
  },
  secretFd: {
    syntax: `${integrationOptions.secretFd} <fd>`,
    description: 'Read the secret from a file descriptor',
    acceptsValue: true,
  },
  requestId: {
    syntax: `${integrationOptions.requestId} <id>`,
    description: 'Protocol request identifier',
    acceptsValue: true,
  },
  input: {
    syntax: `${integrationOptions.input} <json>`,
    description: 'JSON input',
    acceptsValue: true,
  },
  contractVersion: {
    syntax: `${integrationOptions.contractVersion} <version>`,
    description: 'Contract version',
    acceptsValue: true,
  },
  inputDigest: {
    syntax: `${integrationOptions.inputDigest} <digest>`,
    description: 'Input contract digest',
    acceptsValue: true,
  },
  outputDigest: {
    syntax: `${integrationOptions.outputDigest} <digest>`,
    description: 'Output contract digest',
    acceptsValue: true,
  },
  contractDigest: {
    syntax: `${integrationOptions.contractDigest} <digest>`,
    description: 'Contract digest',
    acceptsValue: true,
  },
  idempotencyKey: {
    syntax: `${integrationOptions.idempotencyKey} <key>`,
    description: 'Idempotency key',
    acceptsValue: true,
  },
  arguments: {
    syntax: `${integrationOptions.arguments} <json>`,
    description: 'JSON query arguments',
    acceptsValue: true,
  },
  after: {
    syntax: `${integrationOptions.after} <version>`,
    description: 'Last observed version',
    acceptsValue: true,
  },
  for: {
    syntax: `${integrationOptions.for} <duration>`,
    description: 'Wait duration in milliseconds, or a ms or s suffix',
    acceptsValue: true,
  },
  route: {
    syntax: `${integrationOptions.route} <global|decline>`,
    description: 'Global route choice for otherwise unmatched approvals',
    acceptsValue: true,
  },
  recoveryCodes: {
    syntax: `${integrationOptions.recoveryCodes} <create|decline>`,
    description: 'Recovery code choice',
    acceptsValue: true,
  },
  unlockSecretFd: {
    syntax: `${integrationOptions.unlockSecretFd} <fd>`,
    description: 'Read the unlock passphrase from a file descriptor',
    acceptsValue: true,
  },
  receipt: {
    syntax: integrationOptions.receipt,
    description: 'Print the committed enrollment receipt for this process key',
    acceptsValue: false,
  },
  attempt: {
    syntax: `${integrationOptions.attempt} <id>`,
    description: 'Enrollment attempt identifier',
    acceptsValue: true,
  },
  human: {
    syntax: `${integrationOptions.human} <id>`,
    description: 'Enrolled human identifier',
    acceptsValue: true,
  },
  system: {
    syntax: integrationOptions.system,
    description: 'Set up the system service install on a headless Linux server, as root',
    acceptsValue: false,
  },
  unlockSource: {
    syntax: `${integrationOptions.unlockSource} <unattended|passphrase>`,
    description:
      'With --system, start unattended with a systemd-creds unlock key, or wait for the unlock passphrase at each start',
    acceptsValue: true,
  },
  profile: {
    syntax: `${integrationOptions.profile} <${recordedInstallationProfiles.join('|')}>`,
    description:
      'Record the install profile: same-user, or agent-computer when an agent controls this computer',
    acceptsValue: true,
  },
} as const;

type IntegrationOptionKey = keyof typeof integrationOptionDefinitions;

interface CommandOption {
  readonly key: IntegrationOptionKey;
  readonly description?: string;
}

const option = (key: IntegrationOptionKey, description?: string): CommandOption =>
  description === undefined ? { key } : { key, description };

const sharedCommandOptions = [
  option('login'),
  option('secretFd'),
  option('requestId'),
] as const satisfies readonly CommandOption[];

export const integrationCommandOptions = {
  capabilities: sharedCommandOptions,
  describe: sharedCommandOptions,
  invoke: [
    ...sharedCommandOptions,
    option('input'),
    option('contractVersion', 'Operation contract version'),
    option('inputDigest'),
    option('outputDigest'),
    option('contractDigest'),
    option('idempotencyKey'),
  ],
  query: [
    ...sharedCommandOptions,
    option('contractVersion', 'Query contract version'),
    option('contractDigest'),
    option('arguments'),
  ],
  'operation-recover': sharedCommandOptions,
  wait: [...sharedCommandOptions, option('after'), option('for')],
  setup: [
    option('secretFd'),
    option('requestId'),
    option('route'),
    option('recoveryCodes'),
    option('unlockSecretFd'),
    option('receipt'),
    option('attempt'),
    option('system'),
    option('unlockSource'),
    option('profile'),
  ],
  status: [...sharedCommandOptions, option('human')],
} as const satisfies Record<
  (typeof integrationCommands)[keyof typeof integrationCommands],
  readonly CommandOption[]
>;

export const requiredCommandOptions = {
  invoke: ['input', 'contractVersion', 'inputDigest', 'outputDigest', 'contractDigest'],
  query: ['contractVersion', 'contractDigest'],
} as const satisfies {
  readonly [Command in
    | 'invoke'
    | 'query']: readonly (typeof integrationCommandOptions)[Command][number]['key'][];
};

export const requiredOptionValues = <Key extends IntegrationOptionKey>(
  options: Readonly<Partial<Record<Key, string | undefined>>>,
  required: readonly Key[],
): Readonly<Record<Key, string>> | undefined => {
  const values: Partial<Record<Key, string>> = {};
  for (const key of required) {
    const value = options[key];
    if (value === undefined) return undefined;
    values[key] = value;
  }
  return values as Readonly<Record<Key, string>>;
};

const isIntegrationCommand = (command: string): command is keyof typeof integrationCommandOptions =>
  Object.hasOwn(integrationCommandOptions, command);

const isIntegrationOptionKey = (key: string): key is IntegrationOptionKey =>
  Object.hasOwn(integrationOptionDefinitions, key);

const inlineValueFlags = (command: keyof typeof integrationCommandOptions): ReadonlySet<string> => {
  const options = integrationCommandOptions[command];
  return new Set(
    options
      .filter((entry) => integrationOptionDefinitions[entry.key].acceptsValue)
      .map((entry) => integrationOptions[entry.key]),
  );
};

const integrationValueFlags = new Set<string>(
  Object.keys(integrationOptionDefinitions)
    .filter(isIntegrationOptionKey)
    .filter((key) => integrationOptionDefinitions[key].acceptsValue)
    .map((key) => integrationOptions[key]),
);

const secretInlineNames = new Set<string>(['--passphrase', '--secret', '--password', '--login']);

const inlineFlagName = (token: string): string | undefined => {
  if (!token.startsWith('-') || !token.includes('=')) return undefined;
  return token.slice(0, token.indexOf('='));
};

const bareSecretFlag = (token: string): boolean =>
  token === '--passphrase' || token === '--secret' || token === '--password';

const inlineValueOutsideCommandOptions = (
  tokens: readonly string[],
  allowed: ReadonlySet<string> | undefined,
): boolean => {
  let seenCommand = false;
  let ended = false;
  for (const token of tokens) {
    if (!seenCommand) {
      if (token === '--') continue;
      if (!token.startsWith('-')) {
        seenCommand = true;
        continue;
      }
    } else if (token === '--') {
      ended = true;
      continue;
    }
    const name = inlineFlagName(token);
    if (name === undefined) continue;
    if (secretInlineNames.has(name)) return true;
    const inWindow = seenCommand && !ended;
    if (inWindow && allowed?.has(name) === true) continue;
    if (allowed !== undefined || integrationValueFlags.has(name)) return true;
  }
  return false;
};

const forbiddenEnvironment = (env: NodeJS.ProcessEnv): boolean =>
  env.STENDAR_PASSPHRASE !== undefined ||
  env.STENDAR_SECRET !== undefined ||
  env.STENDAR_PASSWORD !== undefined ||
  env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE !== undefined;

const helpRequested = (tokens: readonly string[]): boolean =>
  tokens.includes('--help') || tokens.includes('-h');

export const rejectsSecretChannel = (
  tokens: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean => {
  const command = commandName(tokens);
  if (command === undefined && tokens.some((token) => inlineFlagName(token) !== undefined)) {
    return true;
  }
  const allowed =
    command !== undefined && isIntegrationCommand(command) ? inlineValueFlags(command) : undefined;
  if (allowed !== undefined && tokens.some(bareSecretFlag)) return true;
  if (inlineValueOutsideCommandOptions(tokens, allowed)) return true;
  return allowed !== undefined && !helpRequested(tokens) && forbiddenEnvironment(env);
};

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
    const claimed = facts.openedAtClaim?.get(fd);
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

export type ReadFileDescriptor = (input: { readonly fd: number; readonly limit: number }) => Buffer;

export const claimCallerDescriptors =
  (facts: DescriptorFacts = currentDescriptorFacts()): ReadFileDescriptor =>
  (input) => {
    const refusal = callerDescriptorRefusal(input.fd, facts);
    if (refusal !== undefined) throw new Error(refusal);
    const bytes = readDescriptorBytes(input.fd, input.limit);
    return input.fd > 2 ? closeAfterRead(input.fd, bytes) : bytes;
  };

export const readOpenedFile = (input: { readonly fd: number; readonly limit: number }): Buffer => {
  let bytes: Buffer;
  try {
    const refusal = contentRefusal(input.fd, fstatSync(input.fd), processDescriptors);
    if (refusal !== undefined) throw new Error(refusal);
    bytes = readDescriptorBytes(input.fd, input.limit);
  } catch (cause) {
    try {
      closeSync(input.fd);
    } catch {
      throw cause;
    }
    throw cause;
  }
  return closeAfterRead(input.fd, bytes);
};

export const stripOneNewline = (buffer: Buffer): Buffer =>
  buffer.byteLength > 0 && buffer[buffer.byteLength - 1] === 0x0a
    ? buffer.subarray(0, buffer.byteLength - 1)
    : buffer;

export const invalidUnicodeSecretMessage = 'invalid-secret: invalid-unicode';

export const decodeNewPassphrase = (bytes: Buffer): string | undefined =>
  isUtf8(bytes) ? bytes.toString('utf8') : undefined;

const finish = (input: {
  readonly value: Buffer;
  readonly owned: Buffer;
  readonly newPassphrase: boolean;
}): Secret | 'invalid-unicode' => {
  if (input.newPassphrase && !isUtf8(input.value)) {
    input.owned.fill(0);
    return 'invalid-unicode';
  }
  const held = Secret.adopt(Buffer.from(input.value));
  input.owned.fill(0);
  return held;
};

const chunkBytes = (chunk: unknown): Buffer =>
  Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));

const readEveryBufferedByte = (stream: Readable): Buffer | null => {
  let unread = stream.readableLength;
  const chunks: Buffer[] = [];
  try {
    do {
      const chunk: unknown = stream.read();
      if (chunk === null) break;
      const bytes = chunkBytes(chunk);
      chunks.push(bytes);
      unread -= typeof chunk === 'string' ? chunk.length : bytes.byteLength;
    } while (unread > 0);
    if (chunks.length === 0) return null;
    const owned = Buffer.alloc(chunks.reduce((total, bytes) => total + bytes.byteLength, 0));
    let offset = 0;
    for (const bytes of chunks) offset += bytes.copy(owned, offset);
    return owned;
  } finally {
    for (const bytes of chunks) bytes.fill(0);
  }
};

export const readBounded = (
  stream: Readable,
  limit: number,
  signal?: AbortSignal,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error('the read was abandoned'));
      return;
    }
    const owned = Buffer.alloc(limit);
    let total = 0;
    const take = (chunk: unknown): void => {
      const bytes = chunkBytes(chunk);
      total += bytes.copy(owned, total);
      bytes.fill(0);
      if (total >= limit) stream.destroy();
    };
    const abandon = (): void => {
      stopWatching();
      stream.off('data', take);
      stream.pause();
      owned.fill(0);
      reject(new Error('the read was abandoned'));
    };
    stream.on('data', take);
    const stopWatching = finished(stream, (error) => {
      stopping?.[Symbol.dispose]();
      stream.off('data', take);
      if (total >= limit) resolve(owned);
      else if (error === undefined || error === null) resolve(owned.subarray(0, total));
      else {
        owned.fill(0);
        reject(error);
      }
    });
    const stopping = signal === undefined ? undefined : addAbortListener(signal, abandon);
    stream.resume();
  });

const interruptByte = 0x03;
const endOfInputByte = 0x04;
const printableByte = (value: number): boolean => value >= 0x20 && value <= 0x7e;
const backspaceBytes = new Set([0x08, 0x7f]);

const dropLastUtf8Character = (bytes: number[]): void => {
  if (bytes.length === 0) return;
  let index = bytes.length - 1;
  while (index > 0 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
  }
  bytes.length = index;
};

const tooLongSecretMessage = 'invalid-secret: too-long';

export const cancelledSecretMessage = 'The secret input was cancelled.';

export const cancelledAnswerMessage = 'The answer was cancelled, so nothing was taken.';

export const stillArrivingMessage =
  'Typed input kept arriving at the prompt, so none of it was taken as the answer. A key may be held down. Run the command again and type the answer after the prompt appears.';

const unreadTerminalBytes = new WeakMap<Readable, Buffer>();

const openPromptCounts = new WeakMap<Readable, number>();

const pauseOnceNoReaderRemains = (stream: Readable): void => {
  process.nextTick(() => {
    if (
      !openPromptCounts.has(stream) &&
      stream.listenerCount('readable') === 0 &&
      stream.listenerCount('data') === 0
    ) {
      stream.pause();
    }
  });
};

export const answerCallerRequestLines = async (
  limit: number,
  answer: (line: string) => Promise<void>,
): Promise<void> => {
  const stream: Readable = process.stdin;
  if (stream instanceof ReadStream) return;
  let buffered = Buffer.alloc(0);
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      buffered = Buffer.concat([buffered, chunkBytes(chunk)]);
      for (let newline = buffered.indexOf(0x0a); newline !== -1; newline = buffered.indexOf(0x0a)) {
        const line = buffered.subarray(0, newline).toString('utf8');
        buffered = buffered.subarray(newline + 1);
        await answer(line);
      }
      if (buffered.byteLength > limit) return;
    }
  } finally {
    pauseOnceNoReaderRemains(stream);
  }
};

const keepUnread = (stream: Readable, bytes: Buffer, from: number): void => {
  if (from < bytes.byteLength) unreadTerminalBytes.set(stream, Buffer.from(bytes.subarray(from)));
  bytes.fill(0);
};

export type ProtectedLineResult =
  | { readonly kind: 'line'; readonly bytes: Buffer }
  | { readonly kind: 'ended'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'limit'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'still-arriving'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'cancelled' };

export type TerminalLine =
  | Exclude<ProtectedLineResult, { readonly kind: 'cancelled' }>
  | SettledRefusal;

const readEnded: ProtectedLineResult = { kind: 'ended', nothingUnread: nothingUnreadByTheRead };

export const inputEndedMessage = 'The terminal input ended before the answer was complete.';

export type OwnedChunk =
  | { readonly kind: 'chunk'; readonly bytes: Buffer }
  | { readonly kind: 'ended' }
  | { readonly kind: 'abandoned' };

export const readOwnedChunk = (input: {
  readonly stream: SecretInputStream;
  readonly signal: AbortSignal;
}): Promise<OwnedChunk> =>
  new Promise((resolve, reject) => {
    const { stream, signal } = input;
    let settled = false;
    let terminalEventObserved = false;
    let deferredCleanup: NodeJS.Immediate | undefined;
    let destructionCheck: NodeJS.Timeout | undefined;
    const releaseTerminalListeners = () => {
      if (deferredCleanup !== undefined) clearImmediate(deferredCleanup);
      if (destructionCheck !== undefined) clearTimeout(destructionCheck);
      deferredCleanup = undefined;
      destructionCheck = undefined;
      stream.off('close', onClosed);
      stream.off('error', onError);
    };
    const observeDestruction = () => {
      if (destructionCheck !== undefined || deferredCleanup !== undefined) return;
      if (!stream.closed && (!settled || stream.destroyed)) {
        destructionCheck = setTimeout(() => {
          destructionCheck = undefined;
          observeDestruction();
        }, 10);
        if (settled) destructionCheck.unref();
        return;
      }
      if (!settled) {
        onEnded();
        return;
      }
      deferredCleanup = setImmediate(releaseTerminalListeners);
    };
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      destructionCheck?.unref();
      stream.off('readable', onReadable);
      stream.off('end', onEnded);
      stopping[Symbol.dispose]();
      pauseOnceNoReaderRemains(stream);
      if (terminalEventObserved || (!stream.destroyed && stream.errored === null)) {
        releaseTerminalListeners();
      } else observeDestruction();
      finish();
    };
    const take = () => {
      if (settled) return;
      try {
        const bytes = readEveryBufferedByte(stream);
        if (bytes === null) {
          observeDestruction();
          return;
        }
        if (settled) {
          bytes.fill(0);
          return;
        }
        const failure = stream.errored;
        if (failure !== null) {
          bytes.fill(0);
          settle(() => reject(failure));
          return;
        }
        if (stream.destroyed) {
          bytes.fill(0);
          observeDestruction();
          return;
        }
        settle(() => resolve({ kind: 'chunk', bytes }));
      } catch (cause) {
        settle(() => reject(cause));
      }
    };
    const onReadable = () => {
      take();
    };
    const onEnded = () => {
      if (stream.destroyed && !stream.closed) {
        observeDestruction();
        return;
      }
      const failure = stream.errored;
      settle(() => (failure === null ? resolve({ kind: 'ended' }) : reject(failure)));
    };
    const onClosed = () => {
      terminalEventObserved = true;
      releaseTerminalListeners();
      onEnded();
    };
    const onError = (cause: unknown) => {
      terminalEventObserved = true;
      releaseTerminalListeners();
      settle(() => reject(cause));
    };
    const onAbort = () => settle(() => resolve({ kind: 'abandoned' }));
    stream.on('error', onError);
    stream.on('close', onClosed);
    stream.on('end', onEnded);
    stream.on('readable', onReadable);
    const stopping = addAbortListener(signal, onAbort);
    if (signal.aborted) {
      onAbort();
      return;
    }
    if (stream.errored !== null) {
      settle(() => reject(stream.errored));
      return;
    }
    if (stream.destroyed || stream.readableEnded) {
      onEnded();
      return;
    }
    take();
  });

export interface EchoLayout {
  readonly limit: number;
  readonly screen: WatchedScreen;
}

type TypedLine =
  | { readonly kind: 'hidden' }
  | ({ readonly kind: 'echoed'; readonly tooSmall: string } & EchoLayout);

type LineRuling = 'answered' | 'answer-not-shown' | 'terminal-too-small';

interface TypedKeys {
  readonly declines: (byte: number) => boolean;
  readonly cancelledMessage: string;
  readonly typed: (key: { readonly byte: number; readonly collected: number }) => void;
  readonly erased: (length: number) => void;
  readonly rulingOn: (length: number) => LineRuling;
  readonly shownAgain: () => void;
  readonly screen: WatchedScreen | undefined;
}

const endLine = (output: Writable): Effect.Effect<void> =>
  Effect.sync(() => {
    output.write('\n');
  });

const hiddenKeys: TypedKeys = {
  declines: (byte) => byte === interruptByte,
  cancelledMessage: cancelledSecretMessage,
  typed: () => undefined,
  erased: () => undefined,
  rulingOn: () => 'answered',
  shownAgain: () => undefined,
  screen: undefined,
};

const clearedRow = '\r\u001b[K';

const shownKeys = (
  output: Writable,
  place: EchoLayout & { readonly prompt: string },
): TypedKeys => {
  const promptRow = place.prompt.slice(place.prompt.lastIndexOf('\n') + 1);
  const { screen } = place;
  const cursorRow = (): string =>
    promptRow.slice(promptRow.length - (promptRow.length % screen.laidOutWidth()));
  const redrawable = (): boolean =>
    screen.currentWidth() === screen.laidOutWidth() &&
    cursorRow().length + place.limit < screen.laidOutWidth();
  let shown = '';
  let unerasable = false;
  return {
    declines: (byte) => byte === interruptByte || byte === endOfInputByte,
    cancelledMessage: cancelledAnswerMessage,
    typed: ({ byte, collected }) => {
      if (
        !unerasable &&
        printableByte(byte) &&
        shown.length === collected - 1 &&
        shown.length < place.limit
      ) {
        shown += String.fromCharCode(byte);
        output.write(String.fromCharCode(byte));
      }
    },
    erased: (length) => {
      if (unerasable || shown.length <= length) return;
      if (!redrawable()) {
        unerasable = true;
        return;
      }
      shown = shown.slice(0, length);
      output.write(`${clearedRow}${cursorRow()}${shown}`);
    },
    rulingOn: (length) => {
      if (screen.standing() === 'unreadable') return 'terminal-too-small';
      return !unerasable && shown.length === length ? 'answered' : 'answer-not-shown';
    },
    shownAgain: () => {
      shown = '';
      unerasable = false;
    },
    screen,
  };
};

const typedKeys = (typed: TypedLine, output: Writable, prompt: string): TypedKeys =>
  typed.kind === 'hidden' ? hiddenKeys : shownKeys(output, { ...typed, prompt });

const returnByte = 0x0d;
const lineEndBytes = new Set([0x0a, returnByte]);

const keyPressed = (key: number): OwnedChunk => ({ kind: 'chunk', bytes: Buffer.of(key) });

interface LineWatch {
  readonly waiting: AbortSignal;
  readonly interrupted: AbortSignal;
  readonly lineEnded: () => void;
  readonly typingDropped: () => void;
}

const untimed = {
  lineEnded: (): void => undefined,
  typingDropped: (): void => undefined,
};

type PastLimitEnding =
  | { readonly kind: 'declined' }
  | { readonly kind: 'line-end'; readonly interrupted: boolean }
  | { readonly kind: 'unended' };

const pastLimitEnding = (
  bytes: Buffer,
  from: number,
  declines: (byte: number) => boolean,
): PastLimitEnding => {
  for (let index = from; index < bytes.byteLength; index += 1) {
    const value = bytes[index]!;
    if (declines(value)) return { kind: 'declined' };
    if (lineEndBytes.has(value)) {
      return { kind: 'line-end', interrupted: bytes.includes(interruptByte, index + 1) };
    }
  }
  return { kind: 'unended' };
};

type PastLimitRead = 'limit' | 'still-arriving' | 'cancelled';

const pastLimitAfterLineEnd = (drained: DrainedTerminal | 'abandoned'): PastLimitRead => {
  if (drained === 'abandoned') return 'cancelled';
  switch (drained.kind) {
    case 'settled':
      return 'limit';
    case 'still-arriving':
      return 'still-arriving';
    case 'interrupted':
      return 'cancelled';
  }
};

const pastLimitLine = (past: PastLimitRead): ProtectedLineResult =>
  past === 'cancelled'
    ? { kind: 'cancelled' }
    : { kind: past, nothingUnread: nothingUnreadByTheRead };

const discardedUntilQuiet = (
  wait: DiscardWait,
  interrupted: AbortSignal,
): Promise<DrainedTerminal | 'abandoned'> =>
  new Promise((resolve) => {
    if (interrupted.aborted) {
      resolve('abandoned');
      return;
    }
    const abandon = (): void => {
      stop();
      resolve('abandoned');
    };
    const settled = (drained: DrainedTerminal): void => {
      stopping[Symbol.dispose]();
      resolve(drained);
    };
    const stop = wait(settled);
    const stopping = addAbortListener(interrupted, abandon);
  });

type TypedChunk =
  | OwnedChunk
  | { readonly kind: 'typing-dropped' }
  | { readonly kind: 'still-arriving'; readonly nothingUnread: NothingRead };

interface TypedInput {
  readonly next: () => Promise<TypedChunk>;
  readonly lineStands: (typedAfter: Buffer) => Promise<boolean>;
}

const typedInput = (input: {
  readonly stream: SecretInputStream;
  readonly watch: LineWatch;
  readonly keys: Pick<TypedKeys, 'declines' | 'screen'>;
}): TypedInput => {
  const { stream } = input;
  const { waiting, typingDropped } = input.watch;
  const { declines, screen } = input.keys;
  const typedUntil = (stopped: AbortSignal): Promise<OwnedChunk> =>
    readOwnedChunk({ stream, signal: stopped });
  if (screen === undefined) {
    return {
      next: () => typedUntil(waiting),
      lineStands: () => Promise.resolve(true),
    };
  }
  const question = askedQuestion(stream);
  const dropped = { declined: false, lineEnded: false };
  const refusedUnread = (): boolean => dropped.lineEnded && screen.unreadable.aborted;
  const drop = (bytes: Buffer): DiscardDeadline | undefined => {
    dropped.declined ||= bytes.some(declines);
    dropped.lineEnded ||= bytes.some((byte) => lineEndBytes.has(byte));
    if (dropped.declined) return question.ends();
    if (refusedUnread()) question.ends();
    return undefined;
  };
  const shownAgain = async (): Promise<TypedChunk> => {
    let changes: number;
    do {
      changes = screen.changes();
      const drained = await discardedUntilQuiet(question.whileOpen(drop), waiting);
      if (drained === 'abandoned') return { kind: 'abandoned' };
      if (dropped.declined) return keyPressed(interruptByte);
      if (drained.kind !== 'settled') {
        return { kind: 'still-arriving', nothingUnread: drained.nothingUnread };
      }
    } while (changes !== screen.changes() && !refusedUnread());
    typingDropped();
    if (waiting.aborted) return { kind: 'abandoned' };
    screen.showAgain();
    await Effect.runPromise(loopTurn);
    zeroedBuffered(stream, drop);
    if (dropped.declined) return keyPressed(interruptByte);
    if (refusedUnread()) return keyPressed(returnByte);
    dropped.lineEnded = false;
    return { kind: 'typing-dropped' };
  };
  const askedAgain = (): Promise<TypedChunk> => {
    const refusing = addAbortListener(screen.unreadable, () => {
      if (refusedUnread()) question.ends();
    });
    return shownAgain().finally(() => refusing[Symbol.dispose]());
  };
  return {
    next: async () => {
      while (screen.standing() !== 'changed') {
        const changed = new AbortController();
        const stopListening = screen.onChange(() => changed.abort());
        const chunk = await typedUntil(AbortSignal.any([waiting, changed.signal])).finally(
          stopListening,
        );
        if (chunk.kind !== 'abandoned' || waiting.aborted) return chunk;
      }
      return askedAgain();
    },
    lineStands: async (typedAfter) => {
      await Effect.runPromise(loopTurn);
      screen.remeasure();
      if (screen.standing() !== 'changed') return true;
      dropped.lineEnded = true;
      drop(typedAfter);
      return false;
    },
  };
};

const discardedPastLimit = async (input: {
  readonly stream: SecretInputStream;
  readonly bytes: Buffer;
  readonly from: number;
  readonly watch: LineWatch;
  readonly declines: (byte: number) => boolean;
}): Promise<PastLimitRead> => {
  let { bytes, from } = input;
  for (;;) {
    const ending = pastLimitEnding(bytes, from, input.declines);
    bytes.fill(0);
    switch (ending.kind) {
      case 'declined':
        return 'cancelled';
      case 'line-end':
        input.watch.lineEnded();
        return pastLimitAfterLineEnd(
          await discardedUntilQuiet(
            askedQuestion(input.stream).afterTheEnd({ seenInterrupt: ending.interrupted }),
            input.watch.interrupted,
          ),
        );
      case 'unended':
        break;
    }
    const next = await readOwnedChunk({ stream: input.stream, signal: input.watch.waiting });
    if (next.kind === 'abandoned') return 'cancelled';
    if (next.kind === 'ended') return 'limit';
    bytes = next.bytes;
    from = 0;
  }
};

const scanProtectedLine = async (
  stream: SecretInputStream,
  limit: number,
  watch: LineWatch,
  echo: TypedKeys,
): Promise<ProtectedLineResult> => {
  const collected: number[] = [];
  const input = typedInput({ stream, watch, keys: echo });
  let bytes = unreadTerminalBytes.get(stream) ?? Buffer.alloc(0);
  unreadTerminalBytes.delete(stream);
  try {
    for (;;) {
      for (let index = 0; index < bytes.byteLength; index += 1) {
        const value = bytes[index]!;
        if (echo.declines(value)) {
          bytes.fill(0);
          collected.fill(0);
          return { kind: 'cancelled' };
        }
        if (lineEndBytes.has(value)) {
          if (!(await input.lineStands(bytes.subarray(index + 1)))) break;
          watch.lineEnded();
          keepUnread(stream, bytes, index + 1);
          const line = Buffer.from(collected);
          collected.fill(0);
          return { kind: 'line', bytes: line };
        }
        if (backspaceBytes.has(value)) {
          dropLastUtf8Character(collected);
          echo.erased(collected.length);
          continue;
        }
        collected.push(value);
        echo.typed({ byte: value, collected: collected.length });
        if (collected.length >= limit) {
          collected.fill(0);
          const past = await discardedPastLimit({
            stream,
            bytes,
            from: index + 1,
            watch,
            declines: echo.declines,
          });
          return pastLimitLine(past);
        }
      }
      bytes.fill(0);
      const next = await input.next();
      switch (next.kind) {
        case 'chunk':
          bytes = next.bytes;
          break;
        case 'typing-dropped':
          collected.fill(0);
          collected.length = 0;
          echo.shownAgain();
          bytes = Buffer.alloc(0);
          break;
        case 'abandoned':
          collected.fill(0);
          return { kind: 'cancelled' };
        case 'still-arriving':
          collected.fill(0);
          return next;
        case 'ended':
          collected.fill(0);
          return readEnded;
      }
    }
  } catch (cause) {
    bytes.fill(0);
    collected.fill(0);
    throw cause;
  }
};

const questionLine = async (
  ...scan: Parameters<typeof scanProtectedLine>
): Promise<ProtectedLineResult> => {
  const question = newQuestion(scan[0]);
  const scanned = await scanProtectedLine(...scan);
  if ('nothingUnread' in scanned) question.closes();
  return scanned;
};

export const readProtectedLine = (
  stream: SecretInputStream,
  limit: number,
  interrupted: AbortSignal,
  echo: TypedKeys = hiddenKeys,
): Promise<ProtectedLineResult> =>
  questionLine(stream, limit, { waiting: interrupted, interrupted, ...untimed }, echo);

export const readOwnedProtectedLine = (input: {
  readonly stream: SecretInputStream;
  readonly limit: number;
  readonly signal: AbortSignal;
}): Promise<ProtectedLineResult> =>
  questionLine(
    input.stream,
    input.limit,
    { waiting: input.signal, interrupted: input.signal, ...untimed },
    hiddenKeys,
  );

export const discardUnreadTerminalBytes = (stream: SecretInputStream): void => {
  unreadTerminalBytes.get(stream)?.fill(0);
  unreadTerminalBytes.delete(stream);
};

const unreadableSecretMessage =
  'The secret could not be read. Pass the secret on stdin or with --secret-fd.';

export interface TerminalRefusals {
  readonly unavailable: string;
  readonly unreadable: string;
}

const secretOptionRefusals: TerminalRefusals = {
  unavailable: 'A protected terminal is required. Pass the secret on stdin or with --secret-fd.',
  unreadable: unreadableSecretMessage,
};

export interface InputRefusals {
  readonly descriptorUnreadable: string;
  readonly stdinUnreadable: string;
}

const secretInputRefusals: InputRefusals = {
  descriptorUnreadable: unreadableSecretDescriptorMessage,
  stdinUnreadable: unreadableSecretMessage,
};

export interface TerminalWait {
  readonly milliseconds: number;
  readonly message: string;
}

const typingPauseAfterTheWaitMilliseconds = 1000;
const typingAfterTheWaitLimitMilliseconds = 30_000;

const readWaitedLine = async (
  stream: Readable,
  limit: number,
  echo: TypedKeys,
  wait: TerminalWait,
  interrupted: AbortSignal,
): Promise<ScannedLine> => {
  const controller = new AbortController();
  let waitRanOut = false;
  let typed = false;
  let pause: NodeJS.Timeout | undefined;
  let typingLimit: NodeJS.Timeout | undefined;
  const abort = (): void => controller.abort();
  const pauseAgain = (): void => {
    clearTimeout(pause);
    pause = setTimeout(abort, typingPauseAfterTheWaitMilliseconds);
  };
  const keyArrived = (): void => {
    typed = true;
    if (waitRanOut) pauseAgain();
  };
  const timer = setTimeout(() => {
    waitRanOut = true;
    if (!typed) {
      abort();
      return;
    }
    pauseAgain();
    typingLimit = setTimeout(abort, typingAfterTheWaitLimitMilliseconds);
  }, wait.milliseconds);
  stream.on('readable', keyArrived);
  const stopping = addAbortListener(interrupted, abort);
  try {
    const scanned = await questionLine(
      stream,
      limit,
      {
        waiting: controller.signal,
        interrupted,
        lineEnded: () => {
          if (!waitRanOut) clearTimeout(timer);
        },
        typingDropped: () => {
          typed = false;
          if (waitRanOut) abort();
        },
      },
      echo,
    );
    if (!waitRanOut) return scanned;
    switch (scanned.kind) {
      case 'line':
        scanned.bytes.fill(0);
        return { kind: 'timed-out', message: wait.message };
      case 'cancelled':
        return controller.signal.aborted && !interrupted.aborted
          ? { kind: 'timed-out', message: wait.message }
          : scanned;
      case 'ended':
      case 'limit':
      case 'still-arriving':
        return scanned;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(pause);
    clearTimeout(typingLimit);
    stream.off('readable', keyArrived);
    pauseOnceNoReaderRemains(stream);
    stopping[Symbol.dispose]();
  }
};

export const unshownAnswerMessage =
  'Stendar did not show every character you typed, so it did not take the answer. Type only the answer shown in the prompt.';

type ScannedLine =
  | ProtectedLineResult
  | { readonly kind: 'timed-out'; readonly message: string }
  | { readonly kind: 'unreadable' };

const wipeLine = (line: ScannedLine): void => {
  if (line.kind === 'line') line.bytes.fill(0);
};

const scannedTerminalLine = (input: {
  readonly stream: Readable;
  readonly limit: number;
  readonly echo: TypedKeys;
  readonly wait: TerminalWait | undefined;
}): Effect.Effect<ScannedLine> =>
  Effect.callback<ScannedLine>((resume) => {
    const interrupted = new AbortController();
    const read = (
      input.wait === undefined
        ? readProtectedLine(input.stream, input.limit, interrupted.signal, input.echo)
        : readWaitedLine(input.stream, input.limit, input.echo, input.wait, interrupted.signal)
    ).catch((): ScannedLine => ({ kind: 'unreadable' }));
    void read.then((line) => resume(Effect.succeed(line)));
    return Effect.callback<void>((settled) => {
      interrupted.abort();
      void read.then((late) => {
        wipeLine(late);
        settled(Effect.void);
      });
    });
  });

const settledTerminalLine = (
  line: ScannedLine,
  input: {
    readonly echo: TypedKeys;
    readonly held: ProtectedTerminalMode;
    readonly unreadableMessage: string;
    readonly tooSmallMessage: string;
  },
): Effect.Effect<TerminalLine> => {
  const refused = (message: string): Effect.Effect<SettledRefusal> =>
    input.held.refused({ refused: message, cancelled: input.echo.cancelledMessage });
  switch (line.kind) {
    case 'cancelled':
      return input.held.cancelled(input.echo.cancelledMessage);
    case 'timed-out':
      return refused(line.message);
    case 'unreadable':
      return refused(input.unreadableMessage);
    case 'line': {
      const ruling = input.echo.rulingOn(line.bytes.byteLength);
      if (ruling === 'answered') return Effect.succeed(line);
      line.bytes.fill(0);
      return refused(
        ruling === 'terminal-too-small' ? input.tooSmallMessage : unshownAnswerMessage,
      );
    }
    case 'ended':
    case 'limit':
    case 'still-arriving':
      return Effect.succeed(line);
  }
};

const readTerminalLine = (input: {
  readonly stream: Readable;
  readonly output: Writable;
  readonly prompt: string;
  readonly limit: number;
  readonly shownAs: TypedLine;
  readonly wait: TerminalWait | undefined;
  readonly unreadableMessage: string;
  readonly held: ProtectedTerminalMode;
}): Effect.Effect<TerminalLine> =>
  Effect.suspend(() => {
    const echo = typedKeys(input.shownAs, input.output, input.prompt);
    return Effect.flatMap(scannedTerminalLine({ ...input, echo }), (line) =>
      settledTerminalLine(line, {
        echo,
        held: input.held,
        unreadableMessage: input.unreadableMessage,
        tooSmallMessage:
          input.shownAs.kind === 'echoed' ? input.shownAs.tooSmall : input.unreadableMessage,
      }),
    );
  });

const readBuffer = (read: () => Promise<Buffer>): Effect.Effect<Buffer | 'unreadable'> =>
  Effect.matchEffect(
    Effect.tryPromise({
      try: read,
      catch: (): 'unreadable' => 'unreadable',
    }),
    {
      onFailure: (failure) => Effect.succeed(failure),
      onSuccess: (buffer) => Effect.succeed(buffer),
    },
  );

export const wipedOnFailure =
  (held: { readonly wipe: () => void }) =>
  <A>(next: Effect.Effect<A>): Effect.Effect<A> =>
    next.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (exit._tag === 'Failure') held.wipe();
        }),
      ),
    );

export const rawTerminalAvailable = (stream: SecretInputStream): boolean =>
  typeof stream.setRawMode === 'function';

export const processSecretInput = (): SecretInputStream => {
  const stream = process.stdin;
  if (stream.isTTY === true && typeof stream.setRawMode !== 'function') {
    throw new TypeError('stdin cannot disable echo');
  }
  return stream as SecretInputStream;
};

export const processStdinIsTerminal = (): boolean => process.stdin.isTTY === true;

export interface ControllingTerminal {
  readonly input: SecretInputStream;
  readonly output: Writable;
  readonly release: () => void;
}

export type OpenControllingTerminal = () => ControllingTerminal | undefined;

const controllingTerminalPath = '/dev/tty';

const openTerminalDescriptor = (flags: number): number | undefined => {
  try {
    return openSync(controllingTerminalPath, flags);
  } catch {
    return undefined;
  }
};

export const openControllingTerminal: OpenControllingTerminal = () => {
  const readable = openTerminalDescriptor(constants.O_RDONLY);
  if (readable === undefined) return undefined;
  const writable = openTerminalDescriptor(constants.O_WRONLY);
  if (writable === undefined) {
    closeSync(readable);
    return undefined;
  }
  let input: ReadStream;
  try {
    input = new ReadStream(readable);
  } catch {
    closeSync(readable);
    closeSync(writable);
    return undefined;
  }
  let output: WriteStream;
  try {
    output = new WriteStream(writable);
  } catch {
    input.destroy();
    closeSync(writable);
    return undefined;
  }
  return {
    input,
    output,
    release: () => {
      input.destroy();
      output.destroy();
    },
  };
};

const terminalModeSwitched = (stream: SecretInputStream, raw: boolean): boolean => {
  if (!rawTerminalAvailable(stream)) return false;
  try {
    stream.setRawMode?.(raw);
  } catch {
    return false;
  }
  return stream.isRaw === raw;
};

const whileTerminalPromptOpen = <A>(stream: Readable, use: Effect.Effect<A>): Effect.Effect<A> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      openPromptCounts.set(stream, (openPromptCounts.get(stream) ?? 0) + 1);
    }),
    () => use,
    () =>
      Effect.sync(() => {
        const open = (openPromptCounts.get(stream) ?? 0) - 1;
        if (open > 0) openPromptCounts.set(stream, open);
        else openPromptCounts.delete(stream);
        pauseOnceNoReaderRemains(stream);
      }),
  );

export interface SettledAfterTheRead {
  readonly drained: DrainedTerminal['kind'];
  readonly refusal: SettledRefusal;
}

class ProtectedTerminalMode {
  readonly #stream: SecretInputStream;
  #spent = false;

  constructor(stream: SecretInputStream) {
    this.#stream = stream;
  }

  spend(): void {
    this.#spent = true;
  }

  #waited(wait: () => DiscardWait): Effect.Effect<DrainedTerminal> {
    return Effect.suspend(() => {
      if (this.#spent) {
        return Effect.die(new Error('A protected terminal mode was used after its release.'));
      }
      discardUnreadTerminalBytes(this.#stream);
      return zeroedUntilQuiet(wait());
    });
  }

  #drainedAfterTheRead(): Effect.Effect<DrainedTerminal> {
    return Effect.suspend(() => {
      const question = questionToRefuse(this.#stream);
      return Effect.tap(
        this.#waited(() => question.afterTheEnd({ seenInterrupt: false })),
        () => Effect.sync(() => question.closes()),
      );
    });
  }

  drained(): Effect.Effect<DrainedTerminal> {
    return this.#waited(() => newQuestion(this.#stream).beforeThePrompt());
  }

  refusedAfterTheRead(text: RefusedAnswerText): Effect.Effect<SettledAfterTheRead> {
    return Effect.map(this.#drainedAfterTheRead(), (drained) => ({
      drained: drained.kind,
      refusal: new SettledRefusal('drained', refusedAnswerText(drained, text)),
    }));
  }

  refused(text: RefusedAnswerText): Effect.Effect<SettledRefusal> {
    return Effect.map(this.refusedAfterTheRead(text), (settled) => settled.refusal);
  }

  cancelled(message: string): Effect.Effect<SettledRefusal> {
    return Effect.map(this.#drainedAfterTheRead(), () => new SettledRefusal('drained', message));
  }
}

export type { ProtectedTerminalMode };

const inRawModeUntilTermination = <A>(input: {
  readonly stream: SecretInputStream;
  readonly restore: 'required' | 'checked';
  readonly use: (held: ProtectedTerminalMode | undefined) => Effect.Effect<A>;
  readonly settled: (exit: Exit.Exit<A>) => void;
}): Effect.Effect<A> =>
  Effect.suspend(() => {
    const { stream } = input;
    const prior = stream.isRaw === true;
    return exitingOnTermination(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          if (!terminalModeSwitched(stream, true)) return undefined;
          terminalsHeld.add(stream);
          return new ProtectedTerminalMode(stream);
        }),
        input.use,
        (held) =>
          Effect.sync(() => {
            held?.spend();
            if (held !== undefined && input.restore === 'required') stream.setRawMode?.(prior);
            else terminalModeSwitched(stream, prior);
          }),
      ).pipe(Effect.onExit((exit) => Effect.sync(() => input.settled(exit)))),
    );
  });

type UnsettledDrain = 'interrupted' | 'still-arriving';

type TypedAheadTreatment = 'keep' | 'discard';

class TypedAheadRuling {
  readonly #treatment: TypedAheadTreatment;

  constructor(treatment: TypedAheadTreatment) {
    this.#treatment = treatment;
  }

  get treatment(): TypedAheadTreatment {
    return this.#treatment;
  }
}

export type { TypedAheadRuling };

export const typedAheadRuling = (treatment: TypedAheadTreatment): TypedAheadRuling =>
  new TypedAheadRuling(treatment);

type TypedAhead<B> =
  | { readonly kind: 'keep' }
  | { readonly kind: 'discard'; readonly refused: (drained: UnsettledDrained) => B };

interface PromptedRead<A> {
  readonly kind: 'read' | 'interrupted-before-prompt';
  readonly value: A;
}

const loopTurn = Effect.callback<void>((resume) => {
  const turn = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(turn));
});

const zeroedBuffered = (
  stream: Readable,
  dropping: (bytes: Buffer) => unknown = () => undefined,
): 'settled' | 'interrupted' => {
  discardUnreadTerminalBytes(stream);
  let interrupted = false;
  for (
    let bytes = readEveryBufferedByte(stream);
    bytes !== null;
    bytes = readEveryBufferedByte(stream)
  ) {
    if (bytes.includes(interruptByte)) interrupted = true;
    dropping(bytes);
    bytes.fill(0);
  }
  return interrupted ? 'interrupted' : 'settled';
};

interface ShownPrompt {
  readonly output: Writable;
  readonly prompt: string;
  readonly typedAheadShown: boolean;
}

const afterPrompt = <C>(shown: ShownPrompt, rest: Effect.Effect<C>): Effect.Effect<C> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.andThen(
      Effect.sync(() => {
        if (shown.typedAheadShown) shown.output.write(clearedRow);
        shown.output.write(shown.prompt);
      }),
      restore(rest).pipe(Effect.ensuring(endLine(shown.output))),
    ),
  );

const promptedRead = <A, B>(input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly typedAhead: TypedAhead<B>;
  readonly read: Effect.Effect<A>;
}): Effect.Effect<PromptedRead<A | B>> => {
  const read = Effect.map(input.read, (value): PromptedRead<A | B> => ({ kind: 'read', value }));
  const { typedAhead } = input;
  if (typedAhead.kind === 'keep') return afterPrompt({ ...input, typedAheadShown: false }, read);
  const refused = (drained: UnsettledDrained): PromptedRead<A | B> => ({
    kind: 'interrupted-before-prompt',
    value: typedAhead.refused(drained),
  });
  discardUnreadTerminalBytes(input.stream);
  return Effect.flatMap(zeroedUntilQuiet(newQuestion(input.stream).beforeThePrompt()), (drained) =>
    drained.kind === 'settled'
      ? afterPrompt(
          { ...input, typedAheadShown: drained.typedAheadShown },
          Effect.andThen(
            loopTurn,
            Effect.suspend(() =>
              zeroedBuffered(input.stream) === 'settled'
                ? read
                : Effect.map(drainedAfterInterrupt(input.stream), refused),
            ),
          ),
        )
      : Effect.succeed(refused(drained)),
  );
};

const protectedTerminalPrompt = <A, B>(input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly refusal: B;
  readonly typedAhead: TypedAhead<B>;
  readonly read: (held: ProtectedTerminalMode) => Effect.Effect<A>;
  readonly discard: (read: A) => void;
}): Effect.Effect<A | B> =>
  Effect.suspend(() => {
    const { stream, read: readAnswer } = input;
    let completed: { readonly read: A } | undefined;
    return whileTerminalPromptOpen(
      stream,
      inRawModeUntilTermination({
        stream,
        restore: 'required',
        use: (held): Effect.Effect<PromptedRead<A | B>> =>
          held === undefined
            ? Effect.succeed({ kind: 'read', value: input.refusal })
            : promptedRead({
                ...input,
                read: Effect.tap(readAnswer(held), (read) =>
                  Effect.sync(() => {
                    completed = { read };
                  }),
                ),
              }),
        settled: (exit) => {
          if (exit._tag !== 'Failure') return;
          discardUnreadTerminalBytes(stream);
          if (completed !== undefined) input.discard(completed.read);
        },
      }),
    ).pipe(
      Effect.map((prompted): A | B => {
        if (prompted.kind === 'interrupted-before-prompt') stream.destroy();
        return prompted.value;
      }),
    );
  });

export type EchoedAnswer =
  | { readonly kind: 'answered'; readonly answer: string }
  | { readonly kind: 'terminal-too-small' }
  | {
      readonly kind: 'declined' | 'answer-not-shown' | 'input-still-arriving' | 'unreadable';
      readonly nothingUnread: NothingRead;
    };

type EchoedRefusal = Extract<EchoedAnswer, { readonly nothingUnread: NothingRead }>['kind'];

const echoedRefusal = (kind: EchoedRefusal): EchoedAnswer => ({
  kind,
  nothingUnread: nothingUnreadByTheRead,
});

export const echoedRefusalWithNothingUnread = (input: {
  readonly kind: EchoedRefusal;
  readonly nothingUnread: NothingRead;
}): EchoedAnswer => ({ kind: input.kind, nothingUnread: input.nothingUnread });

const echoedPastLimit = (past: PastLimitRead): EchoedAnswer => {
  switch (past) {
    case 'limit':
      return echoedRefusal('answer-not-shown');
    case 'still-arriving':
      return echoedRefusal('input-still-arriving');
    case 'cancelled':
      return echoedRefusal('declined');
  }
};

const echoedLine = (input: {
  readonly stream: Readable;
  readonly output: Writable;
  readonly prompt: string;
  readonly echo: EchoLayout;
  readonly byteLimit: number;
}): Effect.Effect<EchoedAnswer> =>
  Effect.callback<EchoedAnswer>((resume) => {
    const controller = new AbortController();
    const watch: LineWatch = {
      waiting: controller.signal,
      interrupted: controller.signal,
      ...untimed,
    };
    const question = newQuestion(input.stream);
    const collected: number[] = [];
    const echo = shownKeys(input.output, { ...input.echo, prompt: input.prompt });
    const finished = async (seenInterrupt: boolean): Promise<EchoedAnswer> => {
      const ruling = echo.rulingOn(collected.length);
      if (ruling === 'answered') {
        const answer = Buffer.from(collected).toString('utf8').trim();
        collected.fill(0);
        return { kind: 'answered', answer };
      }
      collected.fill(0);
      if (ruling === 'terminal-too-small') return { kind: ruling };
      return echoedPastLimit(
        pastLimitAfterLineEnd(
          await discardedUntilQuiet(question.afterTheEnd({ seenInterrupt }), controller.signal),
        ),
      );
    };
    const declinedAtTheKey = async (): Promise<EchoedAnswer> =>
      echoedPastLimit(
        pastLimitAfterLineEnd(
          await discardedUntilQuiet(
            question.afterTheEnd({ seenInterrupt: true }),
            controller.signal,
          ),
        ),
      );
    const typed = typedInput({ stream: input.stream, watch, keys: echo });
    const read = (async (): Promise<EchoedAnswer> => {
      for (;;) {
        const next = await typed.next();
        if (next.kind === 'typing-dropped') {
          collected.fill(0);
          collected.length = 0;
          echo.shownAgain();
          continue;
        }
        if (next.kind !== 'chunk') {
          collected.fill(0);
          return echoedRefusal(
            next.kind === 'still-arriving' ? 'input-still-arriving' : 'declined',
          );
        }
        const { bytes } = next;
        for (let index = 0; index < bytes.byteLength; index += 1) {
          const value = bytes[index]!;
          if (echo.declines(value)) {
            bytes.fill(0);
            collected.fill(0);
            return declinedAtTheKey();
          }
          if (lineEndBytes.has(value)) {
            const interrupted = bytes.includes(interruptByte, index + 1);
            if (!(await typed.lineStands(bytes.subarray(index + 1)))) break;
            bytes.fill(0);
            return finished(interrupted);
          }
          if (backspaceBytes.has(value)) {
            dropLastUtf8Character(collected);
            echo.erased(collected.length);
            continue;
          }
          if (collected.length >= input.byteLimit) {
            collected.fill(0);
            const past = await discardedPastLimit({
              stream: input.stream,
              bytes,
              from: index,
              watch,
              declines: echo.declines,
            });
            return past === 'cancelled' ? declinedAtTheKey() : echoedPastLimit(past);
          }
          collected.push(value);
          echo.typed({ byte: value, collected: collected.length });
        }
        bytes.fill(0);
      }
    })().catch((): EchoedAnswer => {
      collected.fill(0);
      return echoedRefusal('unreadable');
    });
    void read.then((answer) => {
      if ('nothingUnread' in answer) question.closes();
      resume(Effect.succeed(answer));
    });
    return Effect.callback<void>((settled) => {
      controller.abort();
      void read.then(() => settled(Effect.void));
    });
  });

export const inRawTerminalMode = <A>(
  stream: SecretInputStream,
  unavailable: (nothingUnread: NothingRead) => Effect.Effect<A>,
  use: (held: ProtectedTerminalMode) => Effect.Effect<A>,
): Effect.Effect<A> =>
  Effect.suspend(() => {
    const prior = stream.isRaw === true;
    const withoutRawMode = Effect.suspend(() => unavailable(nothingUnreadWithoutRawMode));
    return whileTerminalPromptOpen(
      stream,
      inRawModeUntilTermination({
        stream,
        restore: 'checked',
        use: (held) => (held === undefined ? withoutRawMode : use(held)),
        settled: () => undefined,
      }),
    ).pipe(
      Effect.flatMap((result) =>
        (stream.isRaw === true) === prior
          ? Effect.succeed(result)
          : Effect.flatMap(quietAfterTheRead(stream), unavailable),
      ),
    );
  });

export interface RefusedAnswerText {
  readonly refused: string;
  readonly cancelled: string;
}

const refusedAnswerText = (drained: DrainedTerminal, text: RefusedAnswerText): string => {
  switch (drained.kind) {
    case 'settled':
      return text.refused;
    case 'still-arriving':
      return stillArrivingMessage;
    case 'interrupted':
      return text.cancelled;
  }
};

export const refusalAfterAnyProtectedRead = (input: {
  readonly stream: SecretInputStream;
  readonly text: RefusedAnswerText;
}): Effect.Effect<SettledRefusal> =>
  Effect.suspend(() =>
    terminalsHeld.has(input.stream)
      ? refusalAfterProtectedRead(input)
      : Effect.succeed(
          new SettledRefusal(new NothingRead('no-protected-read'), input.text.refused),
        ),
  );

export const refusalAfterProtectedRead = (input: {
  readonly stream: SecretInputStream;
  readonly text: RefusedAnswerText;
}): Effect.Effect<SettledRefusal> =>
  inRawTerminalMode<SettledRefusal>(
    input.stream,
    (nothingUnread) =>
      Effect.succeed(refusedWithNothingUnread({ nothingUnread, message: input.text.refused })),
    (held) => held.refused(input.text),
  );

export const echoedAnswerAfterPrompt = (input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly typedAheadShown: boolean;
  readonly echo: EchoLayout;
  readonly byteLimit: number;
}): Effect.Effect<EchoedAnswer> =>
  afterPrompt(
    input,
    Effect.andThen(
      loopTurn,
      Effect.suspend(() =>
        zeroedBuffered(input.stream) === 'settled'
          ? echoedLine(input)
          : Effect.map(drainedAfterInterrupt(input.stream), (drained): EchoedAnswer => {
              input.stream.destroy();
              return echoedRefusalWithNothingUnread({
                kind: 'declined',
                nothingUnread: drained.nothingUnread,
              });
            }),
      ),
    ),
  );

const typedAheadRefusedWith = (
  treatment: TypedAheadTreatment,
  cancelledMessage: string,
): TypedAhead<SettledRefusal> =>
  treatment === 'keep'
    ? { kind: 'keep' }
    : {
        kind: 'discard',
        refused: (drained) =>
          refusedWithNothingUnread({
            nothingUnread: drained.nothingUnread,
            message: drained.kind === 'still-arriving' ? stillArrivingMessage : cancelledMessage,
          }),
      };

export const withProtectedTerminalPrompt = <A>(input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly refusal: SettledRefusal;
  readonly typedAhead: TypedAheadRuling;
  readonly read: (held: ProtectedTerminalMode) => Effect.Effect<A>;
  readonly discard: (read: A) => void;
}): Effect.Effect<A | SettledRefusal> =>
  protectedTerminalPrompt({
    ...input,
    typedAhead: typedAheadRefusedWith(input.typedAhead.treatment, hiddenKeys.cancelledMessage),
  });

const rawTerminalLine = (input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly shownAs: TypedLine;
  readonly limit: number;
  readonly wait: TerminalWait | undefined;
  readonly refusals: TerminalRefusals;
  readonly typedAhead: TypedAheadTreatment;
}): Effect.Effect<TerminalLine> =>
  protectedTerminalPrompt({
    stream: input.stream,
    output: input.output,
    prompt: input.prompt,
    refusal: refusedWithoutRawMode(input.refusals.unavailable),
    typedAhead: typedAheadRefusedWith(
      input.typedAhead,
      typedKeys(input.shownAs, input.output, input.prompt).cancelledMessage,
    ),
    read: (held) =>
      readTerminalLine({
        stream: input.stream,
        output: input.output,
        prompt: input.prompt,
        limit: input.limit,
        shownAs: input.shownAs,
        wait: input.wait,
        unreadableMessage: input.refusals.unreadable,
        held,
      }),
    discard: (read) => {
      if (read.kind === 'line') read.bytes.fill(0);
    },
  });

const leastTerminalQuietMilliseconds = 50;
const terminalSettleLimitMilliseconds = 1000;
let terminalQuietMilliseconds = leastTerminalQuietMilliseconds;

export const widenTerminalQuietWindow = (milliseconds: number): void => {
  if (!Number.isFinite(milliseconds)) throw new RangeError('the quiet window must be finite');
  terminalQuietMilliseconds = Math.min(
    Math.max(milliseconds, leastTerminalQuietMilliseconds),
    terminalSettleLimitMilliseconds / 2,
  );
};

export type DrainedTerminal =
  | {
      readonly kind: 'settled';
      readonly typedAheadShown: boolean;
      readonly nothingUnread: NothingRead;
    }
  | UnsettledDrained;

interface UnsettledDrained {
  readonly kind: UnsettledDrain;
  readonly nothingUnread: NothingRead;
}

class DiscardDeadline {
  readonly #passed = new AbortController();
  readonly #timer = setTimeout(() => this.passes(), terminalSettleLimitMilliseconds).unref();

  private constructor() {}

  static begin(): DiscardDeadline {
    return new DiscardDeadline();
  }

  passes(): void {
    clearTimeout(this.#timer);
    this.#passed.abort();
  }

  get passed(): AbortSignal {
    return this.#passed.signal;
  }
}

type DiscardWait = (drained: (ending: DrainedTerminal) => void) => () => void;

const untilQuiet =
  (
    stream: Readable,
    within: DiscardDeadline,
    dropping: (bytes: Buffer) => DiscardDeadline | undefined = () => undefined,
  ): DiscardWait =>
  (drained) => {
    let interrupted = false;
    let typedAheadShown = false;
    let quiet: NodeJS.Timeout | undefined;
    let deadline = within;
    const stop = (): void => {
      clearTimeout(quiet);
      limit[Symbol.dispose]();
      stream.off('readable', drain);
      stream.off('error', settle);
      stream.off('end', settle);
      pauseOnceNoReaderRemains(stream);
    };
    const finish = (ending: DrainedTerminal): void => {
      stop();
      drained(
        interrupted ? { kind: 'interrupted', nothingUnread: nothingUnreadByTheRead } : ending,
      );
    };
    const settle = (): void =>
      finish({ kind: 'settled', typedAheadShown, nothingUnread: nothingUnreadByTheRead });
    const giveUp = (): void =>
      finish({ kind: 'still-arriving', nothingUnread: nothingUnreadByTheRead });
    const drain = (): void => {
      for (
        let bytes = readEveryBufferedByte(stream);
        bytes !== null;
        bytes = readEveryBufferedByte(stream)
      ) {
        if (bytes.includes(interruptByte)) interrupted = true;
        if (bytes.byteLength > 0) typedAheadShown = true;
        const next = dropping(bytes) ?? deadline;
        bytes.fill(0);
        if (next !== deadline) {
          deadline = next;
          limit[Symbol.dispose]();
          limit = addAbortListener(deadline.passed, giveUp);
        }
      }
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        quiet = setTimeout(settle, 0);
      }, terminalQuietMilliseconds);
    };
    let limit = addAbortListener(deadline.passed, giveUp);
    stream.on('error', settle);
    stream.on('end', settle);
    stream.on('readable', drain);
    drain();
    return stop;
  };

class AskedQuestion {
  readonly #stream: Readable;
  #discardBy: DiscardDeadline | undefined;
  #drained: DrainedTerminal | undefined;
  #closed = false;

  constructor(stream: Readable) {
    this.#stream = stream;
  }

  get closed(): boolean {
    return this.#closed;
  }

  ends(): DiscardDeadline {
    this.#discardBy ??= DiscardDeadline.begin();
    return this.#discardBy;
  }

  closes(): void {
    this.#closed = true;
    this.#discardBy?.passes();
  }

  #settles(ending: DrainedTerminal): void {
    this.#drained = ending;
    this.#discardBy?.passes();
  }

  #waited(
    dropping: ((bytes: Buffer) => DiscardDeadline | undefined) | undefined,
    finished: (ending: DrainedTerminal) => void,
  ): DiscardWait {
    return (drained) => {
      const deadline = DiscardDeadline.begin();
      const stop = untilQuiet(
        this.#stream,
        deadline,
        dropping,
      )((ending) => {
        deadline.passes();
        finished(ending);
        drained(ending);
      });
      return () => {
        stop();
        deadline.passes();
      };
    };
  }

  beforeThePrompt(): DiscardWait {
    return this.#waited(undefined, (ending) => {
      if (ending.kind !== 'settled') this.closes();
    });
  }

  whileOpen(dropping: (bytes: Buffer) => DiscardDeadline | undefined): DiscardWait {
    return this.#waited(dropping, (ending) => {
      if (this.#discardBy !== undefined) this.#settles(ending);
    });
  }

  afterTheEnd(input: { readonly seenInterrupt: boolean }): DiscardWait {
    return (drained) => {
      const discardBy = this.ends();
      const report = (ending: DrainedTerminal, interrupted: boolean): void => {
        const seen = interrupted || input.seenInterrupt;
        const settled: DrainedTerminal = seen ? { ...ending, kind: 'interrupted' } : ending;
        this.#settles(settled);
        drained(settled);
      };
      const before = this.#drained;
      if (before === undefined) {
        return untilQuiet(this.#stream, discardBy)((ending) => report(ending, false));
      }
      const turn = setImmediate(() =>
        report(before, zeroedBuffered(this.#stream) === 'interrupted'),
      );
      return () => clearImmediate(turn);
    };
  }
}

const askedQuestions = new WeakMap<Readable, AskedQuestion>();

const newQuestion = (stream: Readable): AskedQuestion => {
  askedQuestions.get(stream)?.closes();
  const question = new AskedQuestion(stream);
  askedQuestions.set(stream, question);
  return question;
};

const askedQuestion = (stream: Readable): AskedQuestion =>
  askedQuestions.get(stream) ?? newQuestion(stream);

const questionToRefuse = (stream: Readable): AskedQuestion => {
  const question = askedQuestion(stream);
  return question.closed ? newQuestion(stream) : question;
};

const zeroedUntilQuiet = (wait: DiscardWait): Effect.Effect<DrainedTerminal> =>
  Effect.callback<DrainedTerminal>((resume) =>
    Effect.sync(wait((drained) => resume(Effect.succeed(drained)))),
  );

const quietAfterTheRead = (stream: Readable): Effect.Effect<NothingRead> =>
  Effect.suspend(() => {
    const question = askedQuestion(stream);
    if (question.closed) return Effect.succeed(nothingUnreadByTheRead);
    return Effect.map(zeroedUntilQuiet(question.afterTheEnd({ seenInterrupt: true })), () => {
      question.closes();
      return nothingUnreadByTheRead;
    });
  });

const drainedAfterInterrupt = (stream: Readable): Effect.Effect<UnsettledDrained> =>
  Effect.map(
    quietAfterTheRead(stream),
    (nothingUnread): UnsettledDrained => ({ kind: 'interrupted', nothingUnread }),
  );

export const readRawTerminalLine = (
  input: Omit<Parameters<typeof rawTerminalLine>[0], 'typedAhead'>,
): Effect.Effect<TerminalLine> => rawTerminalLine({ ...input, typedAhead: 'discard' });

export const readCommandSecret = (input: {
  readonly stdin: SecretInputStream;
  readonly stderr: Writable;
  readonly stdinIsTTY: boolean;
  readonly secretFd: number | undefined;
  readonly login: boolean;
  readonly newPassphrase?: boolean;
  readonly prompt?: string;
  readonly readFileDescriptor: ReadFileDescriptor;
  readonly readLimit: number;
  readonly terminalWait?: TerminalWait;
  readonly terminalRefusals?: TerminalRefusals;
  readonly inputRefusals?: InputRefusals;
  readonly typedAhead: TypedAheadRuling;
}): Effect.Effect<SettledSecretRead> =>
  Effect.gen(function* () {
    const newPassphrase = input.newPassphrase === true;
    const inputRefusals = input.inputRefusals ?? secretInputRefusals;
    const tooLongMessage = input.login
      ? tooLongSecretMessage
      : 'The credential is not accepted by the protocol.';
    const offTheTerminal = nothingReadOffTheTerminal({
      stdinIsTTY: input.stdinIsTTY,
      descriptor: input.secretFd,
    });
    if (offTheTerminal !== 'at-the-terminal') {
      const refused = (message: string): SettledRefusal =>
        refusedWithNothingUnread({ nothingUnread: offTheTerminal, message });
      const settled = (owned: Buffer): SettledSecretRead => {
        if (owned.byteLength > input.readLimit) {
          owned.fill(0);
          return refused(tooLongMessage);
        }
        const read = finish({ value: stripOneNewline(owned), owned, newPassphrase });
        return read === 'invalid-unicode' ? refused(invalidUnicodeSecretMessage) : read;
      };
      const secretFd = input.secretFd;
      if (secretFd !== undefined) {
        return yield* Effect.sync((): SettledSecretRead => {
          try {
            return settled(input.readFileDescriptor({ fd: secretFd, limit: input.readLimit + 1 }));
          } catch {
            return refused(inputRefusals.descriptorUnreadable);
          }
        });
      }
      const owned = yield* readBuffer(() => readBounded(input.stdin, input.readLimit + 1));
      return owned === 'unreadable' ? refused(inputRefusals.stdinUnreadable) : settled(owned);
    }
    const typed = yield* rawTerminalLine({
      stream: input.stdin,
      output: input.stderr,
      prompt: input.prompt ?? 'Credential: ',
      shownAs: { kind: 'hidden' },
      limit: input.readLimit + 1,
      wait: input.terminalWait,
      typedAhead: input.typedAhead.treatment,
      refusals: input.terminalRefusals ?? secretOptionRefusals,
    });
    switch (typed.kind) {
      case 'line': {
        const read = finish({ value: typed.bytes, owned: typed.bytes, newPassphrase });
        if (read !== 'invalid-unicode') return read;
        return yield* refusalAfterProtectedRead({
          stream: input.stdin,
          text: { refused: invalidUnicodeSecretMessage, cancelled: cancelledSecretMessage },
        });
      }
      case 'limit':
        return refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: tooLongMessage,
        });
      case 'still-arriving':
        return refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: stillArrivingMessage,
        });
      case 'ended':
        return refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: inputEndedMessage,
        });
      case 'rejected':
        return typed;
    }
  });
