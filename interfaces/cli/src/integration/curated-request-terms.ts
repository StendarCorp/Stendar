import type { ControlChangeProposalV2WireSchema } from '@stendar/control/authority/control-changes';
import { compareDecimal, maxDecimal, type Decimal } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { Effect } from 'effect';
import { malformed, record, text, type AcceptanceConfirmation } from './curated-support.js';
import {
  acceptancePrompt,
  confirmationPhrase,
  confirmRequestAcceptance,
  refuseRequestAcceptance,
  stopPagingAnswer,
  type SummaryScreens,
  type ShownTerms,
  type TermsConfirmationRuntime,
} from './terms-confirmation.js';
import type { ShownRequester } from './request-requester.js';
import {
  brokenRows,
  counted,
  endText,
  filterText,
  fitsLaidOut,
  fullRow,
  isShortened,
  joined,
  joinedWith,
  listedRows,
  literal,
  numeral,
  shownRow,
  token,
  windowText,
  type Filter,
  type TermsText,
  type TerminalScreen,
} from './terminal-terms.js';

type Proposal = ReturnType<typeof ControlChangeProposalV2WireSchema.parse>;

type ShownKind =
  | 'issue_credential'
  | 'change_credential_scopes'
  | 'change_route_management_grant'
  | 'change_policy'
  | 'grant_emergency_authority';

export type ShownProposal = Extract<Proposal, { readonly kind: ShownKind }>;

type PolicyRule = Extract<
  Proposal,
  { readonly kind: 'change_policy' }
>['document']['rules'][number];

const ruleIndent = literal('  ');

const scopeRows = (scopes: readonly string[]): readonly TermsText[] =>
  scopes.map((scope) => shownRow(literal('Scope: '), scope));

interface FilterLabel {
  readonly one: TermsText;
  readonly many: TermsText;
}

const quotedFilterRows = (label: FilterLabel, filter: Filter<string>): readonly TermsText[] =>
  filter.kind === 'any'
    ? [joined(ruleIndent, label.many, literal(': any'))]
    : listedRows(joined(ruleIndent, label.one), filter, (value) => value);

const quotedFilters = (
  rule: PolicyRule,
): readonly { readonly label: FilterLabel; readonly filter: Filter<string> }[] => [
  {
    label: { one: literal('Effect type'), many: literal('Effect types') },
    filter: rule.match.effectTypes,
  },
  { label: { one: literal('Account'), many: literal('Accounts') }, filter: rule.match.accounts },
  {
    label: { one: literal('Instrument'), many: literal('Instruments') },
    filter: rule.match.instruments,
  },
];

const plainFilterRow = (label: TermsText, filter: Filter<string>): TermsText =>
  joined(ruleIndent, label, literal(': '), filterText(filter, token));

interface RuleLimit {
  readonly label: TermsText;
  readonly lowerLabel: TermsText;
  readonly text: TermsText;
}

const ruleLimit = (rule: PolicyRule): RuleLimit => {
  switch (rule.kind) {
    case 'effect_rule':
      return {
        label: literal('Per-action limit'),
        lowerLabel: literal('per-action limit'),
        text:
          rule.perActionLimit === undefined
            ? literal('none')
            : joined(
                literal('at most '),
                token(rule.perActionLimit.maximumWorstCaseNotional),
                literal(' USD worst case, else '),
                token(rule.perActionLimit.onExceed),
              ),
      };
    case 'rolling_budget':
      return {
        label: literal('Rolling budget'),
        lowerLabel: literal('rolling budget'),
        text: joined(
          literal('at most '),
          token(rule.maximumNotional),
          literal(' USD in any '),
          windowText(rule.windowMilliseconds),
          literal(', else '),
          token(rule.onExceed),
        ),
      };
    case 'velocity':
      return {
        label: literal('Velocity'),
        lowerLabel: literal('velocity'),
        text: joined(
          literal('at most '),
          counted(rule.maximumCount, 'action'),
          literal(' in any '),
          windowText(rule.windowMilliseconds),
          literal(', else '),
          token(rule.onExceed),
        ),
      };
  }
};

const ruleNumber = (index: number): TermsText => numeral(index + 1);

const resultOf = (rule: PolicyRule): TermsText | undefined =>
  rule.kind === 'effect_rule' ? token(rule.result) : undefined;

const resultRows = (rule: PolicyRule): readonly TermsText[] => {
  const result = resultOf(rule);
  return result === undefined ? [] : [joined(ruleIndent, literal('Result: '), result)];
};

