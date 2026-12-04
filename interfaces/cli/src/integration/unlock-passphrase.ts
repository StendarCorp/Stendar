import { Effect } from 'effect';
import {
  markerGate,
  passphraseChannel,
  terminalRuleRefusal,
  terminalRuleRefusals,
  terminalWait,
  type MarkerGate,
  type PassphraseSource,
  type RejectedRead,
} from './login-passphrase.js';
import {
  cancelledAnswerMessage,
  decodeNewPassphrase,
  invalidUnicodeSecretMessage,
  readCommandSecret,
  refusalAfterProtectedRead,
  secretReadLimit,
  stripOneNewline,
  type ReadFileDescriptor,
  type SecretRead,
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

const prompted = (source: PassphraseSource, prompt: string): Effect.Effect<SecretRead> =>
  readCommandSecret({
    stdin: source.stdin,
    stderr: source.stderr,
    stdinIsTTY: true,
    secretFd: undefined,
    login: true,
    newPassphrase: true,
    prompt,
    readFileDescriptor: source.readFileDescriptor,
    readLimit: secretReadLimit,
    terminalWait,
    terminalRefusals: terminalRuleRefusals,
  });

const fromTerminal = (input: {
  readonly source: PassphraseSource;
  readonly confirm: boolean;
}): Effect.Effect<UnlockPassphraseRead> =>
  Effect.gen(function* () {
    const first = yield* prompted(input.source, unlockPassphrasePrompt);
    if (first.kind === 'rejected') return rejected(first.message);
    if (!input.confirm) {
      const result = first.reveal(unlocked);
      first.wipe();
      return result;
    }
    const second = yield* prompted(input.source, confirmUnlockPassphrasePrompt).pipe(
      wipedOnFailure(first),
    );
    if (second.kind === 'rejected') {
      first.wipe();
      return rejected(second.message);
    }
    const result = first.equals(second) ? first.reveal(unlocked) : undefined;
    first.wipe();
    second.wipe();
    if (result !== undefined) return result;
    return yield* refusalAfterProtectedRead({
      stream: input.source.stdin,
      text: { refused: mismatchedUnlockPassphraseMessage, cancelled: cancelledAnswerMessage },
    });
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
    const refusal = yield* terminalRuleRefusal({
      source: input.source,
      channel,
      automation: input.automation,
      confirmMarker: channel.kind !== 'piped',
      markerGate: input.markerGate ?? markerGate(),
    });
    if (refusal !== undefined) return refusal;
    switch (channel.kind) {
      case 'descriptor':
        return fromDescriptor(channel.fd, input.source.readFileDescriptor);
      case 'piped':
        return yield* refusalAfterProtectedRead({
          stream: input.source.stdin,
          text: { refused: unlockPassphraseRequiredMessage, cancelled: cancelledAnswerMessage },
        });
      case 'terminal':
        return yield* fromTerminal({ source: input.source, confirm: input.confirm });
    }
  });
