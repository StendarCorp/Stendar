import { Deferred, Effect } from 'effect';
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
  type DrainedTerminal,
  type EchoedAnswer,
  type EchoLayout,
  type NothingRead,
  type ProtectedTerminalMode,
  type SecretInputStream,
  type SettledAfterTheRead,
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

type TermsWhileRead = 'readable' | 'unreadable' | 'maybe-hidden';

type Watched<A> =
  | { readonly kind: 'read'; readonly value: A; readonly terms: TermsWhileRead }
  | { readonly kind: 'stopped-to-show-again' };

const whileReadable = <A>(
  stderr: Writable,
  shown: ShownText,
  use: Effect.Effect<A>,
): Effect.Effect<Watched<A>> =>
  Effect.gen(function* () {
    const hidden = yield* Deferred.make<void>();
    let terms: TermsWhileRead = 'readable';
    let resizedSinceSignal = false;
    const recheck = (): void => {
      resizedSinceSignal = true;
      const now = viewOf(stderr);
      if (!readableAfterResize({ text: shown.visible, written: shown.view, now })) {
        terms = 'unreadable';
      }
    };
    const signalled = (): void => {
      if (!resizedSinceSignal && terms === 'readable') {
        terms = 'maybe-hidden';
        Deferred.doneUnsafe(hidden, Effect.void);
      }
      resizedSinceSignal = false;
    };
    const read = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        stderr.on('resize', recheck);
        process.on(windowChangeSignal, signalled);
      }),
      () =>
        Effect.tap(
          Effect.raceFirst(
            Effect.map(use, (value) => ({ kind: 'read', value }) as const),
            Effect.as(Deferred.await(hidden), { kind: 'stopped-to-show-again' } as const),
          ),
          () => nextTurn,
        ),
      () =>
        Effect.sync(() => {
          stderr.off('resize', recheck);
          process.off(windowChangeSignal, signalled);
        }),
    );
    if (read.kind === 'stopped-to-show-again') return read;
    freshOutput(stderr);
    recheck();
    return { ...read, terms };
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

interface NextStep {
  readonly at: StepPosition;
  readonly step: ConsentStep;
}

interface ConsentProgress extends NextStep {
  readonly screens: readonly ConsentScreen[];
  readonly shown: ShownText | 'new-screen' | 'same-screen-again';
}

type QuietTerminal = Omit<Extract<DrainedTerminal, { readonly kind: 'settled' }>, 'kind'>;

export type ConsentState =
  | { readonly kind: 'nothing-shown' }
  | { readonly kind: 'step-ahead'; readonly progress: ConsentProgress }
  | { readonly kind: 'laying-out'; readonly quiet: QuietTerminal }
  | { readonly kind: 'fitting'; readonly progress: ConsentProgress; readonly quiet: QuietTerminal }
  | {
      readonly kind: 'reading';
      readonly progress: ConsentProgress & { readonly shown: ShownText };
      readonly prompt: string;
      readonly counted: string;
      readonly quiet: QuietTerminal;
    }
  | { readonly kind: 'refusing-answer'; readonly refusal: 'terminal-too-small' | 'declined' }
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'refused'; readonly answer: ConsentRefused };

export type ConsentEvent =
  | { readonly kind: 'terminal-unavailable'; readonly nothingUnread: NothingRead }
  | { readonly kind: 'drained'; readonly drained: DrainedTerminal }
  | { readonly kind: 'laid-out'; readonly screens: ConsentScreens }
  | { readonly kind: 'measured'; readonly view: TerminalView; readonly now: TerminalView }
  | { readonly kind: 'read'; readonly typed: EchoedAnswer; readonly terms: TermsWhileRead }
  | { readonly kind: 'stopped-to-show-again' }
  | { readonly kind: 'refusal-settled'; readonly settled: SettledAfterTheRead };

type WaitingForTheTerminal = Extract<
  ConsentState,
  { readonly kind: 'nothing-shown' | 'step-ahead' }
>;

type HoldingTheTerminal = Extract<
  ConsentState,
  { readonly kind: 'laying-out' | 'fitting' | 'reading' | 'refusing-answer' }
>;

const holdsTheTerminal = (state: ConsentState): state is HoldingTheTerminal => {
  switch (state.kind) {
    case 'laying-out':
    case 'fitting':
    case 'reading':
    case 'refusing-answer':
      return true;
    case 'nothing-shown':
    case 'step-ahead':
    case 'confirmed':
    case 'refused':
      return false;
  }
};

const nextStepFrom = (
  screens: readonly ConsentScreen[],
  from: StepPosition,
): NextStep | undefined => {
  for (let { screen, step } = from; screen < screens.length; screen += 1, step = 0) {
    const next = screens[screen]!.steps[step];
    if (next !== undefined) return { at: { screen, step }, step: next };
  }
  return undefined;
};