const ruleRows = (rule: PolicyRule, index: number): readonly TermsText[] => {
  const limit = ruleLimit(rule);
  return [
    shownRow(joined(literal('Rule '), ruleNumber(index), literal(': ')), rule.name),
    ...resultRows(rule),
    joined(ruleIndent, limit.label, literal(': '), limit.text),
    ...quotedFilters(rule).flatMap(({ label, filter }) => quotedFilterRows(label, filter)),
    plainFilterRow(literal('Sides'), rule.match.sides),
    plainFilterRow(literal('Execution postures'), rule.match.executionPostures),
  ];
};

const countedFilter = (
  filter: Filter<string>,
  unit: 'effect type' | 'account' | 'instrument',
): TermsText =>
  filter.kind === 'any'
    ? joined(literal('any '), literal(unit))
    : counted(filter.values.length, unit);

const namedFilter = (filter: Filter<string>, label: FilterLabel): TermsText =>
  filter.kind === 'any'
    ? joined(literal('any '), label.one)
    : joined(label.many, literal(' '), filterText(filter, token));

const summaryRows = (rule: PolicyRule, index: number): readonly TermsText[] => {
  const limit = ruleLimit(rule);
  const result = resultOf(rule);
  return [
    joined(
      literal('Rule '),
      ruleNumber(index),
      literal(': '),
      joinedWith(
        [
          ...(result === undefined ? [] : [result]),
          joined(limit.lowerLabel, literal(': '), limit.text),
        ],
        '; ',
      ),
    ),
    joined(
      ruleIndent,
      literal('Matches '),
      joinedWith(
        [
          countedFilter(rule.match.effectTypes, 'effect type'),
          countedFilter(rule.match.accounts, 'account'),
          countedFilter(rule.match.instruments, 'instrument'),
          namedFilter(rule.match.sides, { one: literal('side'), many: literal('sides') }),
          namedFilter(rule.match.executionPostures, {
            one: literal('posture'),
            many: literal('postures'),
          }),
        ],
        '; ',
      ),
    ),
  ];
};

type EffectRule = Extract<PolicyRule, { readonly kind: 'effect_rule' }>;

interface AllowRule {
  readonly number: TermsText;
  readonly limit: Decimal | undefined;
}

const perActionLimitOf = (rule: EffectRule): Decimal | undefined =>
  rule.perActionLimit?.maximumWorstCaseNotional;

const allowRules = (rules: readonly PolicyRule[]): readonly AllowRule[] =>
  rules.flatMap((rule, index) =>
    rule.kind === 'effect_rule' && rule.result === 'allow'
      ? [{ number: ruleNumber(index), limit: perActionLimitOf(rule) }]
      : [],
  );

const largerLimit = (left: Decimal | undefined, right: Decimal | undefined): Decimal | undefined =>
  left === undefined || right === undefined ? undefined : maxDecimal(left, right);

const sameLimit = (left: Decimal | undefined, right: Decimal | undefined): boolean =>
  left === undefined || right === undefined ? left === right : compareDecimal(left, right) === 0;

const largestLimitText = (allowing: readonly [AllowRule, ...AllowRule[]]): TermsText => {
  const [first, ...rest] = allowing;
  const largest = rest.reduce((shown, { limit }) => largerLimit(shown, limit), first.limit);
  const atLargest = allowing.filter(({ limit }) => sameLimit(limit, largest));
  const numbers = joinedWith(
    atLargest.map(({ number }) => number),
    ', ',
  );
  return joined(
    largest === undefined
      ? literal('no limit')
      : joined(literal('at most '), token(largest), literal(' USD worst case')),
    literal(', '),
    atLargest.length === 1 ? literal('rule') : literal('rules'),
    literal(' '),
    numbers,
  );
};

const allowingRows = (rules: readonly PolicyRule[]): readonly TermsText[] => {
  const [first, ...rest] = allowRules(rules);
  if (first === undefined) return [literal('Rules that allow: none')];
  const allowing: readonly [AllowRule, ...AllowRule[]] = [first, ...rest];
  return [
    joined(
      literal('Rules that allow: '),
      joinedWith(
        allowing.map(({ number }) => number),
        ', ',
      ),
    ),
    joined(literal('Largest per-action limit of the allow rules: '), largestLimitText(allowing)),
  ];
};

const shortenedListRows = (requestId: string, rules: readonly PolicyRule[]): readonly TermsText[] =>
  rules.some((rule) => quotedFilters(rule).some(({ filter }) => isShortened(filter)))
    ? [
        literal('Some lists are shortened. To see every value, run:'),
        fullRow(literal('stendar requests show '), posixWord(requestId)),
      ]
    : [];

interface SummaryRange {
  readonly first: number;
  readonly end: number;
  readonly total: number;
}

