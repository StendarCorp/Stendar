import { Effect } from 'effect';
import {
  askConsent,
  consentOutcomeOf,
  consentRefusalText,
  oneScreen,
  phraseStep,
  type ConsentScreen,
  type ConsentStep,
  type ConsentScreens,
  type ConsentTerminal,
  type ConsentOutcome,
} from './consent-prompt.js';
import {
  output,
  type AcceptanceConfirmation,
  type CuratedRuntime,
  type RecordValue,
} from './curated-support.js';
import type { ShownRequester } from './request-requester.js';
import {
  standingAuthorizationPermissionInterrupt,
  type PermissionInterruptRefusal,
} from './standing-authorization-interrupt.js';
import {
  isTerminalOutput,
  joined,
  lines,
  literal,
  screenBelow,
  type TermsText,
  type TerminalScreen,
} from './terminal-terms.js';

class ShownTermsProof<Decision extends 'request' | 'proposal'> {
  readonly #decision: Decision;
  readonly #requestId: string;
  readonly #proposal: unknown;

  constructor(decision: Decision, requestId: string, proposal: unknown) {
    this.#decision = decision;
    this.#requestId = requestId;
    this.#proposal = proposal;
  }

  get decision(): Decision {
    return this.#decision;
  }

  get requestId(): string {
    return this.#requestId;
  }

  get proposal(): unknown {
    return this.#proposal;
  }
}

export type AcceptanceProof = ShownTermsProof<'request'>;

export type ApprovalProof = ShownTermsProof<'proposal'>;

export interface TermsConfirmationRuntime extends CuratedRuntime {
  readonly input?: ConsentTerminal;
  readonly afterOutput: (text: string) => void;
}

type TooSmall =
  | 'terminal-too-small'
  | 'emergency-terminal-too-small'
  | 'terms-terminal-too-small'
  | 'page-terminal-too-small';

export type TermsConfirmation = ConsentOutcome | TooSmall;

export type DeclinedConfirmation = Exclude<TermsConfirmation, 'confirmed'>;

export type DeclinedAcceptance = DeclinedConfirmation | 'kind-not-shown' | 'not-assignee';

interface TermsPage {
  readonly terms: readonly TermsText[];
  readonly next: TermsText;
}

export interface SummaryScreens {
  readonly above: readonly TermsText[];
  readonly pages: readonly TermsPage[];
  readonly last: readonly TermsText[];
}

export type ShownTerms =
  | {
      readonly kind: 'one-screen';
      readonly above?: readonly TermsText[];
      readonly terms: readonly TermsText[];
    }
  | {
      readonly kind: 'summary' | 'paged';
      readonly screensFor: (screen: TerminalScreen) => SummaryScreens | 'terminal-too-small';
    }
  | {
      readonly kind: 'emergency-one-screen';
      readonly termsFor: (screen: TerminalScreen) => readonly TermsText[];
    };

type ShownChoice = ShownTerms & {
  readonly disclosures: readonly TermsText[];
  readonly prompt: TermsText;
};

type ShownConfirmation = ShownChoice & { readonly phrase: string };

export const confirmationPhrase = 'yes';

export const acceptancePrompt = literal(
  `Accept this request? Type ${confirmationPhrase} to continue: `,
);

const nextPageAnswer = '';

export const stopPagingAnswer = 'no';

const paragraphBreak = literal('\n\n');

const shownText = (
  terms: readonly TermsText[],
  disclosures: readonly TermsText[],
  prompt: TermsText,
): TermsText =>
  joined(
    ...(terms.length > 0 ? [lines(terms), paragraphBreak] : []),
    ...disclosures.flatMap((disclosure) => [disclosure, paragraphBreak]),
    prompt,
  );

const rowsAbove = (rows: readonly TermsText[]): TermsText =>
  rows.length > 0 ? joined(lines(rows), literal('\n')) : literal('');

type AnswerStep = (terms: readonly TermsText[]) => ConsentStep;

const summaryScreens = (summary: SummaryScreens, answerStep: AnswerStep): ConsentScreen[] =>
  [
    ...summary.pages.map((page) => ({
      above: literal(''),
      steps: [
        {
          shown: joined(lines(page.terms), paragraphBreak, page.next),
          accepts: (answer: string) => answer === nextPageAnswer,
          echo: stopPagingAnswer,
        },
      ],
    })),
    {
      above: literal(''),
      steps: [answerStep(summary.last)],
    },
  ].map((screen, index) => (index === 0 ? { ...screen, above: rowsAbove(summary.above) } : screen));

interface ConsentView {
  readonly screensFor: (screen: TerminalScreen) => ConsentScreens;
  readonly tooSmall: TooSmall;
}

