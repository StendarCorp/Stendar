import type { Writable } from 'node:stream';
import { Option } from 'commander';
import { Effect } from 'effect';
import { aiClientMarkers } from './ai-client-markers.js';
import { askProtectedLine } from './consent-prompt.js';
import {
  cancelledAnswerMessage,
  discardUnreadTerminalBytes,
  integrationOptions,
  nothingReadAtTheTerminal,
  nothingReadBeforeThePrompt,
  nothingReadOffTheTerminal,
  openControllingTerminal,
  rawTerminalAvailable,
  readCommandSecret,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  type SecretInputStream,
  type ControllingTerminal,
  type NothingRead,
  type OpenControllingTerminal,
  type SettledRefusal,
  type SettledSecretRead,
  type TerminalWait,
  wipedOnFailure,
} from './secret-input.js';

export const automationFlag = '--automation';
export const acceptLoginPassphraseFlag = integrationOptions.acceptLoginPassphrase;
export const loginPassphrasePrompt = 'Login passphrase: ';
export const confirmLoginPassphrasePrompt = 'Confirm login passphrase: ';
export const loginPassphraseReadLimit = 8192;
export const terminalPromptWaitMilliseconds = 120_000;
export const markerConfirmationPhrase = 'confirm';
export const markerConfirmationPrompt = `An AI agent may have started this command. If you are running it yourself, type "${markerConfirmationPhrase}" to continue: `;

export const loginPassphraseRefusals = {
  terminalRequired:
    'terminal-required: Run this command yourself in a terminal you opened. Never give the login passphrase, the unlock passphrase, or a key to an agent.',
  confirmationUnavailable:
    'confirmation-required: An AI agent may have started this command, and no terminal can confirm it. Run this command yourself in a terminal you opened.',
  confirmationMismatch:
    'confirmation-mismatch: The confirmation did not match. Run this command yourself in a terminal you opened.',
  terminalTimeout: `terminal-timeout: The terminal prompt received no input within ${String(terminalPromptWaitMilliseconds / 1000)} seconds.`,
  terminalUnreadable:
    'terminal-unreadable: The terminal could not be read. Run this command yourself in a terminal you opened.',
} as const;

export const terminalRuleRefusals = {
  unavailable: loginPassphraseRefusals.terminalRequired,
  unreadable: loginPassphraseRefusals.terminalUnreadable,
} as const;

export const automationOption = (): Option => new Option(automationFlag).hideHelp();

export const automationRequested = (options: unknown): boolean =>
  typeof options === 'object' &&
  options !== null &&
  'automation' in options &&
  options.automation === true;

export type { ControllingTerminal, OpenControllingTerminal };

const noConsoleBesideStdin: OpenControllingTerminal = () => undefined;

export const controllingTerminalFor = (platform: NodeJS.Platform): OpenControllingTerminal =>
  platform === 'win32' ? noConsoleBesideStdin : openControllingTerminal;

export const aiClientMarkerSet = (env: NodeJS.ProcessEnv): boolean =>
  aiClientMarkers.some((name) => {
    const value = env[name];
    return value !== undefined && value.length > 0;
  });

export interface PassphraseSource {
  readonly stdin: SecretInputStream;
  readonly stderr: Writable;
  readonly stdinIsTTY: boolean;
  readonly readFileDescriptor: (input: { readonly fd: number; readonly limit: number }) => Buffer;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly controllingTerminal?: OpenControllingTerminal;
}

export type LoginPassphrasePurpose = 'login' | 'new' | 'confirm-new';

export type PassphraseChannel =
  | { readonly kind: 'terminal' }
  | { readonly kind: 'piped'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'descriptor'; readonly fd: number; readonly nothingUnread: NothingRead };

export const terminalWait: TerminalWait = {
  milliseconds: terminalPromptWaitMilliseconds,
  message: loginPassphraseRefusals.terminalTimeout,
};

const confirmationByteLimit = 64;

export type RejectedRead = SettledRefusal;

const refusedBeforeThePrompt = (message: string): SettledRefusal =>
  refusedWithNothingUnread({ nothingUnread: nothingReadBeforeThePrompt(), message });

const confirmationTerminal = (
  source: PassphraseSource,
  channel: PassphraseChannel,
): ControllingTerminal | undefined => {
  if (channel.kind === 'terminal') {
    return { input: source.stdin, output: source.stderr, release: () => undefined };
  }
  return (source.controllingTerminal ?? controllingTerminalFor(source.platform))();
};

export type MarkerConfirmation = { readonly kind: 'confirmed' } | SettledRefusal;

const confirmed: MarkerConfirmation = { kind: 'confirmed' };

const typedConfirmation = (terminal: ControllingTerminal): Effect.Effect<MarkerConfirmation> =>
  Effect.gen(function* () {
    const typed = yield* askProtectedLine({
      stream: terminal.input,
      output: terminal.output,
      prompt: markerConfirmationPrompt,
      echo: markerConfirmationPhrase,
      limit: confirmationByteLimit,
      wait: terminalWait,
      refusals: {
        unavailable: loginPassphraseRefusals.confirmationUnavailable,
        unreadable: loginPassphraseRefusals.confirmationUnavailable,
        outputNotTerminal:
          'The confirmation prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.',
        tooSmall:
          'The terminal is too small to show the confirmation prompt with its answer. Make the terminal larger and run the command again.',
      },
    });
    if (!Buffer.isBuffer(typed)) return typed;
    const matched = typed.toString('utf8') === markerConfirmationPhrase;
    typed.fill(0);
    if (matched) return confirmed;
    return yield* refusalAfterProtectedRead({
      stream: terminal.input,
      text: {
        refused: loginPassphraseRefusals.confirmationMismatch,
        cancelled: cancelledAnswerMessage,
      },
    });
  });

