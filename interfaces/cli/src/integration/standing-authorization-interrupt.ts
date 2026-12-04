import { Effect } from 'effect';
import type { Writable } from 'node:stream';
import { StandingAuthorizationDocumentWireSchema } from '@stendar/control/authority/standing-authorizations';
import {
  askConsent,
  consentOutcomeOf,
  consentRefusalText,
  phraseStep,
  type ConsentOutcome,
} from './consent-prompt.js';
import type { ConnectionsInput } from './curated-connections.js';
import type { RecordValue } from './curated-support.js';
import {
  noLimitConfirmationRequired,
  noLimitConfirmations,
  noLimitFields,
  noLimitPhrasePrompt,
  type NoLimitField,
} from './no-limit-confirmation.js';
import {
  counted,
  endText,
  filterText,
  isShortened,
  joined,
  lines,
  listedRows,
  literal,
  numeral,
  shownListLimit,
  shownRow,
  token,
  windowText,
  type Filter,
  type TermsText,
} from './terminal-terms.js';

export type StandingDocument = ReturnType<typeof StandingAuthorizationDocumentWireSchema.parse>;

const agentShellUseSentence = literal(
  'Any agent with a shell on this OS account can use this standing authorization.',
);

const defaultLifetimeDays = 30;
const dayMilliseconds = 86_400_000;

export const requireStandingAuthorizationLimits = (document: RecordValue): RecordValue => {
  for (const field of noLimitFields) {
    if (!(field in document)) {
      throw new Error(
        `The standing authorization file has no ${field}. Write a bounded ${field} or {"kind":"unbounded"}.`,
      );
    }
  }
  return document;
};

export const withDefaultExpiry = (
  document: RecordValue,
  nowMilliseconds: number,
): { readonly document: RecordValue; readonly expiryFilled: boolean } =>
  'expiry' in document
    ? { document, expiryFilled: false }
    : {
        document: {
          ...document,
          expiry: {
            kind: 'at',
            expiresAt: new Date(
              nowMilliseconds + defaultLifetimeDays * dayMilliseconds,
            ).toISOString(),
          },
        },
        expiryFilled: true,
      };

const filterSummary = <T>(label: TermsText, filter: Filter<T>): TermsText => {
  if (filter.kind === 'any') return joined(label, literal(': any'));
  const listed = numeral(filter.values.length);
  return isShortened(filter)
    ? joined(
        label,
        literal(': '),
        listed,
        literal(' listed, '),
        numeral(shownListLimit),
        literal(' shown above'),
      )
    : joined(label, literal(': '), listed, literal(' listed above'));
};

const expiryLines = (document: StandingDocument, expiryFilled: boolean): readonly TermsText[] => {
  if (document.expiry.kind === 'no_expiry') return [literal('Expiry: no expiry')];
  return [
    joined(literal('Expiry: '), endText(document.expiry.expiresAt)),
    ...(expiryFilled
      ? [
          joined(
            literal('The file has no expiry, so the grant ends '),
            numeral(defaultLifetimeDays),
            literal(' days from now.'),
          ),
        ]
      : []),
  ];
};

const listedAboveLines = (document: StandingDocument): readonly TermsText[] => [
  literal('Standing authorization'),
  ...listedRows(literal('Account'), document.accounts, (value) => value),
  ...listedRows(literal('Instrument'), document.instruments, (value) => value),
  ...listedRows(
    literal('Binding'),
    document.executionBindings,
    (binding) => binding.bindingId,
    (binding) => joined(literal(' revision '), numeral(binding.revision)),
  ),
];

const noLimit = literal('no limit');

const summaryLines = (document: StandingDocument, expiryFilled: boolean): readonly TermsText[] => [
  filterSummary(literal('Accounts'), document.accounts),
  filterSummary(literal('Instruments'), document.instruments),
  filterSummary(literal('Execution bindings'), document.executionBindings),
  joined(literal('Sides: '), filterText(document.sides, token)),
  joined(literal('Execution postures: '), filterText(document.executionPostures, token)),
  joined(
    literal('Per-action notional: '),
    document.perActionNotional.kind === 'bounded'
      ? joined(literal('at most '), token(document.perActionNotional.amount), literal(' USD'))
      : noLimit,
  ),
  joined(
    literal('Rolling notional: '),
    document.rollingNotional.kind === 'bounded'
      ? joined(
          literal('at most '),
          token(document.rollingNotional.amount),
          literal(' USD in any '),
          windowText(document.rollingNotional.windowMilliseconds),
        )
      : noLimit,
  ),
  joined(
    literal('Rolling count: '),
    document.rollingCount.kind === 'bounded'
      ? joined(
          literal('at most '),
          counted(document.rollingCount.count, 'action'),
          literal(' in any '),
          windowText(document.rollingCount.windowMilliseconds),
        )
      : noLimit,
  ),
  joined(
    literal('Uncertainty: '),
    document.uncertainty.kind === 'bounded'
      ? joined(
          literal('up to '),
          token(document.uncertainty.notional),
          literal(' USD for '),
          windowText(document.uncertainty.graceMilliseconds),
        )
      : token(document.uncertainty.kind),
  ),
  ...expiryLines(document, expiryFilled),
  shownRow(literal('Effect: '), document.effectType),
  shownRow(
    joined(literal('Subject: '), token(document.subject.principalKind), literal(' ')),
    document.subject.principalId,
  ),
  shownRow(literal('Workspace: '), document.workspaceId),
  agentShellUseSentence,
];