const consentView = (
  shown: ShownChoice,
  answer: (shown: TermsText) => ConsentStep,
): ConsentView => {
  const answerStep: AnswerStep = (terms) =>
    answer(shownText(terms, shown.disclosures, shown.prompt));
  switch (shown.kind) {
    case 'one-screen':
      return {
        tooSmall: 'terms-terminal-too-small',
        screensFor: () => [
          {
            above: rowsAbove(shown.above ?? []),
            steps: [answerStep(shown.terms)],
          },
        ],
      };
    case 'emergency-one-screen':
      return {
        tooSmall: 'emergency-terminal-too-small',
        screensFor: (screen) =>
          oneScreen([answerStep(shown.termsFor(screenBelow(shown.disclosures, screen)))]),
      };
    case 'summary':
    case 'paged':
      return {
        tooSmall: shown.kind === 'summary' ? 'terminal-too-small' : 'page-terminal-too-small',
        screensFor: (screen) => {
          const summary = shown.screensFor(screenBelow(shown.disclosures, screen));
          return summary === 'terminal-too-small' ? summary : summaryScreens(summary, answerStep);
        },
      };
  }
};

const askTerms = (
  runtime: TermsConfirmationRuntime,
  shown: ShownChoice,
  answer: (shown: TermsText) => ConsentStep,
): Effect.Effect<TermsConfirmation> => {
  const view = consentView(shown, answer);
  return Effect.map(askConsent(runtime, view.screensFor), (answer) => {
    const outcome = consentOutcomeOf(answer);
    return outcome === 'terminal-too-small' ? view.tooSmall : outcome;
  });
};

export const confirmTerms = (
  runtime: TermsConfirmationRuntime,
  shown: ShownConfirmation,
): Effect.Effect<TermsConfirmation> =>
  askTerms(runtime, shown, (terms) => phraseStep({ shown: terms, phrase: shown.phrase }));

type Decides = 'accept' | 'approve';

const declinedText = (
  confirmation: DeclinedAcceptance,
  phrase: string,
  decides: Decides,
): string => {
  switch (confirmation) {
    case 'declined':
      return `Run the command again and type ${phrase} to continue.`;
    case 'no-terminal':
      return `A person must ${decides} it at a terminal. Run the command at a terminal and type ${phrase}.`;
    case 'unreadable':
      return 'The terminal input could not be read.';
    case 'output-not-terminal':
      return 'The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.';
    case 'terminal-too-small':
      return "The terminal is too small to show each rule's result and limits on one screen with the prompt, or its window changed while the prompt was open. The prompt took no answer. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.";
    case 'emergency-terminal-too-small':
      return 'The terminal is too small to show the complete emergency authority terms, with every ID in full, on one screen with the prompt, or its window changed while the prompt was open. The prompt took no answer. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.';
    case 'page-terminal-too-small':
      return 'The terminal is too small to show a page of the terms with its prompt, or its window changed while the prompt was open. The prompt took no answer. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.';
    case 'terms-terminal-too-small':
      return consentRefusalText('terminal-too-small');
    case 'input-still-arriving':
    case 'answer-not-shown':
      return consentRefusalText(confirmation);
    case 'kind-not-shown':
      return 'This version of stendar cannot show the terms of this kind of request, so it cannot accept it. Run stendar requests show with the request ID to read it, or reject it with --reject.';
    case 'not-assignee':
      return 'Only the human the request is assigned to can accept it. Run stendar requests show with the request ID to see who that is.';
  }
};

export const reportDeclined = (
  runtime: TermsConfirmationRuntime,
  declined: {
    readonly result: RecordValue;
    readonly notDone: string;
    readonly confirmation: DeclinedAcceptance;
    readonly phrase: string;
    readonly decides?: Decides;
  },
): number => {
  output(runtime, declined.result);
  runtime.afterOutput(
    `${declined.notDone} ${declinedText(declined.confirmation, declined.phrase, declined.decides ?? 'accept')}\n`,
  );
  return 2;
};

export const refuseRequestAcceptance = (
  runtime: TermsConfirmationRuntime,
  refused: {
    readonly requestId: string;
    readonly confirmation: DeclinedAcceptance;
    readonly phrase: string;
  },
): number =>
  reportDeclined(runtime, {
    result: { kind: 'requests-decide-declined', requestId: refused.requestId },
    notDone: 'The request was not accepted.',
    confirmation: refused.confirmation,
    phrase: refused.phrase,
  });

export const confirmRequestAcceptance = (
  runtime: TermsConfirmationRuntime,
  shown: ShownConfirmation & {
    readonly requestId: string;
    readonly proposal: unknown;
    readonly requester: ShownRequester;
  },
): Effect.Effect<AcceptanceConfirmation> =>
  Effect.gen(function* () {
    const confirmation = yield* confirmTerms(runtime, {
      ...shown,
      disclosures: [shown.requester.row, ...shown.disclosures],
    });
    if (confirmation === 'confirmed') {
      return {
        kind: 'proceed',
        proof: new ShownTermsProof('request', shown.requestId, shown.proposal),
      };
    }
    return {
      kind: 'refused',
      exitCode: refuseRequestAcceptance(runtime, {
        requestId: shown.requestId,
        confirmation,
        phrase: shown.phrase,
      }),
    };
  });