interface SummaryLayout {
  readonly summaries: readonly (readonly TermsText[])[];
  readonly closing: readonly TermsText[];
  readonly screen: TerminalScreen;
}

interface PagedSummary {
  readonly pages: readonly SummaryRange[];
  readonly last: SummaryRange;
}

const withAcceptancePrompt = (rows: readonly string[]): readonly string[] => [
  ...rows,
  '',
  `${acceptancePrompt}${confirmationPhrase}`,
];

const rangeText = ({ first, end, total }: SummaryRange): TermsText =>
  joined(
    literal('rules '),
    numeral(first + 1),
    literal(' to '),
    numeral(end),
    literal(' of '),
    numeral(total),
  );

const summaryHeader = (range: SummaryRange): TermsText =>
  joined(literal('Rule summary: '), rangeText(range));

const nextPagePrompt = (range: SummaryRange): TermsText =>
  joined(
    literal('Press Enter to see '),
    rangeText(range),
    literal(`, or type ${stopPagingAnswer} to stop: `),
  );

const longestPagePrompt = (total: number): TermsText =>
  nextPagePrompt({ first: total - 1, end: total, total });

const summaryScreen = (layout: SummaryLayout, range: SummaryRange): readonly TermsText[] => [
  summaryHeader(range),
  ...layout.summaries.slice(range.first, range.end).flat(),
];

const lastScreenFits = (layout: SummaryLayout, range: SummaryRange): boolean =>
  fitsLaidOut(
    withAcceptancePrompt([...summaryScreen(layout, range), ...layout.closing]),
    layout.screen,
  );

const pageFits = (layout: SummaryLayout, range: SummaryRange): boolean =>
  fitsLaidOut(
    [...summaryScreen(layout, range), '', `${longestPagePrompt(range.total)}${stopPagingAnswer}`],
    layout.screen,
  );

const everyScreenFits = (layout: SummaryLayout, { pages, last }: PagedSummary): boolean =>
  pages.every((range) => pageFits(layout, range)) && lastScreenFits(layout, last);

const pagedSummary = (layout: SummaryLayout): PagedSummary => {
  const total = layout.summaries.length;
  let lastFirst = total - 1;
  while (lastFirst > 0 && lastScreenFits(layout, { first: lastFirst - 1, end: total, total })) {
    lastFirst -= 1;
  }
  const pages: SummaryRange[] = [];
  let first = 0;
  while (first < lastFirst) {
    let end = first + 1;
    while (end < lastFirst && pageFits(layout, { first, end: end + 1, total })) end += 1;
    pages.push({ first, end, total });
    first = end;
  }
  return { pages, last: { first: lastFirst, end: total, total } };
};

interface ShownRequest {
  readonly requestId: string;
  readonly readPrompt: unknown;
  readonly requester: ShownRequester;
}

type EmergencyGrant = Extract<ShownProposal, { readonly kind: 'grant_emergency_authority' }>;

const emergencyScopeRow = (scope: EmergencyGrant['scope']): TermsText => {
  switch (scope.kind) {
    case 'global':
      return literal('Scope: global');
    case 'workspace':
      return fullRow(literal('Scope: workspace '), scope.workspaceId);
    case 'connector':
      return fullRow(literal('Scope: connector '), scope.bindingId);
    case 'self':
      return fullRow(
        joined(literal('Scope: self, '), token(scope.principalKind), literal(' ')),
        scope.principalId,
      );
  }
};

const grantRecipient = ({ requestId, readPrompt, requester }: ShownRequest): string | undefined => {
  const prompt = record(readPrompt);
  if (text(prompt?.requestId) !== requestId) return undefined;
  const actor = record(prompt?.actor);
  const recipient = actor?.kind === 'human' ? text(actor.id) : undefined;
  return recipient !== undefined && requester.isPrincipal({ kind: 'human', id: recipient })
    ? recipient
    : undefined;
};

const emergencyTerms = (
  proposal: EmergencyGrant,
  request: ShownRequest,
): ShownTerms | undefined => {
  const recipient = grantRecipient(request);
  if (recipient === undefined) return undefined;
  const terms = [
    literal('Proposed emergency authority'),
    joined(literal('Capability: '), token(proposal.capability)),
    emergencyScopeRow(proposal.scope),
    fullRow(literal('Granted to: human '), recipient),
    joined(
      literal('Accepting lets this human use emergency '),
      token(proposal.capability),
      literal(' at this scope.'),
    ),
  ];
  return { kind: 'emergency-one-screen', termsFor: (screen) => brokenRows(terms, screen) };
};

