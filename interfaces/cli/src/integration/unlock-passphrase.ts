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
  cancelledAnswerMessage,
  decodeNewPassphrase,
  invalidUnicodeSecretMessage,
  readCommandSecret,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  secretReadLimit,
  stripOneNewline,
  type NothingRead,
  type ReadFileDescriptor,
  type SettledSecretRead,
  type TypedAheadRuling,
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

const unlockedBytes = (value: string): Buffer | undefined =>
  value.length === 0 ? undefined : Buffer.from(value, 'utf8');

const fromDescriptor = (input: {
  readonly fd: number;
  readonly read: ReadFileDescriptor;
  readonly nothingUnread: NothingRead;
}): UnlockPassphraseRead => {
  const refused = (message: string): UnlockPassphraseRead =>
    refusedWithNothingUnread({ nothingUnread: input.nothingUnread, message });
  let owned: Buffer;
  try {
    owned = input.read({ fd: input.fd, limit: secretReadLimit + 1 });
  } catch {
    return refused(unreadableUnlockDescriptorMessage);
  }
  try {
    if (owned.byteLength > secretReadLimit) return refused(tooLongUnlockPassphraseMessage);
    const value = decodeNewPassphrase(stripOneNewline(owned));
    if (value === undefined) return refused(invalidUnicodeSecretMessage);
    const bytes = unlockedBytes(value);
    return bytes === undefined ? refused(emptyUnlockPassphraseMessage) : { kind: 'unlock', bytes };
  } finally {
    owned.fill(0);
  }
};

const prompted = (input: {
  readonly source: PassphraseSource;
  readonly prompt: string;
  readonly typedAhead: TypedAheadRuling;
}): Effect.Effect<SettledSecretRead> =>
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
  readonly typedAhead: TypedAheadRuling;
}): Effect.Effect<UnlockPassphraseRead> =>
  Effect.gen(function* () {
    const emptyAtTheTerminal = refusalAfterProtectedRead({
      stream: input.source.stdin,
      text: {
        refused: emptyUnlockPassphraseMessage,
        cancelled: cancelledAnswerMessage,
        afterwards: 'ask-again',
      },
    });
    const first = yield* prompted({
      source: input.source,
      prompt: unlockPassphrasePrompt,
      typedAhead: input.typedAhead,
    });
    if (first.kind === 'rejected') return first;
    if (!input.confirm) {
      const bytes = first.reveal(unlockedBytes);
      first.wipe();
      return bytes === undefined ? yield* emptyAtTheTerminal : { kind: 'unlock', bytes };
    }
    const second = yield* prompted({
      source: input.source,
      prompt: confirmUnlockPassphrasePrompt,
      typedAhead: input.typedAhead,
    }).pipe(wipedOnFailure(first));
    if (second.kind === 'rejected') {
      first.wipe();
      return second;
    }
    const bytes = first.equals(second) ? first.reveal(unlockedBytes) : 'mismatched';
    first.wipe();
    second.wipe();
    if (bytes !== 'mismatched' && bytes !== undefined) return { kind: 'unlock', bytes };
    if (bytes === undefined) return yield* emptyAtTheTerminal;
    return yield* refusalAfterProtectedRead({
      stream: input.source.stdin,
      text: {
        refused: mismatchedUnlockPassphraseMessage,
        cancelled: cancelledAnswerMessage,
        afterwards: 'ask-again',
      },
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
        return fromDescriptor({
          fd: channel.fd,
          read: input.source.readFileDescriptor,
          nothingUnread: channel.nothingUnread,
        });
      case 'piped':
        return refusedWithNothingUnread({
          nothingUnread: channel.nothingUnread,
          message: unlockPassphraseRequiredMessage,
        });
      case 'terminal':
        return yield* fromTerminal({
          source: input.source,
          confirm: input.confirm,
          typedAhead: clearance.typedAhead,
        });
    }
  });