const confirmMarker = (
  source: PassphraseSource,
  channel: PassphraseChannel,
): Effect.Effect<MarkerConfirmation> =>
  Effect.acquireUseRelease(
    Effect.sync(() => confirmationTerminal(source, channel)),
    (terminal) =>
      terminal === undefined
        ? Effect.succeed(refusedBeforeThePrompt(loginPassphraseRefusals.confirmationUnavailable))
        : typedConfirmation(terminal),
    (terminal) =>
      Effect.sync(() => {
        if (terminal === undefined || channel.kind === 'terminal') return;
        discardUnreadTerminalBytes(terminal.input);
        terminal.release();
      }),
  );

export interface MarkerGate {
  readonly confirm: (
    source: PassphraseSource,
    channel: PassphraseChannel,
  ) => Effect.Effect<MarkerConfirmation>;
}

export const markerGate = (): MarkerGate => {
  let passed = false;
  return {
    confirm: (source, channel) =>
      passed
        ? Effect.succeed(confirmed)
        : Effect.tap(confirmMarker(source, channel), (confirmation) =>
            Effect.sync(() => {
              passed = confirmation.kind === 'confirmed';
            }),
          ),
  };
};

export const passphraseChannel = (input: {
  readonly stdinIsTTY: boolean;
  readonly descriptor: number | undefined;
}): PassphraseChannel => {
  const nothingUnread = nothingReadOffTheTerminal(input);
  if (nothingUnread === 'at-the-terminal') return { kind: 'terminal' };
  if (input.descriptor !== undefined) {
    return { kind: 'descriptor', fd: input.descriptor, nothingUnread };
  }
  return { kind: 'piped', nothingUnread };
};

export const terminalRuleRefusal = (input: {
  readonly source: PassphraseSource;
  readonly channel: PassphraseChannel;
  readonly automation: boolean;
  readonly confirmMarker: boolean;
  readonly markerGate: MarkerGate;
}): Effect.Effect<SettledRefusal | undefined> =>
  Effect.gen(function* () {
    const { channel } = input;
    if (channel.kind !== 'terminal') {
      if (!input.automation) {
        return refusedWithNothingUnread({
          nothingUnread: channel.nothingUnread,
          message: loginPassphraseRefusals.terminalRequired,
        });
      }
    } else {
      const readable = nothingReadAtTheTerminal({
        stdinIsTTY: true,
        rawModeAvailable: rawTerminalAvailable(input.source.stdin),
      });
      if (readable !== 'can-read') {
        return refusedWithNothingUnread({
          nothingUnread: readable,
          message: loginPassphraseRefusals.terminalRequired,
        });
      }
    }
    if (!input.confirmMarker || !aiClientMarkerSet(input.source.env)) return undefined;
    const confirmation = yield* input.markerGate.confirm(input.source, channel);
    return confirmation.kind === 'rejected' ? confirmation : undefined;
  });

export const readLoginPassphrase = (input: {
  readonly source: PassphraseSource;
  readonly purpose: LoginPassphrasePurpose;
  readonly secretFd?: number | undefined;
  readonly readLimit: number;
  readonly automation: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<SettledSecretRead> =>
  Effect.gen(function* () {
    const refusal = yield* terminalRuleRefusal({
      source: input.source,
      channel: passphraseChannel({
        stdinIsTTY: input.source.stdinIsTTY,
        descriptor: input.secretFd,
      }),
      automation: input.automation,
      confirmMarker: input.purpose !== 'confirm-new',
      markerGate: input.markerGate ?? markerGate(),
    });
    if (refusal !== undefined) return refusal;
    return yield* readCommandSecret({
      stdin: input.source.stdin,
      stderr: input.source.stderr,
      stdinIsTTY: input.source.stdinIsTTY,
      secretFd: input.secretFd,
      login: true,
      newPassphrase: input.purpose !== 'login',
      prompt:
        input.purpose === 'confirm-new' ? confirmLoginPassphrasePrompt : loginPassphrasePrompt,
      readFileDescriptor: input.source.readFileDescriptor,
      readLimit: input.readLimit,
      terminalWait,
      terminalRefusals: terminalRuleRefusals,
    });
  });

export const mismatchedLoginPassphraseMessage = 'The login passphrase entries did not match.';

export const readNewLoginPassphrase = (input: {
  readonly source: PassphraseSource;
  readonly secretFd: number | undefined;
  readonly readLimit: number;
  readonly automation: boolean;
  readonly confirm: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<SettledSecretRead> =>
  Effect.gen(function* () {
    const first = yield* readLoginPassphrase({
      source: input.source,
      purpose: 'new',
      secretFd: input.secretFd,
      readLimit: input.readLimit,
      automation: input.automation,
      ...(input.markerGate === undefined ? {} : { markerGate: input.markerGate }),
    });
    if (first.kind === 'rejected' || !input.confirm || input.secretFd !== undefined) return first;
    const second = yield* readLoginPassphrase({
      source: input.source,
      purpose: 'confirm-new',
      readLimit: input.readLimit,
      automation: input.automation,
    }).pipe(wipedOnFailure(first));
    if (second.kind === 'rejected') {
      first.wipe();
      return second;
    }
    if (!first.equals(second)) {
      first.wipe();
      second.wipe();
      return yield* refusalAfterProtectedRead({
        stream: input.source.stdin,
        text: { refused: mismatchedLoginPassphraseMessage, cancelled: cancelledAnswerMessage },
      });
    }
    second.wipe();
    return first;
  });