const unsettledRefusal = (
  drained: Exclude<DrainedTerminal['kind'], 'settled'>,
): 'declined' | 'input-still-arriving' =>
  drained === 'interrupted' ? 'declined' : 'input-still-arriving';

const unreadAtNoPrompt = (
  kind: ConsentRefused['kind'],
  nothingUnread: NothingRead,
): ConsentRefused => ({
  kind,
  refusal: refusedWithNothingUnread({ nothingUnread, message: consentRefusalText(kind) }),
});

const refusedWith = (kind: ConsentRefused['kind'], nothingUnread: NothingRead): ConsentState => ({
  kind: 'refused',
  answer: unreadAtNoPrompt(kind, nothingUnread),
});

const afterAccepted = (
  reading: Extract<ConsentState, { readonly kind: 'reading' }>,
): ConsentState => {
  const { screens, at, shown } = reading.progress;
  const next = nextStepFrom(screens, { screen: at.screen, step: at.step + 1 });
  if (next === undefined) return { kind: 'confirmed' };
  return {
    kind: 'step-ahead',
    progress: {
      ...next,
      screens,
      shown:
        next.at.screen === at.screen
          ? { visible: `${reading.counted}\n`, view: shown.view }
          : 'new-screen',
    },
  };
};

const sameScreenAgain = (
  reading: Extract<ConsentState, { readonly kind: 'reading' }>,
): ConsentState => {
  const { screens, at } = reading.progress;
  const first = { screen: at.screen, step: 0 };
  return {
    kind: 'step-ahead',
    progress: {
      at: first,
      step: screens[first.screen]!.steps[first.step]!,
      screens,
      shown: 'same-screen-again',
    },
  };
};

const shownAgainNotice = literal(
  'The terminal window changed, so this is shown again. Nothing you typed was taken.\n',
);

export const consentTransition = (state: ConsentState, event: ConsentEvent): ConsentState => {
  switch (state.kind) {
    case 'nothing-shown':
    case 'step-ahead': {
      if (event.kind === 'terminal-unavailable') {
        return refusedWith('unreadable', event.nothingUnread);
      }
      if (event.kind !== 'drained') break;
      const { drained } = event;
      if (drained.kind !== 'settled') {
        return refusedWith(unsettledRefusal(drained.kind), drained.nothingUnread);
      }
      const quiet = {
        typedAheadShown: drained.typedAheadShown,
        nothingUnread: drained.nothingUnread,
      };
      return state.kind === 'nothing-shown'
        ? { kind: 'laying-out', quiet }
        : { kind: 'fitting', progress: state.progress, quiet };
    }
    case 'laying-out': {
      if (event.kind !== 'laid-out') break;
      const { screens } = event;
      if (screens === 'terminal-too-small') {
        return refusedWith(screens, state.quiet.nothingUnread);
      }
      const first = nextStepFrom(screens, { screen: 0, step: 0 });
      if (first === undefined) return refusedWith('declined', state.quiet.nothingUnread);
      return {
        kind: 'fitting',
        progress: { ...first, screens, shown: 'new-screen' },
        quiet: state.quiet,
      };
    }
    case 'fitting': {
      if (event.kind !== 'measured') break;
      const { progress, quiet } = state;
      const { shown } = progress;
      const visible = typeof shown === 'string' ? '' : shown.visible;
      const counted = `${visible}${progress.step.shown}${progress.step.echo}`;
      if (!readableAfterResize({ text: counted, written: event.view, now: event.now })) {
        return refusedWith('terminal-too-small', quiet.nothingUnread);
      }
      const above = typeof shown === 'string' ? progress.screens[progress.at.screen]!.above : '';
      const notice = shown === 'same-screen-again' ? shownAgainNotice : '';
      return {
        kind: 'reading',
        progress: { ...progress, shown: { visible, view: event.view } },
        prompt: `${notice}${above}${progress.step.shown}`,
        counted,
        quiet,
      };
    }
    case 'reading': {
      if (event.kind === 'stopped-to-show-again') return sameScreenAgain(state);
      if (event.kind !== 'read') break;
      const { typed } = event;
      if (typed.kind !== 'answered') {
        return refusedWith(typed.kind, typed.nothingUnread);
      }
      if (event.terms === 'unreadable') {
        return { kind: 'refusing-answer', refusal: 'terminal-too-small' };
      }
      if (!state.progress.step.accepts(typed.answer)) {
        return { kind: 'refusing-answer', refusal: 'declined' };
      }
      return event.terms === 'maybe-hidden' ? sameScreenAgain(state) : afterAccepted(state);
    }
    case 'refusing-answer': {
      if (event.kind !== 'refusal-settled') break;
      const { drained, refusal } = event.settled;
      return {
        kind: 'refused',
        answer: {
          kind: drained === 'settled' ? state.refusal : unsettledRefusal(drained),
          refusal,
        },
      };
    }
    case 'confirmed':
    case 'refused':
      break;
  }
  throw new Error(`A consent prompt that is ${state.kind} cannot take the event ${event.kind}.`);
};