const policyScreens = (
  rules: readonly PolicyRule[],
  closing: readonly TermsText[],
  requestId: string,
  screen: TerminalScreen,
): SummaryScreens | 'terminal-too-small' => {
  const details = [literal('Proposed policy'), ...rules.flatMap(ruleRows)];
  const footer = [...closing, ...shortenedListRows(requestId, rules)];
  if (rules.length === 0) {
    return fitsLaidOut(withAcceptancePrompt(footer), screen)
      ? { above: details, pages: [], last: footer }
      : 'terminal-too-small';
  }
  const layout: SummaryLayout = {
    summaries: rules.map(summaryRows),
    closing: [...allowingRows(rules), ...footer],
    screen,
  };
  const oneScreen = [literal('Rule summary'), ...layout.summaries.flat(), ...layout.closing];
  if (fitsLaidOut(withAcceptancePrompt(oneScreen), layout.screen)) {
    return { above: details, pages: [], last: oneScreen };
  }
  const paged = pagedSummary(layout);
  if (!everyScreenFits(layout, paged)) return 'terminal-too-small';
  const { pages, last } = paged;
  return {
    above: details,
    pages: pages.map((range, index) => ({
      terms: summaryScreen(layout, range),
      next: nextPagePrompt(pages[index + 1] ?? last),
    })),
    last: [...summaryScreen(layout, last), ...layout.closing],
  };
};

const policyTerms = (
  rules: readonly PolicyRule[],
  closing: readonly TermsText[],
  request: ShownRequest,
): ShownTerms => ({
  kind: 'summary',
  screensFor: (screen) => policyScreens(rules, closing, request.requestId, screen),
});

const termRows = (proposal: ShownProposal, request: ShownRequest): ShownTerms | undefined => {
  switch (proposal.kind) {
    case 'issue_credential':
      return {
        kind: 'one-screen',
        terms: [
          literal('Proposed credential'),
          joined(literal('Principal: '), token(proposal.principalKind)),
          shownRow(literal('Name: '), proposal.displayName),
          ...(proposal.osAccount === undefined
            ? []
            : [
                joined(
                  literal('OS account: '),
                  token(proposal.osAccount.name),
                  literal(' (uid '),
                  numeral(proposal.osAccount.uid),
                  literal(')'),
                ),
              ]),
          ...scopeRows(proposal.scopes),
          joined(literal('Expiry: '), endText(proposal.expiresAt)),
        ],
      };
    case 'change_credential_scopes':
      return {
        kind: 'one-screen',
        terms: [
          literal('Proposed credential scopes'),
          fullRow(literal('Credential: '), proposal.credentialId),
          ...scopeRows(proposal.scopes),
          literal('The credential keeps only these scopes.'),
        ],
      };
    case 'change_route_management_grant':
      return {
        kind: 'one-screen',
        terms: [
          literal('Proposed route management change'),
          joined(literal('Change: '), token(proposal.change), literal(' route management')),
          fullRow(literal('Human: '), proposal.targetHumanId),
        ],
      };
    case 'change_policy':
      return policyTerms(
        proposal.document.rules,
        [
          joined(literal('Default decision: '), token(proposal.document.defaultDecision)),
          joined(literal('Rules: '), numeral(proposal.document.rules.length)),
          literal('This policy replaces the current policy and all of its rules.'),
        ],
        request,
      );
    case 'grant_emergency_authority':
      return emergencyTerms(proposal, request);
  }
};

export const confirmRequestTermsAcceptance = (
  runtime: TermsConfirmationRuntime,
  input: {
    readonly requestId: string;
    readonly proposal: ShownProposal;
    readonly readPrompt: unknown;
    readonly requester: ShownRequester;
    readonly disclosures: readonly TermsText[];
  },
): Effect.Effect<AcceptanceConfirmation> =>
  Effect.gen(function* () {
    if (input.proposal.kind === 'grant_emergency_authority' && input.readPrompt === null) {
      return {
        kind: 'refused',
        exitCode: refuseRequestAcceptance(runtime, {
          requestId: input.requestId,
          confirmation: 'not-assignee',
          phrase: confirmationPhrase,
        }),
      };
    }
    const shown = termRows(input.proposal, {
      requestId: input.requestId,
      readPrompt: input.readPrompt,
      requester: input.requester,
    });
    if (shown === undefined) return { kind: 'refused', exitCode: malformed(runtime) };
    return yield* confirmRequestAcceptance(runtime, {
      requestId: input.requestId,
      proposal: input.proposal,
      requester: input.requester,
      ...shown,
      disclosures: input.disclosures,
      prompt: acceptancePrompt,
      phrase: confirmationPhrase,
    });
  });
