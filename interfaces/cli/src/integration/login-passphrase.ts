import type { Writable } from 'node:stream';
import { Option } from 'commander';
import { Effect } from 'effect';
import { aiClientMarkers } from './ai-client-markers.js';
import { askProtectedLine, consentRefusalText } from './consent-prompt.js';
import {
  discardUnreadTerminalBytes,
  integrationOptions,
  openControllingTerminal,
  rawTerminalAvailable,
  readCommandSecret,
  type SecretInputStream,
  type ControllingTerminal,
  type OpenControllingTerminal,
  type SecretRead,
  type TerminalWait,
  type TypedAheadTreatment,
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
  | { readonly kind: 'piped' }
  | { readonly kind: 'descriptor'; readonly fd: number };

export const terminalWait: TerminalWait = {
  milliseconds: terminalPromptWaitMilliseconds,
  message: loginPassphraseRefusals.terminalTimeout,
};

const confirmationByteLimit = 64;

export type RejectedRead = Extract<SecretRead, { kind: 'rejected' }>;

const rejected = (message: string): RejectedRead => ({ kind: 'rejected', message });

export type MarkerClearance = { readonly kind: 'cleared' } | RejectedRead;

const cleared: MarkerClearance = { kind: 'cleared' };

const typedConfirmation = (terminal: ControllingTerminal): Effect.Effect<MarkerClearance> =>
  Effect.map(
    askProtectedLine({
      stream: terminal.input,
      output: terminal.output,
      prompt: markerConfirmationPrompt,
      echo: markerConfirmationPhrase,
      limit: confirmationByteLimit,
      wait: terminalWait,
      refusals: {
        unavailable: loginPassphraseRefusals.confirmationUnavailable,
        unreadable: loginPassphraseRefusals.confirmationUnavailable,
      },
    }),
    (typed): MarkerClearance => {
      if (!Buffer.isBuffer(typed)) return typed;
      const matched = typed.toString('utf8') === markerConfirmationPhrase;
      typed.fill(0);
      return matched ? cleared : rejected(loginPassphraseRefusals.confirmationMismatch);
    },
  );

const confirmMarker = (source: PassphraseSource): Effect.Effect<MarkerClearance> =>
  Effect.acquireUseRelease(
    Effect.sync(() => (source.controllingTerminal ?? controllingTerminalFor(source.platform))()),
    (terminal) =>
      terminal === undefined
        ? Effect.succeed(rejected(loginPassphraseRefusals.confirmationUnavailable))
        : typedConfirmation(terminal),
    (terminal) =>
      Effect.sync(() => {
        if (terminal === undefined) return;
        discardUnreadTerminalBytes(terminal.input);
        terminal.release();
      }),
  );

export interface MarkerGate {
  readonly confirm: (
    source: PassphraseSource,
    channel: PassphraseChannel,
  ) => Effect.Effect<MarkerClearance>;
}

export const markerGate = (): MarkerGate => {
  let noticeShown = false;
  let confirmationTyped = false;
  return {
    confirm: (source, channel) => {
      if (channel.kind === 'terminal') {
        return Effect.sync(() => {
          if (!isTerminalOutput(source.stderr)) {
            return rejected(consentRefusalText('output-not-terminal'));
          }
          if (!noticeShown) source.stderr.write(`${markerNotice}\n`);
          noticeShown = true;
          return cleared;
        });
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
  if (input.descriptor !== undefined) return { kind: 'descriptor', fd: input.descriptor };
  return { kind: input.stdinIsTTY ? 'terminal' : 'piped' };
};

export type TerminalRuleClearance =
  | { readonly kind: 'cleared'; readonly typedAhead: TypedAheadTreatment }
  | RejectedRead;

export const terminalRuleClearance = (input: {
  readonly source: PassphraseSource;
  readonly channel: PassphraseChannel;
  readonly automation: boolean;
  readonly confirmMarker: boolean;
  readonly markerGate: MarkerGate;
}): Effect.Effect<TerminalRuleClearance> =>
  Effect.gen(function* () {
    if (input.channel.kind !== 'terminal' && !input.automation) {
      return rejected(loginPassphraseRefusals.terminalRequired);
    }
    if (input.channel.kind === 'terminal' && !rawTerminalAvailable(input.source.stdin)) {
      return rejected(loginPassphraseRefusals.terminalRequired);
    }
    const marked = aiClientMarkerSet(input.source.env);
    const clearance: TerminalRuleClearance = {
      kind: 'cleared',
      typedAhead: marked && input.channel.kind === 'terminal' ? 'discard' : 'keep',
    };
    if (!input.confirmMarker || !marked) return clearance;
    const confirmation = yield* input.markerGate.confirm(input.source, input.channel);
    return confirmation.kind === 'rejected' ? confirmation : clearance;
  });

export const readLoginPassphrase = (input: {
  readonly source: PassphraseSource;
  readonly purpose: LoginPassphrasePurpose;
  readonly secretFd?: number | undefined;
  readonly readLimit: number;
  readonly automation: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<SecretRead> =>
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

export const mismatchedLoginPassphraseMessage = 'The login passphrase entries did not match.';

export const readNewLoginPassphrase = (input: {
  readonly source: PassphraseSource;
  readonly secretFd: number | undefined;
  readonly readLimit: number;
  readonly automation: boolean;
  readonly confirm: boolean;
  readonly markerGate?: MarkerGate;
}): Effect.Effect<SecretRead> =>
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
      return rejected(mismatchedLoginPassphraseMessage);
    }
    second.wipe();
    return first;
  });
