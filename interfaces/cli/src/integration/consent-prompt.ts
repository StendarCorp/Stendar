import { Effect } from 'effect';
import type { Writable } from 'node:stream';
import {
  cancelledAnswerMessage,
  echoedAnswerAfterPrompt,
  inRawTerminalMode,
  inputEndedMessage,
  nothingReadAtTheTerminal,
  nothingReadBeforeThePrompt,
  readRawTerminalLine,
  refusalAfterProtectedRead,
  refusedWithNothingUnread,
  stillArrivingMessage,
  unshownAnswerMessage,
  type EchoLayout,
  type NothingRead,
  type ProtectedTerminalMode,
  type SecretInputStream,
  type SettledRefusal,
  type TerminalRefusals,
  type TerminalWait,
} from './secret-input.js';
import {
  isTerminalOutput,
  literal,
  readableAfterResize,
  screenOf,
  viewOf,
  type TermsText,
  type TerminalScreen,
  type TerminalView,
} from './terminal-terms.js';

export interface ConsentTerminal {
  readonly stdin: SecretInputStream;
  readonly stdinIsTTY: boolean;
}

export interface ConsentRuntime {
  readonly stderr: Writable;
  readonly input?: ConsentTerminal | undefined;
}

export type ConsentRefusal =
  | 'no-terminal'
  | 'output-not-terminal'
  | 'terminal-too-small'
  | 'input-still-arriving'
  | 'answer-not-shown';

export type ConsentOutcome = 'confirmed' | 'declined' | 'unreadable' | ConsentRefusal;

export interface ConsentRefused {
  readonly kind: Exclude<ConsentOutcome, 'confirmed'>;
  readonly refusal: SettledRefusal;
}

export type ConsentAnswer = 'confirmed' | ConsentRefused;

export const consentOutcomeOf = (answer: ConsentAnswer): ConsentOutcome =>
  answer === 'confirmed' ? 'confirmed' : answer.kind;

export interface ConsentStep {
  readonly shown: TermsText;
  readonly accepts: (answer: string) => boolean;
  readonly echo: string;
}

export interface ConsentScreen {
  readonly above: TermsText;
  readonly steps: readonly ConsentStep[];
}

export type ConsentScreens = readonly ConsentScreen[] | 'terminal-too-small';

export const phraseStep = (input: {
  readonly shown: TermsText;
  readonly phrase: string;
}): ConsentStep => ({
  shown: input.shown,
  accepts: (answer) => answer === input.phrase,
  echo: input.phrase,
});

export const oneScreen = (steps: readonly ConsentStep[]): readonly ConsentScreen[] => [
  { above: literal(''), steps },
];

const nextTurn = Effect.callback<void>((resume) => {
  const turn = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(turn));
});

const windowChangeSignal = 'SIGWINCH';

const freshOutput = <W extends Writable>(output: W): W => {
  if ('_refreshSize' in output && typeof output._refreshSize === 'function') {
    Reflect.apply(output._refreshSize, output, []);
  }
  return output;
};

const echoFor = (output: Writable, view: TerminalView, answer: string): EchoLayout => ({
  limit: answer.length,
  laidOutWidth: view.width,
  currentWidth: () => viewOf(freshOutput(output)).width,
});

interface ShownText {
  readonly visible: string;
  readonly view: TerminalView;
}

interface Watched<A> {
  readonly value: A;
  readonly readable: boolean;
}

const whileReadable = <A>(
  stderr: Writable,
  shown: ShownText,
  use: Effect.Effect<A>,
): Effect.Effect<Watched<A>> =>
  Effect.gen(function* () {
    let resizedUnreadable = false;
    let resizedSinceSignal = false;
    const recheck = (): void => {
      resizedSinceSignal = true;
      const now = viewOf(stderr);
      if (!readableAfterResize({ text: shown.visible, written: shown.view, now })) {
        resizedUnreadable = true;
      }
    };
    const signalled = (): void => {
      if (!resizedSinceSignal) resizedUnreadable = true;
      resizedSinceSignal = false;
    };
    const value = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        stderr.on('resize', recheck);
        process.on(windowChangeSignal, signalled);
      }),
      () => Effect.tap(use, () => nextTurn),
      () =>
        Effect.sync(() => {
          stderr.off('resize', recheck);
          process.off(windowChangeSignal, signalled);
        }),
    );
    freshOutput(stderr);
    recheck();
    return { value, readable: !resizedUnreadable };
  });

const fitsNow = (stderr: Writable, shown: ShownText): boolean =>
  readableAfterResize({
    text: shown.visible,
    written: shown.view,
    now: viewOf(freshOutput(stderr)),
  });

const typedAnswerByteLimit = 64;