const heldTerminalEvent = (
  stderr: Writable,
  stdin: SecretInputStream,
  screensFor: (screen: TerminalScreen) => ConsentScreens,
  held: ProtectedTerminalMode,
  state: WaitingForTheTerminal | HoldingTheTerminal,
): Effect.Effect<ConsentEvent> => {
  switch (state.kind) {
    case 'nothing-shown':
    case 'step-ahead':
      return Effect.map(held.drained(), (drained): ConsentEvent => {
        if (drained.kind !== 'settled') stdin.destroy();
        return { kind: 'drained', drained };
      });
    case 'laying-out':
      return Effect.sync(
        (): ConsentEvent => ({
          kind: 'laid-out',
          screens: screensFor(screenOf(freshOutput(stderr))),
        }),
      );
    case 'fitting': {
      const { shown } = state.progress;
      return Effect.sync(
        (): ConsentEvent => ({
          kind: 'measured',
          view: typeof shown === 'string' ? viewOf(freshOutput(stderr)) : shown.view,
          now: viewOf(freshOutput(stderr)),
        }),
      );
    }
    case 'reading': {
      const { progress } = state;
      return Effect.map(
        whileReadable(
          stderr,
          { visible: state.counted, view: progress.shown.view },
          echoedAnswerAfterPrompt({
            stream: stdin,
            output: stderr,
            prompt: state.prompt,
            typedAheadShown: state.quiet.typedAheadShown,
            echo: echoFor(stderr, viewOf(stderr), progress.step.echo),
            byteLimit: typedAnswerByteLimit,
          }),
        ),
        (watched): ConsentEvent =>
          watched.kind === 'read'
            ? { kind: 'read', typed: watched.value, terms: watched.terms }
            : watched,
      );
    }
    case 'refusing-answer':
      return Effect.map(
        held.refusedAfterTheRead({
          refused: consentRefusalText(state.refusal),
          cancelled: cancelledAnswerMessage,
        }),
        (settled): ConsentEvent => ({ kind: 'refusal-settled', settled }),
      );
  }
};

const consentSteps = (
  stderr: Writable,
  stdin: SecretInputStream,
  screensFor: (screen: TerminalScreen) => ConsentScreens,
): Effect.Effect<ConsentAnswer> =>
  Effect.gen(function* () {
    let state: ConsentState = { kind: 'nothing-shown' };
    for (;;) {
      if (state.kind === 'confirmed') return 'confirmed';
      if (state.kind === 'refused') return state.answer;
      if (holdsTheTerminal(state)) {
        throw new Error(`A consent prompt was ${state.kind} without the terminal.`);
      }
      const waiting: WaitingForTheTerminal = state;
      state = yield* inRawTerminalMode(
        stdin,
        (nothingUnread): Effect.Effect<ConsentState> =>
          Effect.sync(() => {
            stdin.destroy();
            return consentTransition(waiting, { kind: 'terminal-unavailable', nothingUnread });
          }),
        (held): Effect.Effect<ConsentState> =>
          Effect.gen(function* () {
            let current: WaitingForTheTerminal | HoldingTheTerminal = waiting;
            for (;;) {
              const event = yield* heldTerminalEvent(stderr, stdin, screensFor, held, current);
              const next = consentTransition(current, event);
              if (!holdsTheTerminal(next)) return next;
              current = next;
            }
          }),
      );
    }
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
    const { wait } = input;
    const waitEnds = performance.now() + (wait?.milliseconds ?? 0);
    for (let notice: TermsText = literal(''); ; notice = shownAgainNotice) {
      const waitLeft = wait && { ...wait, milliseconds: waitEnds - performance.now() };
      if (waitLeft !== undefined && waitLeft.milliseconds <= 0) {
        return yield* refusalAfterProtectedRead({
          stream: input.stream,
          text: { refused: waitLeft.message, cancelled: cancelledAnswerMessage },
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
      const watched = yield* whileReadable(
        input.output,
        shown,
        readRawTerminalLine({
          ...input,
          prompt: `${notice}${input.prompt}`,
          wait: waitLeft,
          shownAs: { kind: 'echoed', ...echoFor(input.output, shown.view, input.echo) },
        }),
      );
      if (watched.kind === 'stopped-to-show-again') continue;
      const { value: typed, terms } = watched;
      switch (typed.kind) {
        case 'line':
          if (terms === 'readable') return typed.bytes;
          typed.bytes.fill(0);
          if (terms === 'maybe-hidden') continue;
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
