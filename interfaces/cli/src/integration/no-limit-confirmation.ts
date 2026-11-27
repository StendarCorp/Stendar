import { literal, type TermsText } from './terminal-terms.js';

export const noLimitFields = ['perActionNotional', 'rollingNotional', 'rollingCount'] as const;
export type NoLimitField = (typeof noLimitFields)[number];

interface NoLimitConfirmation {
  readonly flag: string;
  readonly optionKey: string;
  readonly phrase: string;
}

export const noLimitConfirmations = {
  perActionNotional: {
    flag: '--confirm-no-per-action-limit',
    optionKey: 'confirmNoPerActionLimit',
    phrase: 'no per-action limit',
  },
  rollingNotional: {
    flag: '--confirm-no-rolling-notional-limit',
    optionKey: 'confirmNoRollingNotionalLimit',
    phrase: 'no rolling notional limit',
  },
  rollingCount: {
    flag: '--confirm-no-rolling-count-limit',
    optionKey: 'confirmNoRollingCountLimit',
    phrase: 'no rolling count limit',
  },
} as const satisfies Readonly<Record<NoLimitField, NoLimitConfirmation>>;

export const confirmedNoLimitFields = (
  options: Readonly<Record<string, unknown>>,
): ReadonlySet<NoLimitField> =>
  new Set(noLimitFields.filter((field) => options[noLimitConfirmations[field].optionKey] === true));

const noLimitPhrasePrompts: Readonly<Record<NoLimitField, TermsText>> = {
  perActionNotional: literal(`Type ${noLimitConfirmations.perActionNotional.phrase} to allow it: `),
  rollingNotional: literal(`Type ${noLimitConfirmations.rollingNotional.phrase} to allow it: `),
  rollingCount: literal(`Type ${noLimitConfirmations.rollingCount.phrase} to allow it: `),
};

export const noLimitPhrasePrompt = (field: NoLimitField): TermsText => noLimitPhrasePrompts[field];

export const noLimitConfirmationRequired = (
  field: NoLimitField,
): { readonly code: string; readonly message: string } => ({
  code: 'NO_LIMIT_CONFIRMATION_REQUIRED',
  message: `No terminal can confirm ${noLimitConfirmations[field].phrase}. Pass ${noLimitConfirmations[field].flag} to confirm it.`,
});