interface StepPosition {
  readonly screen: number;
  readonly step: number;
}

interface ShownSteps {
  readonly screens: readonly ConsentScreen[];
  position: StepPosition;
  visible: string;
  view: TerminalView;
}

type StepOutcome = ConsentAnswer | 'answered';

const stepAt = (shown: ShownSteps): ConsentStep | undefined => {
  for (
    let { screen, step } = shown.position;
    screen < shown.screens.length;
    screen += 1, step = 0
  ) {
    const steps = shown.screens[screen]!.steps;
    if (step < steps.length) {
      shown.position = { screen, step };
      return steps[step];
    }
  }
  return undefined;
};

const afterDraining = (
  drained: 'settled' | 'interrupted' | 'still-arriving',
): ConsentRefused['kind'] | 'settled' => {
  switch (drained) {
    case 'settled':
      return 'settled';
    case 'still-arriving':
      return 'input-still-arriving';
    case 'interrupted':
      return 'declined';
  }
};

const refusedAfterTheAnswer = (
  held: ProtectedTerminalMode,
  refusal: ConsentRefused['kind'],
): Effect.Effect<ConsentRefused> =>
  Effect.map(
    held.refusedAfterTheRead({
      refused: consentRefusalText(refusal),
      cancelled: cancelledAnswerMessage,
    }),
    (settled): ConsentRefused => {
      const drained = afterDraining(settled.drained);
      return { kind: drained === 'settled' ? refusal : drained, refusal: settled.refusal };
    },
  );

const answeredStep = (
  stderr: Writable,
  stdin: SecretInputStream,
  held: ProtectedTerminalMode,
  shown: ShownSteps,
  drained: { readonly typedAheadShown: boolean; readonly nothingUnread: NothingRead },
): Effect.Effect<StepOutcome> =>
  Effect.gen(function* () {
    const step = stepAt(shown);
    if (step === undefined) return 'confirmed';
    const { screen, step: index } = shown.position;
    if (index === 0) {
      shown.visible = '';
      shown.view = viewOf(freshOutput(stderr));
    }
    const counted = `${shown.visible}${step.shown}${step.echo}`;
    const watched = { visible: counted, view: shown.view };
    if (!fitsNow(stderr, watched)) {
      return unreadAtNoPrompt('terminal-too-small', drained.nothingUnread);
    }
    const above = index === 0 ? shown.screens[screen]!.above : '';
    const { value: typed, readable } = yield* whileReadable(
      stderr,
      watched,
      echoedAnswerAfterPrompt({
        stream: stdin,
        output: stderr,
        prompt: `${above}${step.shown}`,
        typedAheadShown: drained.typedAheadShown,
        echo: echoFor(stderr, viewOf(stderr), step.echo),
        byteLimit: typedAnswerByteLimit,
      }),
    );
    if (typed.kind !== 'answered') {
      return {
        kind: typed.kind,
        refusal: refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: consentRefusalText(typed.kind),
        }),
      };
    }
    if (!readable) return yield* refusedAfterTheAnswer(held, 'terminal-too-small');
    if (!step.accepts(typed.answer)) return yield* refusedAfterTheAnswer(held, 'declined');
    shown.visible = `${counted}\n`;
    shown.position = { screen, step: index + 1 };
    return 'answered';
  });

const consentSteps = (
  stderr: Writable,
  stdin: SecretInputStream,
  screensFor: (screen: TerminalScreen) => ConsentScreens,
): Effect.Effect<ConsentAnswer> =>
  Effect.gen(function* () {
    let shown: ShownSteps | undefined;
    for (;;) {
      if (shown !== undefined && stepAt(shown) === undefined) return 'confirmed';
      const outcome: StepOutcome = yield* inRawTerminalMode(
        stdin,
        (nothingUnread) =>
          Effect.sync((): StepOutcome => {
            stdin.destroy();
            return unreadAtNoPrompt('unreadable', nothingUnread);
          }),
        (held) =>
          Effect.gen(function* () {
            const drained = yield* held.drained();
            if (drained.kind !== 'settled') {
              stdin.destroy();
              const kind = afterDraining(drained.kind);
              return unreadAtNoPrompt(
                kind === 'settled' ? 'declined' : kind,
                drained.nothingUnread,
              );
            }
            if (shown === undefined) {
              const screens = screensFor(screenOf(freshOutput(stderr)));
              if (screens === 'terminal-too-small') {
                return unreadAtNoPrompt(screens, drained.nothingUnread);
              }
              if (!screens.some((screen) => screen.steps.length > 0)) {
                return unreadAtNoPrompt('declined', drained.nothingUnread);
              }
              shown = {
                screens,
                position: { screen: 0, step: 0 },
                visible: '',
                view: viewOf(stderr),
              };
            }
            return yield* answeredStep(stderr, stdin, held, shown, drained);
          }),
      );
      if (outcome !== 'answered') return outcome;
    }
  });

