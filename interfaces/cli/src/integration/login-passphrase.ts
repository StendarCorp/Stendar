import type { Writable } from 'node:stream';
import { Option } from 'commander';
import { Effect } from 'effect';
import { aiClientMarkers } from './ai-client-markers.js';
import { askProtectedLine, consentRefusalText } from './consent-prompt.js';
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
  type TypedAheadRuling,
  typedAheadRuling,
  wipedOnFailure,
} from './secret-input.js';
import { isTerminalOutput } from './terminal-terms.js';

export const automationFlag = '--automation';
export const acceptLoginPassphraseFlag = integrationOptions.acceptLoginPassphrase;
export const loginPassphrasePrompt = 'Login passphrase: ';
export const confirmLoginPassphrasePrompt = 'Confirm login passphrase: ';
export const loginPassphraseReadLimit = 8192;
export const terminalPromptWaitMilliseconds = 120_000;
export const markerConfirmationPhrase = 'confirm';
export const markerConfirmationPrompt = `An AI agent may have started this command. If you are running it yourself, type "${markerConfirmationPhrase}" to continue: `;
export const markerNotice =
  'An AI agent may have started this command. Type your passphrase only if you started it yourself.';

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

export type MarkerClearance = { readonly kind: 'cleared' } | RejectedRead;

const cleared: MarkerClearance = { kind: 'cleared' };

const typedConfirmation = (terminal: ControllingTerminal): Effect.Effect<MarkerClearance> =>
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
    if (matched) return cleared;
    return yield* refusalAfterProtectedRead({
      stream: terminal.input,
      text: {
        refused: loginPassphraseRefusals.confirmationMismatch,
        cancelled: cancelledAnswerMessage,
      },
    });
  });

const confirmMarker = (source: PassphraseSource): Effect.Effect<MarkerClearance> =>
  Effect.acquireUseRelease(
    Effect.sync(() => (source.controllingTerminal ?? controllingTerminalFor(source.platform))()),
    (terminal) =>
      terminal === undefined
        ? Effect.succeed(refusedBeforeThePrompt(loginPassphraseRefusals.confirmationUnavailable))
        : typedConfirmation(terminal),
    (terminal) =>
      Effect.sync(() => {
        if (terminal === undefined) return;
        discardUnreadTerminalBytes(terminal.input);
        terminal.release();
      }),
  );

const keptTypedAhead = typedAheadRuling('keep');
const discardedTypedAhead = typedAheadRuling('discard');

export type TerminalRuleClearance =
  | { readonly kind: 'cleared'; readonly typedAhead: TypedAheadRuling }
  | RejectedRead;

export type TerminalSecretSource = Pick<
  PassphraseSource,
  'stdin' | 'stderr' | 'stdinIsTTY' | 'env'
>;

const markerDiscardsTypedAhead = (input: {
  readonly channel: PassphraseChannel;
  readonly env: NodeJS.ProcessEnv;
}): boolean => input.channel.kind === 'terminal' && aiClientMarkerSet(input.env);

export interface MarkerGate {
  readonly confirm: (
    source: PassphraseSource,
    channel: PassphraseChannel,
  ) => Effect.Effect<MarkerClearance>;
  readonly terminalSecret: (input: {
    readonly source: TerminalSecretSource;
    readonly descriptor: number | undefined;
  }) => Effect.Effect<TerminalRuleClearance>;
}

export const markerGate = (): MarkerGate => {
  let noticeShown = false;
  let confirmationTyped = false;
  const noticeAbovePrompt = (stderr: Writable): MarkerClearance => {
    if (!isTerminalOutput(stderr)) {
      return refusedBeforeThePrompt(consentRefusalText('output-not-terminal'));
    }
    if (!noticeShown) stderr.write(`${markerNotice}\n`);
    noticeShown = true;
    return cleared;
  };
  return {
    terminalSecret: ({ source, descriptor }) =>
      Effect.sync((): TerminalRuleClearance => {
        const channel = passphraseChannel({ stdinIsTTY: source.stdinIsTTY, descriptor });
        if (
          !markerDiscardsTypedAhead({ channel, env: source.env }) ||
          !rawTerminalAvailable(source.stdin)
        ) {
          return { kind: 'cleared', typedAhead: keptTypedAhead };
        }
        const notice = noticeAbovePrompt(source.stderr);
        return notice.kind === 'rejected'
          ? notice
          : { kind: 'cleared', typedAhead: discardedTypedAhead };
      }),
    confirm: (source, channel) => {
      if (channel.kind === 'terminal') {
        return Effect.sync(() => noticeAbovePrompt(source.stderr));
      }
      if (confirmationTyped) return Effect.succeed(cleared);
      return Effect.tap(confirmMarker(source), (clearance) =>
        Effect.sync(() => {
          confirmationTyped = clearance.kind === 'cleared';
        }),
      );
    },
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

export const terminalRuleClearance = (input: {
  readonly source: PassphraseSource;
  readonly channel: PassphraseChannel;
  readonly automation: boolean;
  readonly confirmMarker: boolean;
  readonly markerGate: MarkerGate;
}): Effect.Effect<TerminalRuleClearance> =>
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
    const marked = aiClientMarkerSet(input.source.env);
    const clearance: TerminalRuleClearance = {
      kind: 'cleared',
      typedAhead: markerDiscardsTypedAhead({ channel, env: input.source.env })
        ? discardedTypedAhead
        : keptTypedAhead,
    };
    if (!input.confirmMarker || !marked) return clearance;
    const confirmation = yield* input.markerGate.confirm(input.source, channel);
    return confirmation.kind === 'rejected' ? confirmation : clearance;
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
    const clearance = yield* terminalRuleClearance({
      source: input.source,
      channel: passphraseChannel({
        stdinIsTTY: input.source.stdinIsTTY,
        descriptor: input.secretFd,
      }),
      automation: input.automation,
      confirmMarker: input.purpose !== 'confirm-new',
      markerGate: input.markerGate ?? markerGate(),
    });
    if (clearance.kind === 'rejected') return clearance;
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
      typedAhead: clearance.typedAhead,
    });
  });

export const readRuledCommandSecret = (
  input: Omit<Parameters<typeof readCommandSecret>[0], 'typedAhead'> & {
    readonly env: NodeJS.ProcessEnv;
    readonly markerGate: MarkerGate;
  },
): Effect.Effect<SettledSecretRead> =>
  Effect.gen(function* () {
    const clearance = yield* input.markerGate.terminalSecret({
      source: input,
      descriptor: input.secretFd,
    });
    if (clearance.kind === 'rejected') return clearance;
    return yield* readCommandSecret({ ...input, typedAhead: clearance.typedAhead });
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