const confirmationWord = 'yes';

export type PermissionInterruptTerminal = Pick<ConnectionsInput, 'stdin' | 'stdinIsTTY'>;

type PermissionInterruptOutcome =
  | { readonly kind: 'confirmed' }
  | { readonly kind: 'shown-without-terminal' }
  | { readonly kind: Exclude<ConsentOutcome, 'confirmed' | 'no-terminal'> }
  | { readonly kind: 'no-limit-confirmation-required'; readonly field: NoLimitField };

export type PermissionInterruptRefusal = Exclude<
  PermissionInterruptOutcome,
  { readonly kind: 'confirmed' | 'shown-without-terminal' }
>;

export type StandingDocumentRead =
  | { readonly kind: 'document'; readonly document: StandingDocument }
  | { readonly kind: 'invalid'; readonly fields: readonly string[] };

export const standingAuthorizationDocument = (value: unknown): StandingDocumentRead => {
  const parsed = StandingAuthorizationDocumentWireSchema.safeParse(value);
  if (parsed.success) return { kind: 'document', document: parsed.data };
  const fields = parsed.error.issues.map((issue) =>
    issue.path.length === 0 ? 'document' : issue.path.join('.'),
  );
  return { kind: 'invalid', fields: [...new Set(fields)] };
};

export const requireStandingAuthorizationDocument = (document: RecordValue): StandingDocument => {
  const read = standingAuthorizationDocument(document);
  if (read.kind === 'invalid') {
    throw new Error(
      `The standing authorization file is not a valid standing authorization at ${read.fields.join(', ')}.`,
    );
  }
  return read.document;
};

export const standingAuthorizationPermissionInterrupt = (input: {
  readonly document: StandingDocument;
  readonly expiryFilled: boolean;
  readonly stderr: Writable;
  readonly terminal: PermissionInterruptTerminal | undefined;
  readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
  readonly question: TermsText;
  readonly notices: readonly TermsText[];
}): Effect.Effect<PermissionInterruptOutcome> => {
  const { document } = input;
  const above = joined(lines(listedAboveLines(document)), literal('\n'));
  const terms = joined(
    lines([...summaryLines(document, input.expiryFilled), ...input.notices]),
    literal('\n'),
  );
  const unconfirmed = noLimitFields.filter(
    (field) => document[field].kind === 'unbounded' && !input.confirmedNoLimit.has(field),
  );
  if (input.terminal?.stdinIsTTY !== true) {
    input.stderr.write(`${above}${terms}`);
    const [field] = unconfirmed;
    return Effect.succeed(
      field === undefined
        ? { kind: 'shown-without-terminal' }
        : { kind: 'no-limit-confirmation-required', field },
    );
  }
  const steps = [
    ...unconfirmed.map((field) =>
      phraseStep({
        shown: noLimitPhrasePrompt(field),
        phrase: noLimitConfirmations[field].phrase,
      }),
    ),
    phraseStep({
      shown: joined(input.question, literal(` Type ${confirmationWord} to continue: `)),
      phrase: confirmationWord,
    }),
  ].map((step, index) => (index === 0 ? { ...step, shown: joined(terms, step.shown) } : step));
  return Effect.map(
    askConsent({ stderr: input.stderr, input: input.terminal }, () => [{ above, steps }]),
    (answer): PermissionInterruptOutcome => {
      const outcome = consentOutcomeOf(answer);
      if (outcome === 'confirmed') return { kind: 'confirmed' };
      return { kind: outcome === 'no-terminal' ? 'declined' : outcome };
    },
  );
};

export const permissionInterruptRefusal = (
  outcome: PermissionInterruptRefusal,
): { readonly code: string; readonly message: string } => {
  switch (outcome.kind) {
    case 'declined':
      return {
        code: 'STANDING_AUTHORIZATION_DECLINED',
        message: 'The standing authorization was not confirmed.',
      };
    case 'unreadable':
      return {
        code: 'STANDING_AUTHORIZATION_DECLINED',
        message: 'The terminal input could not be read.',
      };
    case 'output-not-terminal':
    case 'terminal-too-small':
    case 'input-still-arriving':
    case 'answer-not-shown':
      return {
        code: 'STANDING_AUTHORIZATION_DECLINED',
        message: `The standing authorization was not confirmed. ${consentRefusalText(outcome.kind)}`,
      };
    case 'no-limit-confirmation-required':
      return noLimitConfirmationRequired(outcome.field);
  }
};
