import type { CardAnswer, CardDecidedOutcome } from '@stendar/control/authority/proposals';
import * as z from 'zod/mini';

import { APP_CARD_ANSWER_TOOL, type AppCard } from '../app-card.js';
import type { CardOutcome } from '../card-outcome.js';

export interface Advice {
  readonly tone: 'muted' | 'done' | 'warn';
  readonly text: string;
}

const saidByStendar = Symbol('Stendar said that this card may answer again');

interface Final {
  readonly kind: 'final';
  readonly advice: Advice;
}

export interface Again {
  readonly kind: 'again';
  readonly advice: Advice;
  readonly [saidByStendar]: true;
}

export type Ruling = Final | Again;

export interface SentAnswer {
  readonly card: AppCard;
  readonly decision: CardAnswer;
}

type Commands = AppCard['commands'];
type Rule<Result extends Ruling> = (commands: Commands) => Result;
type NotDecidedReason = Extract<CardOutcome, { readonly kind: 'not_decided' }>['reason'];
type RetryableReason = 'not_sent' | 'clock_uncertain' | 'unknown';

export interface Rulings {
  readonly decided: Readonly<Record<CardDecidedOutcome, Rule<Final>>>;
  readonly not_decided: {
    readonly [Reason in NotDecidedReason]: Rule<Reason extends RetryableReason ? Again : Final>;
  };
  readonly outcome_unknown: Rule<Final>;
}

const final =
  (tone: Advice['tone'], text: (commands: Commands) => string): Rule<Final> =>
  (commands) => ({ kind: 'final', advice: { tone, text: text(commands) } });

const again: Rule<Again> = ({ decide }) => ({
  kind: 'again',
  advice: {
    tone: 'warn',
    text: `Stendar reported no decision for this answer. You can answer again, or decide with \`${decide}\`.`,
  },
  [saidByStendar]: true,
});

const decideElsewhere = final(
  'warn',
  ({ decide }) =>
    `This answer decided nothing. Decide with \`${decide}\` or in your messaging channel.`,
);

const cardIsOver = final(
  'warn',
  ({ show, decide }) =>
    `This card can no longer decide this action. Run \`${show}\` to see where it stands. If it still waits for you, decide with \`${decide}\`.`,
);

const RULINGS: Rulings = {
  decided: {
    approved_once: final('done', () => 'Approved. Stendar runs this action once.'),
    rejected: final('done', () => 'Rejected. Stendar will not run this action.'),
  },
  not_decided: {
    not_sent: again,
    clock_uncertain: again,
    unknown: again,
    not_shown: cardIsOver,
    not_asking: cardIsOver,
    dismissed: decideElsewhere,
    stale: decideElsewhere,
    emergency_stop: decideElsewhere,
    policy_denied: decideElsewhere,
    above_cap: final(
      'warn',
      ({ decide }) =>
        `This trade is above your card approval cap. To approve it, run \`${decide}\` or use your messaging channel.`,
    ),
  },
  outcome_unknown: final(
    'warn',
    ({ show }) =>
      `Stendar could not confirm your answer, so it may have been recorded. Run \`${show}\` to see whether it decided the action.`,
  ),
};

const DECIDES = {
  approve: 'approved_once',
  reject: 'rejected',
} as const satisfies Record<CardAnswer, CardDecidedOutcome>;

const notDecidedReason = z.custom<NotDecidedReason>(
  (reason) => typeof reason === 'string' && Object.hasOwn(RULINGS.not_decided, reason),
);

const replyTo = ({ card, decision }: SentAnswer) => {
  const answer = {
    tool: z.literal(APP_CARD_ANSWER_TOOL),
    outcome: z.literal('succeeded'),
  };
  return z.object({
    error: z.optional(z.undefined()),
    result: z.object({
      isError: z.optional(z.literal(false)),
      structuredContent: z
        .union([
          z.object({
            ...answer,
            card: z.object({
              kind: z.literal('decided'),
              outcome: z.literal(DECIDES[decision]),
              action: z.object({ actionId: z.literal(card.actionId) }),
            }),
          }),
          z.object({
            ...answer,
            card: z.object({ kind: z.literal('not_decided'), reason: notDecidedReason }),
            next: z.object({ command: z.literal(card.commands.decide) }),
          }),
          z.object({
            ...answer,
            card: z.object({ kind: z.literal('not_decided'), reason: z.literal('not_shown') }),
          }),
          z.object({ ...answer, card: z.object({ kind: z.literal('outcome_unknown') }) }),
        ])
        .brand<'said by Stendar'>(),
    }),
  });
};

export type StendarReply = z.infer<ReturnType<typeof replyTo>>['result']['structuredContent'];

const ruleFor = (reply: StendarReply | undefined): Rule<Ruling> => {
  switch (reply?.card.kind) {
    case 'decided':
      return RULINGS.decided[reply.card.outcome];
    case 'not_decided':
      return RULINGS.not_decided[reply.card.reason];
    case 'outcome_unknown':
    case undefined:
      return RULINGS.outcome_unknown;
  }
};

export const rulingOn = (reply: unknown, sent: SentAnswer): Ruling =>
  ruleFor(replyTo(sent).safeParse(reply).data?.result.structuredContent)(sent.card.commands);

export const adviceWhileSending = ({ commands }: AppCard): Advice => ({
  tone: 'muted',
  text: `Sending your answer. If this does not change, run \`${commands.show}\` to see whether it decided the action.`,
});