export type StandingAuthorizationAcceptance =
  | { readonly kind: 'proceed'; readonly proof: AcceptanceProof }
  | { readonly kind: 'unavailable'; readonly confirmation: 'no-terminal' | 'output-not-terminal' }
  | { readonly kind: 'interrupted'; readonly refusal: PermissionInterruptRefusal };

export const unavailableTerminal = (
  terminal: { readonly stdinIsTTY: boolean } | undefined,
  stderr: object,
): 'no-terminal' | 'output-not-terminal' | undefined => {
  if (terminal?.stdinIsTTY !== true) return 'no-terminal';
  return isTerminalOutput(stderr) ? undefined : 'output-not-terminal';
};

export const confirmStandingAuthorizationAcceptance = (
  input: Omit<Parameters<typeof standingAuthorizationPermissionInterrupt>[0], 'expiryFilled'> & {
    readonly requestId: string;
    readonly proposal: unknown;
    readonly requester: ShownRequester;
  },
): Effect.Effect<StandingAuthorizationAcceptance> => {
  const unavailable = unavailableTerminal(input.terminal, input.stderr);
  if (unavailable !== undefined) {
    return Effect.succeed({ kind: 'unavailable', confirmation: unavailable });
  }
  return Effect.map(
    standingAuthorizationPermissionInterrupt({
      ...input,
      notices: [input.requester.row, ...input.notices],
      expiryFilled: false,
    }),
    (interrupted): StandingAuthorizationAcceptance => {
      if (interrupted.kind === 'confirmed') {
        return {
          kind: 'proceed',
          proof: new ShownTermsProof('request', input.requestId, input.proposal),
        };
      }
      if (interrupted.kind === 'shown-without-terminal') {
        return { kind: 'unavailable', confirmation: 'no-terminal' };
      }
      return { kind: 'interrupted', refusal: interrupted };
    },
  );
};

export const refuseProposalApproval = (
  runtime: TermsConfirmationRuntime,
  refused: {
    readonly actionId: string;
    readonly confirmation: DeclinedConfirmation;
    readonly phrase: string;
  },
): number =>
  reportDeclined(runtime, {
    result: { kind: 'proposals-decide-declined', actionId: refused.actionId },
    notDone: 'The proposal was not approved.',
    confirmation: refused.confirmation,
    phrase: refused.phrase,
    decides: 'approve',
  });

export type ApprovalConfirmation =
  | { readonly kind: 'proceed'; readonly proof: ApprovalProof }
  | { readonly kind: 'refused'; readonly exitCode: number };

export const confirmProposalApproval = (
  runtime: TermsConfirmationRuntime,
  shown: ShownConfirmation & { readonly actionId: string; readonly material: unknown },
): Effect.Effect<ApprovalConfirmation> =>
  Effect.gen(function* () {
    const confirmation = yield* confirmTerms(runtime, shown);
    if (confirmation === 'confirmed') {
      return {
        kind: 'proceed',
        proof: new ShownTermsProof('proposal', shown.actionId, shown.material),
      };
    }
    return {
      kind: 'refused',
      exitCode: refuseProposalApproval(runtime, {
        actionId: shown.actionId,
        confirmation,
        phrase: shown.phrase,
      }),
    };
  });

export const rejectAnswer = 'reject';

export const changesAnswer = 'changes';

export type ProposalAnswer =
  | { readonly kind: 'approved'; readonly proof: ApprovalProof }
  | { readonly kind: 'rejected' | 'changes_requested' | 'skipped' | 'stopped' }
  | {
      readonly kind: 'refused';
      readonly confirmation: Exclude<DeclinedConfirmation, 'declined'>;
    };

const answerKinds = new Map<string, 'approved' | 'rejected' | 'changes_requested'>([
  [confirmationPhrase, 'approved'],
  [rejectAnswer, 'rejected'],
  [changesAnswer, 'changes_requested'],
]);

const longestAnswer = [...answerKinds.keys()].reduce((longest, answer) =>
  answer.length > longest.length ? answer : longest,
);

export const answerProposal = (
  runtime: TermsConfirmationRuntime,
  shown: ShownChoice & {
    readonly actionId: string;
    readonly material: unknown;
  },
): Effect.Effect<ProposalAnswer> =>
  Effect.gen(function* () {
    const typed: string[] = [];
    const confirmation = yield* askTerms(runtime, shown, (terms) => ({
      shown: terms,
      accepts: (answer) => {
        typed.push(answer);
        return true;
      },
      echo: longestAnswer,
    }));
    if (confirmation === 'declined') return { kind: 'stopped' };
    if (confirmation !== 'confirmed') return { kind: 'refused', confirmation };
    const [answer] = typed;
    if (answer === undefined || typed.length !== 1)
      return { kind: 'refused', confirmation: 'unreadable' };
    const kind = answerKinds.get(answer);
    if (kind === 'approved') {
      return { kind, proof: new ShownTermsProof('proposal', shown.actionId, shown.material) };
    }
    return { kind: kind ?? 'skipped' };
  });

export const approvalRefusalText = (confirmation: DeclinedConfirmation): string =>
  declinedText(confirmation, confirmationPhrase, 'approve');
