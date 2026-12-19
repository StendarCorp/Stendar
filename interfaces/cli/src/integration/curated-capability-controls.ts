import { isDeepStrictEqual } from 'node:util';
import type { Command } from 'commander';
import {
  CAPABILITY_CONTROL_DOCUMENT_FIELDS,
  CAPABILITY_CONTROL_FIELDS,
  CAPABILITY_CONTROL_PARAMETERS,
  CapabilityControlsChangeDocumentWireSchema,
  CapabilityControlsDocumentSchema,
  ConnectionBindingIdSchema,
  WorstPriceMarginSchema,
  capabilityControlsDecisionNotes,
  worstPriceMarginFromPercent,
  worstPriceMarginPercent,
  type CapabilityControlDocumentField,
  type CapabilityControlField,
  type CapabilityControlsChangeDocument,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import {
  ControlChangeDecisionMaterialWireSchema,
  type ControlChangeProposalV2WireSchema,
} from '@stendar/control/authority/control-changes';
import {
  capabilityControlsNarrowContract,
  capabilityControlsReadContract,
} from '@stendar/control/authority/provider-operations';
import { controlChangeCreateContract } from '@stendar/control/authority/operations';
import { DecimalSchema } from '@stendar/control/contracts';
import { posixWord } from '@stendar/control/contracts/shell-words';
import { Effect } from 'effect';
import {
  type AcceptanceConfirmation,
  changeState,
  containsSecretField,
  contractExitCode,
  type ControlChangeAcceptance,
  createAndAcceptControlChange,
  type CuratedBinder,
  type CuratedConnection,
  documentFromFile,
  durableIdentity,
  durationMilliseconds,
  malformed,
  output,
  record,
  type RecordValue,
  refused,
  refusedByContract,
  reportControlChangeAcceptance,
  secretFd,
  succeededOrReported,
  text,
} from './curated-support.js';
import { integrationExitCodes } from './execute.js';
import {
  confirmRequestAcceptance,
  confirmTerms,
  refuseRequestAcceptance,
  reportDeclined,
  type DeclinedConfirmation,
  type TermsConfirmation,
  type TermsConfirmationRuntime,
} from './terms-confirmation.js';
import type { ShownRequester } from './request-requester.js';
import { joined, literal, numeral, token, type TermsText } from './terminal-terms.js';

type ChangeDocument = CapabilityControlsChangeDocument;

type Limits = CapabilityControlsDocument['limits'];

type Disclosure = ReturnType<typeof capabilityControlsDecisionNotes>['disclosures'][number];

export type CapabilityControlsCommand =
  | { readonly kind: 'capability-controls-show'; readonly bindingId: string }
  | {
      readonly kind: 'capability-controls-enable-live';
      readonly bindingId: string;
      readonly document: ChangeDocument;
    }
  | {
      readonly kind: 'capability-controls-request';
      readonly bindingId: string;
      readonly document: ChangeDocument;
    }
  | {
      readonly kind: 'capability-controls-narrow';
      readonly bindingId: string;
      readonly document: ChangeDocument;
    }
  | { readonly kind: 'capability-controls-disable'; readonly bindingId: string };

export type CapabilityControlsRuntime = TermsConfirmationRuntime;

const capabilityControlsCommandKinds: ReadonlySet<string> = new Set<
  CapabilityControlsCommand['kind']
>([
  'capability-controls-show',
  'capability-controls-enable-live',
  'capability-controls-request',
  'capability-controls-narrow',
  'capability-controls-disable',
]);

export const isCapabilityControlsCommand = (command: {
  readonly kind: string;
}): command is CapabilityControlsCommand => capabilityControlsCommandKinds.has(command.kind);

const confirmationWord = 'enable';
const confirmationPrompt = literal(`Type ${confirmationWord} to continue: `);
const orderTypes = CapabilityControlsDocumentSchema.shape.liveOrderTypes.element.options;

const alternatives = (values: readonly string[]): string =>
  values.length <= 2
    ? values.join(' or ')
    : `${values.slice(0, -1).join(', ')}, or ${values.at(-1) ?? ''}`;

const compareByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const sortedUnique = <T extends string>(values: readonly T[]): T[] =>
  [...new Set(values)].sort(compareByCodeUnit);

const listEntries = (value: string): string[] => value.split(',').map((entry) => entry.trim());

const connectionBindingId = (value: unknown): string => {
  const bindingId = text(value);
  if (bindingId === undefined || !ConnectionBindingIdSchema.safeParse(bindingId).success) {
    throw new Error('The binding ID must be con_ followed by 32 lowercase hex characters.');
  }
  return bindingId;
};

const anyBindingId = (value: unknown): string => {
  const bindingId = text(value);
  if (bindingId === undefined) throw new Error('A binding ID is required.');
  return bindingId;
};

const orderTypesFrom = (value: unknown): CapabilityControlsDocument['liveOrderTypes'] => {
  const raw = text(value);
  const entries = raw === undefined ? [] : listEntries(raw);
  const parsed = entries.map((entry) => orderTypes.find((orderType) => orderType === entry));
  if (entries.length === 0 || parsed.some((entry) => entry === undefined)) {
    throw new Error(
      `--order-types must list ${alternatives(orderTypes)}, or both, separated by commas.`,
    );
  }
  return sortedUnique(parsed.filter((entry) => entry !== undefined));
};

const instrumentsFrom = (source: RecordValue): CapabilityControlsDocument['instruments'] => {
  const raw = text(source.instruments);
  const anyInstrument = source.anyInstrument === true;
  if (anyInstrument && raw === undefined) return { kind: 'any' };
  if (anyInstrument || raw === undefined) {
    throw new Error('Choose exactly one of --instruments or --any-instrument.');
  }
  const instrumentIds = sortedUnique(listEntries(raw));
  const parsed = CapabilityControlsDocumentSchema.shape.instruments.safeParse({
    kind: 'list',
    instrumentIds,
  });
  if (!parsed.success) {
    throw new Error('--instruments must list product IDs such as BTC-USD, separated by commas.');
  }
  return parsed.data;
};

const amountFrom = (value: string, message: string) => {
  const parsed = DecimalSchema.safeParse(value);
  if (!parsed.success) throw new Error(message);
  return parsed.data;
};

const windowFrom = (value: string, message: string): number => {
  const milliseconds = durationMilliseconds(value);
  if (milliseconds === undefined) throw new Error(message);
  return milliseconds;
};

const windowed = (value: unknown, flag: string, unit: string) => {
  const message = `${flag} must be unbounded or <${unit}>/<duration>, such as 500/1d.`;
  const raw = text(value);
  if (raw === undefined) throw new Error(message);
  if (raw === 'unbounded') return { kind: 'unbounded' as const };
  const [amount, window, ...rest] = raw.split('/');
  if (amount === undefined || window === undefined || rest.length > 0) throw new Error(message);
  return { kind: 'value' as const, amount, windowMilliseconds: windowFrom(window, message) };
};

const perOrderFrom = (value: unknown): Limits['perOrderNotional'] => {
  const message = '--per-order must be unbounded or a decimal amount such as 250.';
  const raw = text(value);
  if (raw === undefined) throw new Error(message);
  if (raw === 'unbounded') return { kind: 'unbounded' };
  return { kind: 'value', notional: amountFrom(raw, message) };
};

const rollingNotionalFrom = (value: unknown): Limits['rollingNotional'] => {
  const limit = windowed(value, '--rolling-notional', 'amount');
  if (limit.kind === 'unbounded') return limit;
  return {
    kind: 'value',
    notional: amountFrom(
      limit.amount,
      '--rolling-notional must use a decimal amount such as 500/1d.',
    ),
    windowMilliseconds: limit.windowMilliseconds,
  };
};

const rollingOrderCountFrom = (value: unknown): Limits['rollingOrderCount'] => {
  const limit = windowed(value, '--rolling-orders', 'count');
  if (limit.kind === 'unbounded') return limit;
  const count = /^[1-9][0-9]*$/u.test(limit.amount) ? Number(limit.amount) : undefined;
  if (count === undefined || !Number.isSafeInteger(count)) {
    throw new Error('--rolling-orders must use a positive whole count such as 20/1d.');
  }
  return { kind: 'value', count, windowMilliseconds: limit.windowMilliseconds };
};

const marginMessage =
  '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.';

const marginFrom = (
  value: unknown,
): { readonly worstPriceMargin?: CapabilityControlsDocument['worstPriceMargin'] } => {
  const raw = text(value);
  if (raw === undefined) return {};
  const percent = raw.endsWith('%');
  const amount = DecimalSchema.safeParse(percent ? raw.slice(0, -1) : raw);
  if (!amount.success) throw new Error(marginMessage);
  const decimal = percent ? worstPriceMarginFromPercent(amount.data) : amount.data;
  const margin = WorstPriceMarginSchema.safeParse(decimal);
  if (!margin.success) throw new Error(marginMessage);
  return { worstPriceMargin: margin.data };
};

const enabledDocumentFrom = (options: unknown): ChangeDocument => {
  const source = record(options) ?? {};
  return {
    liveExecutionEnabled: true,
    allowLiveTrading: true,
    liveOrderTypes: orderTypesFrom(source.orderTypes),
    instruments: instrumentsFrom(source),
    limits: {
      perOrderNotional: perOrderFrom(source.perOrder),
      rollingNotional: rollingNotionalFrom(source.rollingNotional),
      rollingOrderCount: rollingOrderCountFrom(source.rollingOrders),
    },
    weakRecovery: source.acceptWeakRecovery === true ? 'accepted' : 'refused',
    ...marginFrom(source.worstPriceMargin),
  };
};

const unreadableDocument =
  '--document must name a JSON file holding one capability controls document.';

const wireDocumentFrom = (options: unknown): ChangeDocument => {
  let document: RecordValue;
  try {
    document = documentFromFile(record(options)?.document);
  } catch (cause) {
    throw new Error(unreadableDocument, { cause });
  }
  const parsed = CapabilityControlsChangeDocumentWireSchema.safeParse(document);
  if (!parsed.success) throw new Error(unreadableDocument);
  return parsed.data;
};

export const registerCapabilityControlsCommands = (
  program: Command,
  bind: CuratedBinder<CapabilityControlsCommand>,
): void => {
  const controls = program
    .command('capability-controls')
    .description('Show, enable, request, narrow, and disable live capability controls');
  bind(controls.command('show <bindingId>').option('--secret-fd <fd>'), (bindingId, options) => ({
    command: { kind: 'capability-controls-show', bindingId: anyBindingId(bindingId) },
    secretFd: secretFd(options),
  }));
  bind(
    controls
      .command('enable-live <bindingId>')
      .option('--order-types <limit,market>')
      .option('--instruments <BTC-USD,...>')
      .option('--any-instrument')
      .option('--per-order <amount|unbounded>')
      .option('--rolling-notional <amount/duration|unbounded>')
      .option('--rolling-orders <count/duration|unbounded>')
      .option('--accept-weak-recovery', 'accept weak recovery; without it the controls refuse it')
      .option(
        '--worst-price-margin <percent|decimal>',
        'how far past the live price Stendar sets a market order worst price; without it the current margin stays',
      )
      .option('--secret-fd <fd>'),
    (bindingId, options) => ({
      command: {
        kind: 'capability-controls-enable-live',
        bindingId: connectionBindingId(bindingId),
        document: enabledDocumentFrom(options),
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    controls.command('request <bindingId>').option('--document <file>').option('--secret-fd <fd>'),
    (bindingId, options) => ({
      command: {
        kind: 'capability-controls-request',
        bindingId: connectionBindingId(bindingId),
        document: wireDocumentFrom(options),
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    controls.command('narrow <bindingId>').option('--document <file>').option('--secret-fd <fd>'),
    (bindingId, options) => ({
      command: {
        kind: 'capability-controls-narrow',
        bindingId: connectionBindingId(bindingId),
        document: wireDocumentFrom(options),
      },
      secretFd: secretFd(options),
    }),
  );
  bind(
    controls.command('disable <bindingId>').option('--secret-fd <fd>'),
    (bindingId, options) => ({
      command: { kind: 'capability-controls-disable', bindingId: connectionBindingId(bindingId) },
      secretFd: secretFd(options),
    }),
  );
};

type CurrentControls =
  | {
      readonly kind: 'controls';
      readonly document: CapabilityControlsDocument;
      readonly version: number;
    }
  | { readonly kind: 'answered'; readonly result: RecordValue }
  | { readonly kind: 'binding-without-controls'; readonly result: RecordValue }
  | { readonly kind: 'malformed' };

const bindingWithoutControlsExitCode = integrationExitCodes.rejection;

type ReadOutput = ReturnType<typeof capabilityControlsReadContract.output.parse>;

type NarrowOutput = ReturnType<typeof capabilityControlsNarrowContract.output.parse>;

const readOutputKinds: Readonly<Record<ReadOutput['kind'], true>> = { controls: true };

const narrowOutputKinds: Readonly<Record<NarrowOutput['kind'], true>> = {
  narrowed: true,
  version_conflict: true,
  not_narrower: true,
};

type UnusableControls = Exclude<CurrentControls, { readonly kind: 'controls' }>;

const otherAnswer = (
  response: unknown,
  contractKinds: Readonly<Record<string, true>>,
): UnusableControls => {
  const result = record(response);
  if (result === undefined || containsSecretField(result)) return { kind: 'malformed' };
  const kind = text(result.kind);
  return kind === undefined || Object.hasOwn(contractKinds, kind)
    ? { kind: 'malformed' }
    : { kind: 'answered', result };
};

const readControls = (
  connection: CuratedConnection,
  bindingId: string,
): Effect.Effect<CurrentControls, unknown> =>
  Effect.gen(function* () {
    const response = yield* changeState(
      connection,
      succeededOrReported,
      capabilityControlsReadContract.operationId,
      { bindingIds: [bindingId] },
    );
    const parsed = capabilityControlsReadContract.output.safeParse(response);
    if (!parsed.success) {
      return otherAnswer(response, readOutputKinds);
    }
    const [entry, ...rest] = parsed.data.controls;
    if (entry === undefined || rest.length > 0 || entry.bindingId !== bindingId) {
      return { kind: 'malformed' };
    }
    if (entry.kind === 'none') return { kind: 'binding-without-controls', result: parsed.data };
    return { kind: 'controls', document: entry.document, version: entry.version };
  });

const formatWindow = (milliseconds: number): string => {
  if (milliseconds % 86_400_000 === 0) return `${String(milliseconds / 86_400_000)}d`;
  if (milliseconds % 3_600_000 === 0) return `${String(milliseconds / 3_600_000)}h`;
  if (milliseconds % 60_000 === 0) return `${String(milliseconds / 60_000)}m`;
  return `${String(milliseconds)}ms`;
};

const listText = (values: readonly string[]): string =>
  values.length === 0 ? 'none' : values.join(',');

const limitText = (limit: ChangeDocument['limits'][keyof ChangeDocument['limits']]): string => {
  if (limit.kind !== 'value') return limit.kind;
  const amount = 'notional' in limit ? limit.notional : String(limit.count);
  return 'windowMilliseconds' in limit
    ? `${amount}/${formatWindow(limit.windowMilliseconds)}`
    : amount;
};

type CapabilityControlParameter = (typeof CAPABILITY_CONTROL_PARAMETERS)[number];

const parameterText: Readonly<
  Record<CapabilityControlParameter, (document: ChangeDocument) => string>
> = {
  worstPriceMargin: ({ worstPriceMargin }) =>
    worstPriceMargin === undefined ? 'unchanged' : `${worstPriceMarginPercent(worstPriceMargin)}%`,
};

const fieldText: Readonly<
  Record<CapabilityControlDocumentField, (document: ChangeDocument) => string>
> = {
  liveExecutionEnabled: (document) => String(document.liveExecutionEnabled),
  allowLiveTrading: (document) => String(document.allowLiveTrading),
  liveOrderTypes: (document) => listText(document.liveOrderTypes),
  instruments: (document) =>
    document.instruments.kind === 'any' ? 'any' : listText(document.instruments.instrumentIds),
  'limits.perOrderNotional': (document) => limitText(document.limits.perOrderNotional),
  'limits.rollingNotional': (document) => limitText(document.limits.rollingNotional),
  'limits.rollingOrderCount': (document) => limitText(document.limits.rollingOrderCount),
  weakRecovery: (document) => document.weakRecovery,
  worstPriceMargin: parameterText.worstPriceMargin,
};

const parameterLineField = {
  worstPriceMargin: 'liveOrderTypes',
} as const satisfies Record<CapabilityControlParameter, CapabilityControlField>;

const sharedLineTerms = (field: CapabilityControlField, document: ChangeDocument): TermsText[] =>
  CAPABILITY_CONTROL_PARAMETERS.filter((parameter) => parameterLineField[parameter] === field).map(
    (parameter) =>
      joined(
        literal('; '),
        literal(parameter),
        literal(': '),
        token(parameterText[parameter](document)),
      ),
  );

const inlineInstrumentLimit = 8;

const proposedControlLines = (
  bindingId: string,
  document: ChangeDocument,
): { readonly above: readonly TermsText[]; readonly terms: readonly TermsText[] } => {
  const listed = document.instruments.kind === 'list' ? document.instruments.instrumentIds : [];
  const listedAbove = listed.length > inlineInstrumentLimit;
  const title = literal('Proposed capability controls');
  const controls = [
    ...CAPABILITY_CONTROL_FIELDS.map((field) => {
      if (field === 'instruments' && listedAbove) {
        return joined(literal('instruments: '), numeral(listed.length), literal(' listed above'));
      }
      return joined(
        literal(field),
        literal(': '),
        token(fieldText[field](document)),
        ...sharedLineTerms(field, document),
      );
    }),
    joined(literal('Binding: '), token(bindingId)),
  ];
  return {
    above: listedAbove
      ? [title, joined(literal('Proposed instruments: '), token(listText(listed)))]
      : [title],
    terms: controls,
  };
};

const controlLines = (
  bindingId: string,
  current: { readonly document: ChangeDocument; readonly version: number },
): string[] => [
  `Binding: ${bindingId}`,
  `Version: ${String(current.version)}`,
  ...CAPABILITY_CONTROL_DOCUMENT_FIELDS.map(
    (field) => `${field}: ${fieldText[field](current.document)}`,
  ),
];

const answeredWith = (runtime: CapabilityControlsRuntime, current: UnusableControls): number => {
  switch (current.kind) {
    case 'answered':
      return refused(runtime, current.result);
    case 'binding-without-controls':
      return refused(runtime, current.result) === integrationExitCodes.rejection
        ? bindingWithoutControlsExitCode
        : integrationExitCodes.protocolError;
    case 'malformed':
      return malformed(runtime);
  }
};

const show = (
  command: Extract<CapabilityControlsCommand, { readonly kind: 'capability-controls-show' }>,
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readControls(connection, command.bindingId);
    if (current.kind !== 'controls') return answeredWith(runtime, current);
    output(runtime, {
      kind: 'controls',
      bindingId: command.bindingId,
      document: current.document,
      version: current.version,
    });
    for (const line of controlLines(command.bindingId, current)) {
      runtime.afterOutput(`${line}\n`);
    }
    return 0;
  });

const confirm = (
  runtime: CapabilityControlsRuntime,
  shown: { readonly terms: readonly TermsText[]; readonly disclosures: readonly Disclosure[] },
): Effect.Effect<TermsConfirmation> =>
  confirmTerms(runtime, {
    kind: 'one-screen',
    terms: shown.terms,
    disclosures: shown.disclosures.map((disclosure) => literal(disclosure.text)),
    prompt: confirmationPrompt,
    phrase: confirmationWord,
  });

const promptedDisclosures = (
  proposal: CapabilityControlsProposal,
  readPrompt: unknown,
):
  | { readonly kind: 'prompted'; readonly disclosures: readonly Disclosure[] }
  | { readonly kind: 'invalid' } => {
  const material = ControlChangeDecisionMaterialWireSchema.safeParse(record(readPrompt)?.material);
  if (!material.success || material.data.kind !== 'change_capability_controls') {
    return { kind: 'invalid' };
  }
  const { changes: _changes, disclosures, ...prompted } = material.data;
  return isDeepStrictEqual(prompted, proposal)
    ? { kind: 'prompted', disclosures }
    : { kind: 'invalid' };
};

const declinedAcceptance = (
  runtime: CapabilityControlsRuntime,
  input: {
    readonly result: RecordValue;
    readonly notDone: string;
    readonly confirmation: DeclinedConfirmation;
  },
): number => reportDeclined(runtime, { ...input, phrase: confirmationWord });

export type CapabilityControlsProposal = Extract<
  ReturnType<typeof ControlChangeProposalV2WireSchema.parse>,
  { readonly kind: 'change_capability_controls' }
>;

export const confirmCapabilityControlsAcceptance = (
  runtime: CapabilityControlsRuntime,
  input: {
    readonly requestId: string;
    readonly proposal: CapabilityControlsProposal;
    readonly readPrompt: unknown;
    readonly requester: ShownRequester;
  },
): Effect.Effect<AcceptanceConfirmation> => {
  if (input.readPrompt === null) {
    return Effect.succeed({
      kind: 'refused',
      exitCode: refuseRequestAcceptance(runtime, {
        requestId: input.requestId,
        confirmation: 'not-assignee',
        phrase: confirmationWord,
      }),
    });
  }
  const prompted = promptedDisclosures(input.proposal, input.readPrompt);
  if (prompted.kind === 'invalid') {
    return Effect.succeed({ kind: 'refused', exitCode: malformed(runtime) });
  }
  const { bindingId, document } = input.proposal;
  return confirmRequestAcceptance(runtime, {
    requestId: input.requestId,
    proposal: input.proposal,
    requester: input.requester,
    kind: 'one-screen',
    ...proposedControlLines(bindingId, document),
    disclosures: prompted.disclosures.map((disclosure) => literal(disclosure.text)),
    prompt: confirmationPrompt,
    phrase: confirmationWord,
  });
};

const capabilityControlsProposal = (input: {
  readonly bindingId: string;
  readonly document: ChangeDocument;
  readonly expectedVersion: number;
}): RecordValue => ({ kind: 'change_capability_controls', ...input });

const refusalReason = (acceptance: ControlChangeAcceptance): string | undefined => {
  const result =
    acceptance.kind === 'rejected'
      ? acceptance.result
      : acceptance.kind === 'decided'
        ? record(acceptance.decision)
        : undefined;
  return text(result?.reason) ?? text(result?.kind);
};

const enableLive = (
  command: Extract<CapabilityControlsCommand, { readonly kind: 'capability-controls-enable-live' }>,
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readControls(connection, command.bindingId);
    if (current.kind !== 'controls') return answeredWith(runtime, current);
    const confirmation = yield* confirm(runtime, {
      terms: [],
      disclosures: capabilityControlsDecisionNotes({
        document: command.document,
        baseline: current.document,
      }).disclosures,
    });
    if (confirmation !== 'confirmed') {
      return declinedAcceptance(runtime, {
        result: { kind: 'enable-live-declined', bindingId: command.bindingId },
        notDone: 'Live execution was not enabled.',
        confirmation,
      });
    }
    const acceptance = yield* createAndAcceptControlChange(connection, {
      proposal: capabilityControlsProposal({
        bindingId: command.bindingId,
        document: command.document,
        expectedVersion: current.version,
      }),
      keyPrefix: 'capability-controls',
    });
    const exitCode = reportControlChangeAcceptance(runtime, acceptance, {
      subject: 'Live execution',
      pendingKind: 'capability-controls-pending',
      decided: (requestId) => ({
        kind: 'capability-controls-changed',
        requestId,
        bindingId: command.bindingId,
      }),
    });
    const reason = refusalReason(acceptance);
    if (exitCode === 2 && reason !== undefined) {
      runtime.afterOutput(`Live execution was not enabled: ${reason}.\n`);
    }
    return exitCode;
  });

const request = (
  command: Extract<CapabilityControlsCommand, { readonly kind: 'capability-controls-request' }>,
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readControls(connection, command.bindingId);
    if (current.kind !== 'controls') return answeredWith(runtime, current);
    const identity = durableIdentity('capability-controls');
    const created = yield* changeState(
      connection,
      succeededOrReported,
      controlChangeCreateContract.operationId,
      {
        ...identity,
        proposal: capabilityControlsProposal({
          bindingId: command.bindingId,
          document: command.document,
          expectedVersion: current.version,
        }),
      },
      identity,
    );
    const result = record(created);
    if (result === undefined) return malformed(runtime);
    if (contractExitCode(controlChangeCreateContract, result) !== integrationExitCodes.success) {
      return refusedByContract(runtime, controlChangeCreateContract, result);
    }
    const requestId = text(record(result.request)?.id);
    if (requestId === undefined || containsSecretField(result)) return malformed(runtime);
    output(runtime, { kind: 'capability-controls-requested', requestId });
    runtime.afterOutput(
      `Decide the request with: stendar requests decide ${posixWord(requestId)} --accept or --reject\n`,
    );
    return 0;
  });

const narrowTo = (
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
  input: {
    readonly bindingId: string;
    readonly document: ChangeDocument;
    readonly expectedVersion: number;
  },
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const identity = durableIdentity('capability-controls-narrow');
    const response = yield* changeState(
      connection,
      succeededOrReported,
      capabilityControlsNarrowContract.operationId,
      { ...identity, ...input },
      identity,
    );
    const parsed = capabilityControlsNarrowContract.output.safeParse(response);
    if (!parsed.success) {
      return answeredWith(runtime, otherAnswer(response, narrowOutputKinds));
    }
    output(runtime, parsed.data);
    if (parsed.data.kind === 'narrowed') {
      for (const line of controlLines(input.bindingId, parsed.data)) {
        runtime.afterOutput(`${line}\n`);
      }
    }
    return contractExitCode(capabilityControlsNarrowContract, parsed.data);
  });

const narrow = (
  command: Extract<
    CapabilityControlsCommand,
    { readonly kind: 'capability-controls-narrow' | 'capability-controls-disable' }
  >,
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const current = yield* readControls(connection, command.bindingId);
    if (current.kind !== 'controls') return answeredWith(runtime, current);
    const document =
      command.kind === 'capability-controls-narrow'
        ? command.document
        : { ...current.document, liveExecutionEnabled: false, allowLiveTrading: false };
    return yield* narrowTo(runtime, connection, {
      bindingId: command.bindingId,
      document,
      expectedVersion: current.version,
    });
  });

export const runCapabilityControlsCommand = (
  command: CapabilityControlsCommand,
  runtime: CapabilityControlsRuntime,
  connection: CuratedConnection,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'capability-controls-show':
      return show(command, runtime, connection);
    case 'capability-controls-enable-live':
      return enableLive(command, runtime, connection);
    case 'capability-controls-request':
      return request(command, runtime, connection);
    case 'capability-controls-narrow':
    case 'capability-controls-disable':
      return narrow(command, runtime, connection);
  }
};