const unreadAtNoPrompt = (
  kind: ConsentRefused['kind'],
  nothingUnread: NothingRead,
): ConsentRefused => ({
  kind,
  refusal: refusedWithNothingUnread({ nothingUnread, message: consentRefusalText(kind) }),
});

export const askConsent = (
  runtime: ConsentRuntime,
  screensFor: (screen: TerminalScreen) => ConsentScreens,
): Effect.Effect<ConsentAnswer> => {
  const { input } = runtime;
  const readable = nothingReadAtTheTerminal({
    stdinIsTTY: input?.stdinIsTTY === true,
    outputIsTerminal: isTerminalOutput(runtime.stderr),
  });
  if (readable !== 'can-read' || input === undefined) {
    const nothingUnread = readable === 'can-read' ? nothingReadBeforeThePrompt() : readable;
    const kind =
      nothingUnread.reason === 'output-not-terminal' ? 'output-not-terminal' : 'no-terminal';
    return Effect.succeed(unreadAtNoPrompt(kind, nothingUnread));
  }
  return consentSteps(runtime.stderr, input.stdin, screensFor);
};

export type ProtectedLineRefusal = SettledRefusal;

export interface PromptRefusals extends TerminalRefusals {
  readonly outputNotTerminal: string;
  readonly tooSmall: string;
}

export const askProtectedLine = (input: {
  readonly stream: SecretInputStream;
  readonly output: Writable;
  readonly prompt: string;
  readonly echo: string;
  readonly limit: number;
  readonly wait: TerminalWait | undefined;
  readonly refusals: PromptRefusals;
}): Effect.Effect<Buffer | ProtectedLineRefusal> =>
  Effect.gen(function* () {
    if (!isTerminalOutput(input.output)) {
      return yield* refusalAfterProtectedRead({
        stream: input.stream,
        text: { refused: input.refusals.outputNotTerminal, cancelled: cancelledAnswerMessage },
      });
    }
    const shown = {
      visible: `${input.prompt}${input.echo}`,
      view: viewOf(freshOutput(input.output)),
    };
    if (!fitsNow(input.output, shown)) {
      return yield* refusalAfterProtectedRead({
        stream: input.stream,
        text: { refused: input.refusals.tooSmall, cancelled: cancelledAnswerMessage },
      });
    }
    const { value: typed, readable } = yield* whileReadable(
      input.output,
      shown,
      readRawTerminalLine({
        ...input,
        shownAs: { kind: 'echoed', ...echoFor(input.output, shown.view, input.echo) },
        typedAhead: 'discard',
      }),
    );
    switch (typed.kind) {
      case 'line':
        if (readable) return typed.bytes;
        typed.bytes.fill(0);
        return yield* refusalAfterProtectedRead({
          stream: input.stream,
          text: { refused: input.refusals.tooSmall, cancelled: cancelledAnswerMessage },
        });
      case 'limit':
        return refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: consentRefusalText('answer-not-shown'),
        });
      case 'still-arriving':
        return refusedWithNothingUnread({
          nothingUnread: typed.nothingUnread,
          message: consentRefusalText('input-still-arriving'),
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

const longestOf = (choices: readonly string[]): string =>
  choices.reduce((longest, choice) => (choice.length > longest.length ? choice : longest), '');

export const askProtectedChoice = (
  input: Omit<Parameters<typeof askProtectedLine>[0], 'echo'> & {
    readonly choices: readonly string[];
  },
): Effect.Effect<string | ProtectedLineRefusal> => {
  const { choices, ...line } = input;
  return Effect.map(askProtectedLine({ ...line, echo: longestOf(choices) }), (typed) => {
    if (!Buffer.isBuffer(typed)) return typed;
    const answer = typed.toString('utf8').trim();
    typed.fill(0);
    return answer;
  });
};

export const consentRefusalText = (refusal: ConsentRefusal | 'declined' | 'unreadable'): string => {
  switch (refusal) {
    case 'declined':
      return 'The terms were not accepted, so nothing was confirmed.';
    case 'no-terminal':
      return 'A person must answer at a terminal. Run the command at a terminal.';
    case 'output-not-terminal':
      return 'The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.';
    case 'terminal-too-small':
      return 'The terminal is too small to show the complete terms on one screen with the prompt. Make the terminal taller or wider and run the command again.';
    case 'input-still-arriving':
      return stillArrivingMessage;
    case 'answer-not-shown':
      return unshownAnswerMessage;
    case 'unreadable':
      return 'The terminal input could not be read.';
  }
};
