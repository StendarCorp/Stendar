import { Effect } from 'effect';
import {
  markerGate,
  passphraseChannel,
  terminalRuleClearance,
  terminalRuleRefusals,
  terminalWait,
  type MarkerGate,
  type PassphraseSource,
  type RejectedRead,
} from './login-passphrase.js';
import {
  decodeNewPassphrase,
  invalidUnicodeSecretMessage,
  readCommandSecret,
  secretReadLimit,
  stripOneNewline,
  type ReadFileDescriptor,
  type SecretRead,
  type TypedAheadTreatment,
  wipedOnFailure,
} from './secret-input.js';

export const invalidUnlockDescriptorMessage =
  'The unlock passphrase descriptor is invalid. Pass a file descriptor number to --unlock-secret-fd.';

const unlockPassphrasePrompt = 'Unlock passphrase: ';
const confirmUnlockPassphrasePrompt = 'Confirm unlock passphrase: ';
const unlockPassphraseRequiredMessage =
  'The unlock passphrase needs a terminal prompt or --unlock-secret-fd.';
const unreadableUnlockDescriptorMessage =
  'The unlock passphrase descriptor could not be read. Pass it with --unlock-secret-fd.';
const emptyUnlockPassphraseMessage = 'The unlock passphrase is empty.';
const tooLongUnlockPassphraseMessage = 'The unlock passphrase is too long.';
const mismatchedUnlockPassphraseMessage = 'The unlock passphrase entries did not match.';

export type UnlockPassphraseRead =
  | { readonly kind: 'unlock'; readonly bytes: Buffer }
  | RejectedRead;

const rejected = (message: string): UnlockPassphraseRead => ({ kind: 'rejected', message });

const unlocked = (value: string): UnlockPassphraseRead =>
  value.length === 0
    ? rejected(emptyUnlockPassphraseMessage)
    : { kind: 'unlock', bytes: Buffer.from(value, 'utf8') };

const fromDescriptor = (fd: number, read: ReadFileDescriptor): UnlockPassphraseRead => {
  let owned: Buffer;
  try {
    owned = read({ fd, limit: secretReadLimit + 1 });
  } catch {
    return rejected(unreadableUnlockDescriptorMessage);
  }
  try {
    if (owned.byteLength > secretReadLimit) return rejected(tooLongUnlockPassphraseMessage);
    const value = decodeNewPassphrase(stripOneNewline(owned));
    return value === undefined ? rejected(invalidUnicodeSecretMessage) : unlocked(value);
  } finally {
    owned.fill(0);
  }
};

const prompted = (input: {
  readonly source: PassphraseSource;
  readonly prompt: string;
  readonly typedAhead: TypedAheadTreatment;
}): Effect.Effect<SecretRead> =>
  readCommandSecret({
    stdin: input.source.stdin,
    stderr: input.source.stderr,
    stdinIsTTY: true,
    secretFd: undefined,
    login: true,
    newPassphrase: true,
    prompt: input.prompt,
    readFileDescriptor: input.source.readFileDescriptor,
    readLimit: secretReadLimit,
    terminalWait,
    terminalRefusals: terminalRuleRefusals,
    typedAhead: input.typedAhead,
  });

const fromTerminal = (input: {
  readonly source: PassphraseSource;
  readonly confirm: boolean;
  readonly typedAhead: TypedAheadTreatment;
}): Effect.Effect<UnlockPassphraseRead> =>
  Effect.gen(function* () {
    const first = yield* prompted({
      source: input.source,
      prompt: unlockPassphrasePrompt,
      typedAhead: input.typedAhead,
    });
    if (first.kind === 'rejected') return rejected(first.message);
    if (!input.confirm) {
      const result = first.reveal(unlocked);
      first.wipe();
      return result;
    }
    const second = yield* prompted({
      source: input.source,
      prompt: confirmUnlockPassphrasePrompt,
      typedAhead: input.typedAhead,
    }).pipe(wipedOnFailure(first));
    if (second.kind === 'rejected') {
      first.wipe();
      return rejected(second.message);
    }
    const result = first.equals(second)
      ? first.reveal(unlocked)
      : rejected(mismatchedUnlockPassphraseMessage);
    first.wipe();
    second.wipe();
    return result;
  });

export const readUnlockPassphrase = (input: {
  readonly source: PassphraseSource;
  readonly unlockSecretFd: number | undefined;
  readonly confirm: boolean;
  readonly automation: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<UnlockPassphraseRead> =>
  Effect.gen(function* () {
    const channel = passphraseChannel({
      stdinIsTTY: input.source.stdinIsTTY,
      descriptor: input.unlockSecretFd,
    });
    const clearance = yield* terminalRuleClearance({
      source: input.source,
      channel,
      automation: input.automation,
      confirmMarker: channel.kind !== 'piped',
      markerGate: input.markerGate ?? markerGate(),
    });
    if (clearance.kind === 'rejected') return clearance;
    switch (channel.kind) {
      case 'descriptor':
        return fromDescriptor(channel.fd, input.source.readFileDescriptor);
      case 'piped':
        return rejected(unlockPassphraseRequiredMessage);
      case 'terminal':
        return yield* fromTerminal({
          source: input.source,
          confirm: input.confirm,
          typedAhead: clearance.typedAhead,
        });
    }
  });
