import type { Command } from 'commander';
import { quotedTermsText } from '@stendar/control/contracts/decision-material';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import {
  AGENT_CARD_APPROVALS_LIST_OPERATION,
  AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS,
  type AgentCardApprovals,
  type AgentCardApprovalsEntry,
  type AgentCardApprovalsListed,
  AgentCardApprovalsListedSchema,
  type AgentCardApprovalsCarriedFrom,
  type AgentCardApprovalsListInput,
  type AgentCardApprovalsRequest,
  type AgentCardApprovalsSetResult,
  AgentCardApprovalsSetResultSchema,
  type AgentCardApprovalsSetting,
  type AgentCardApprovalsState,
  type AgentCardCap,
  AgentCardCapSchema,
  CARD_APPROVAL_CAP_READ_OPERATION,
  type CardApprovalCapSetting,
  CardApprovalCapSettingSchema,
  agentCardApprovalsText,
  lowerAgentCardCap,
  lowerCardApprovalCap,
} from '@stendar/control/authority/approval-settings';
import {
  ACTIONS_APPROVE_ON_CARD_SCOPE,
  holdsCardScope,
} from '@stendar/control/authority/proposals';
import { Effect } from 'effect';
import { agentCardApprovalsSetContract } from '@stendar/control/authority/financial-operations';
import {
  changeState,
  containsSecretField,
  contractExitCode,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedOutput,
  descriptor,
  durationMilliseconds,
  durationText,
  malformed,
  output,
  record,
  succeededOrReported,
  text,
} from './curated-support.js';
import { integrationExitCodes } from './execute.js';
import type { ReplacedCredential, ReplacedLookup } from './agent-credential-issuance.js';
import { daemonRefusal, lostAnswerOf } from './outcome-unknown.js';

type OnRequest = Extract<AgentCardApprovalsRequest, { readonly kind: 'on' }>;

type CardApprovalsConnection = Pick<CuratedConnection, 'invoke'> &
  Partial<Pick<CuratedConnection, 'lastRequestId'>>;

export type AgentCardApprovalsCommand = {
  readonly kind: 'agent-card-approvals-set';
  readonly credentialId: string;
  readonly request: AgentCardApprovalsRequest;
};

export const isAgentCardApprovalsCommand = (command: {
  readonly kind: string;
}): command is AgentCardApprovalsCommand => command.kind === 'agent-card-approvals-set';

const capOf = (value: unknown, flag: string): AgentCardCap => {
  if (value === undefined) return { kind: 'none' };
  const cap = AgentCardCapSchema.safeParse({ kind: 'bounded', amount: text(value) });
  if (cap.success) return cap.data;
  throw new Error(`${flag} must be a decimal amount such as 100 or 0.5.`);
};

const durationOf = (value: unknown, flag: string): OnRequest['duration'] => {
  if (value === undefined) return { kind: 'no_end' };
  const milliseconds = durationMilliseconds(text(value) ?? '');
  if (milliseconds === undefined || milliseconds > AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS) {
    throw new Error(
      `${flag} must be a positive m, h, or d duration of at most ${durationText(AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS)}.`,
    );
  }
  return { kind: 'milliseconds', milliseconds };
};

export const cardApprovalsOnRequest = (input: {
  readonly cap: unknown;
  readonly duration: unknown;
  readonly capFlag: string;
  readonly durationFlag: string;
}): OnRequest => ({
  kind: 'on',
  cap: capOf(input.cap, input.capFlag),
  duration: durationOf(input.duration, input.durationFlag),
});

export const cardApprovalsOnWords = (
  request: OnRequest,
  flags: { readonly cap: string; readonly duration: string },
): readonly string[] => [
  ...(request.cap.kind === 'bounded' ? [flags.cap, request.cap.amount] : []),
  ...(request.duration.kind === 'milliseconds'
    ? [flags.duration, durationText(request.duration.milliseconds)]
    : []),
];

const cardApprovalsOnCommandFor = (credentialId: string, words: readonly string[]): string =>
  posixCommand(['stendar', 'credential', 'card-approvals', credentialId, '--on', ...words]);

export const cardApprovalsOnCommand = (credentialId: string): string =>
  cardApprovalsOnCommandFor(credentialId, []);

const requestOf = (source: Readonly<Record<string, unknown>>): AgentCardApprovalsRequest => {
  if ((source.on === true) === (source.off === true)) {
    throw new Error('Give exactly one of --on or --off.');
  }
  if (source.off === true) {
    if (source.cap !== undefined || source.for !== undefined) {
      throw new Error('--cap and --for go with --on.');
    }
    return { kind: 'off' };
  }
  return cardApprovalsOnRequest({
    cap: source.cap,
    duration: source.for,
    capFlag: '--cap',
    durationFlag: '--for',
  });
};

export const registerAgentCardApprovalsCommands = (
  credential: Command,
  bind: CuratedBinder<AgentCardApprovalsCommand>,
): void => {
  bind(
    credential
      .command('card-approvals <id>')
      .description("Turn approval cards in an agent's app on or off for one agent credential")
      .option('--on')
      .option('--off')
      .option('--cap <amount>')
      .option('--for <duration>')
      .option('--secret-fd <fd>'),
    (id, options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'agent-card-approvals-set',
          credentialId: text(id) ?? '',
          request: requestOf(source),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
};

type Answer<A> = { readonly kind: 'read'; readonly value: A } | { readonly kind: 'unreadable' };

const answered = <A>(value: A): Answer<A> => ({ kind: 'read', value });

const unreadable = { kind: 'unreadable' } as const;

const parsedBy =
  <Output>(schema: {
    readonly safeParse: (
      value: unknown,
    ) => { readonly success: true; readonly data: Output } | { readonly success: false };
  }) =>
  (value: unknown): Answer<Output> => {
    const parsed = schema.safeParse(value);
    return parsed.success ? answered(parsed.data) : unreadable;
  };

const sharedCapOf = (value: unknown): Answer<CardApprovalCapSetting> => {
  const source = record(value);
  if (source?.kind !== 'cap') return unreadable;
  const setting = CardApprovalCapSettingSchema.safeParse(source.setting);
  return setting.success ? answered(setting.data) : unreadable;
};

export type ListedAgents = AgentCardApprovalsListed['agents'];

type CardSettings = ReadonlyMap<string, AgentCardApprovalsEntry>;

export type CardSettingsRead =
  | { readonly kind: 'read'; readonly settings: CardSettings }
  | { readonly kind: 'unread' };

const cardListOf = parsedBy(AgentCardApprovalsListedSchema);

const setReadOf = parsedBy(AgentCardApprovalsSetResultSchema);

const durationWords = (duration: OnRequest['duration']): string => {
  switch (duration.kind) {
    case 'no_end':
      return 'with no end time, until you turn card approvals off';
    case 'milliseconds':
      return `for ${durationText(duration.milliseconds)}`;
    case 'until':
      return `until ${duration.endsAt}`;
  }
};

const cardApprovalsWarning = (input: {
  readonly subject: string;
  readonly request: OnRequest;
  readonly shared: CardApprovalCapSetting;
}): string => {
  const cap = lowerCardApprovalCap({ shared: input.shared, agent: input.request.cap });
  const trades =
    cap.kind === 'unbounded'
      ? 'any trade it proposes, because no card cap applies'
      : `any trade it proposes with a worst-case notional up to ${cap.amount}`;
  const until = durationWords(input.request.duration);
  return `Warning: card approvals turn on for ${input.subject}. Whoever holds its credential can then approve, on an approval card in the agent's app, ${trades}, ${until}. Stendar records that answer as your approval.`;
};

export type CardApprovalsView =
  | {
      readonly state: AgentCardApprovalsState;
      readonly approvals: AgentCardApprovals;
      readonly version: number;
    }
  | { readonly state: 'not_eligible' }
  | { readonly state: 'not_checked' };

const readCardList = (
  connection: CardApprovalsConnection,
  input: AgentCardApprovalsListInput,
): Effect.Effect<Answer<AgentCardApprovalsListed>> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => Effect.succeed(readable(result, cardListOf)),
      refused: () => Effect.succeed<Answer<AgentCardApprovalsListed>>(unreadable),
      outcomeUnknown: () => Effect.succeed<Answer<AgentCardApprovalsListed>>(unreadable),
    },
    AGENT_CARD_APPROVALS_LIST_OPERATION,
    input,
  ).pipe(Effect.orElseSucceed((): Answer<AgentCardApprovalsListed> => unreadable));

export const readAgentCardApprovals = (
  connection: CardApprovalsConnection,
): Effect.Effect<ListedAgents | undefined> =>
  Effect.map(readCardList(connection, {}), (listed) =>
    listed.kind === 'read' ? listed.value.agents : undefined,
  );

export const readCardSettings = (
  connection: CardApprovalsConnection,
  credentialIds: readonly string[],
): Effect.Effect<CardSettingsRead> =>
  Effect.map(
    readCardList(connection, { credentialIds: [...credentialIds] }),
    (listed): CardSettingsRead =>
      listed.kind === 'read'
        ? {
            kind: 'read',
            settings: new Map(
              [...listed.value.agents, ...listed.value.expired].map((entry) => [
                entry.credentialId,
                entry,
              ]),
            ),
          }
        : { kind: 'unread' },
  );

const listedView = (
  credentialId: string,
  agents: ListedAgents | undefined,
): CardApprovalsView | undefined => {
  if (agents === undefined) return { state: 'not_checked' };
  const found = agents.find((agent) => agent.credentialId === credentialId);
  return found === undefined
    ? undefined
    : { state: found.state, approvals: found.approvals, version: found.version };
};

export const cardApprovalsViewOf = (
  credential: { readonly id: string; readonly scopes: readonly string[] },
  agents: ListedAgents | undefined,
): CardApprovalsView | undefined =>
  holdsCardScope(credential.scopes) ? listedView(credential.id, agents) : { state: 'not_eligible' };

const cardApprovalsViewText = (view: CardApprovalsView): string => {
  switch (view.state) {
    case 'not_eligible':
      return `card approvals off, because the credential has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope`;
    case 'not_checked':
      return 'card approvals not checked';
    case 'on':
    case 'off':
    case 'ended':
    case 'unknown':
      return agentCardApprovalsText(view);
  }
};

type SetAnswer =
  | {
      readonly kind: 'answered';
      readonly answer: unknown;
      readonly result: AgentCardApprovalsSetResult;
    }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'cap-failed'; readonly cause: unknown };

const readable = <Output>(
  value: unknown,
  parse: (value: unknown) => Answer<Output>,
): Answer<Output> =>
  record(value) === undefined || containsSecretField(value) ? unreadable : parse(value);

const warnThenSet = (
  runtime: CuratedOutput,
  connection: CardApprovalsConnection,
  input: {
    readonly subject: string;
    readonly credentialId: string;
    readonly request: AgentCardApprovalsRequest;
    readonly expectedVersion: number;
    readonly carriedFrom?: AgentCardApprovalsCarriedFrom;
  },
): Effect.Effect<SetAnswer, unknown> =>
  Effect.gen(function* () {
    if (input.request.kind === 'on') {
      const capRead = yield* changeState(
        connection,
        succeededOrReported,
        CARD_APPROVAL_CAP_READ_OPERATION,
        {},
      ).pipe(
        Effect.map((answer) => ({ kind: 'answered' as const, answer })),
        Effect.catch((cause) => Effect.succeed({ kind: 'cap-failed' as const, cause })),
      );
      if (capRead.kind === 'cap-failed') return capRead;
      const shared = readable(capRead.answer, sharedCapOf);
      if (shared.kind === 'unreadable') return shared;
      runtime.stderr.write(
        `${cardApprovalsWarning({ subject: input.subject, request: input.request, shared: shared.value })}\n`,
      );
    }
    const answer = yield* changeState(
      connection,
      succeededOrReported,
      agentCardApprovalsSetContract.operationId,
      {
        credentialId: input.credentialId,
        approvals: input.request,
        expectedVersion: input.expectedVersion,
        ...(input.carriedFrom === undefined ? {} : { carriedFrom: input.carriedFrom }),
      },
    );
    const result = readable(answer, setReadOf);
    return result.kind === 'read'
      ? { kind: 'answered', answer, result: result.value }
      : { kind: 'unreadable' };
  });

export type CardApprovalsFlags =
  | { readonly kind: 'not-given' }
  | { readonly kind: 'given'; readonly request: OnRequest };

type CardSettingSource =
  | { readonly kind: 'flags' | 'default' }
  | { readonly kind: 'carried'; readonly carriedFrom: AgentCardApprovalsCarriedFrom };

type LeftOffReason =
  | { readonly kind: 'default' | 'all-revoked' }
  | { readonly kind: 'lookup-failed'; readonly flags: CardApprovalsFlags }
  | { readonly kind: 'carried' | 'unseen' | 'settings-unread'; readonly replacedCount: number }
  | { readonly kind: 'ended'; readonly replacedCount: number; readonly endsAt: string };

type NewCredentialChoice =
  | { readonly kind: 'send'; readonly request: OnRequest; readonly source: CardSettingSource }
  | { readonly kind: 'keep-off'; readonly reason: LeftOffReason };

type ReplacedSetting =
  | { readonly kind: 'off' | 'unseen' | 'unread' }
  | {
      readonly kind: 'on';
      readonly cap: AgentCardCap;
      readonly endsAt: string | null;
      readonly ended: boolean;
      readonly version: number;
    };

const replacedSettingOf = (
  credential: ReplacedCredential,
  read: CardSettingsRead | undefined,
): ReplacedSetting => {
  if (read?.kind === 'unread') return { kind: 'unread' };
  const entry = read?.settings.get(credential.credentialId);
  if (entry === undefined) {
    return holdsCardScope(credential.scopes) ? { kind: 'unseen' } : { kind: 'off' };
  }
  return entry.approvals.kind === 'off'
    ? { kind: 'off' }
    : {
        kind: 'on',
        cap: entry.approvals.cap,
        endsAt: entry.approvals.endsAt,
        ended: entry.state === 'ended',
        version: entry.version,
      };
};

const earlierEnd = (left: string | null, right: string | null): string | null => {
  if (left === null) return right;
  if (right === null) return left;
  return Date.parse(right) < Date.parse(left) ? right : left;
};

const carriedChoice = (
  lookup: Extract<ReplacedLookup, { readonly kind: 'unrevoked' }>,
  now: number,
): NewCredentialChoice => {
  const replacedCount = lookup.credentials.length;
  const settings = lookup.credentials.map((credential) => ({
    credentialId: credential.credentialId,
    setting: replacedSettingOf(credential, lookup.cardSettings),
  }));
  if (settings.some(({ setting }) => setting.kind === 'unread')) {
    return { kind: 'keep-off', reason: { kind: 'settings-unread', replacedCount } };
  }
  if (settings.some(({ setting }) => setting.kind === 'off')) {
    return { kind: 'keep-off', reason: { kind: 'carried', replacedCount } };
  }
  let cap: AgentCardCap = { kind: 'none' };
  let endsAt: string | null = null;
  let ended = false;
  const carriedFrom: { readonly credentialId: string; readonly version: number }[] = [];
  for (const { credentialId, setting } of settings) {
    if (setting.kind !== 'on')
      return { kind: 'keep-off', reason: { kind: 'unseen', replacedCount } };
    cap = lowerAgentCardCap(cap, setting.cap);
    endsAt = earlierEnd(endsAt, setting.endsAt);
    ended ||= setting.ended;
    carriedFrom.push({ credentialId, version: setting.version });
  }
  if (endsAt !== null && (ended || Date.parse(endsAt) <= now)) {
    return { kind: 'keep-off', reason: { kind: 'ended', replacedCount, endsAt } };
  }
  return {
    kind: 'send',
    request: {
      kind: 'on',
      cap,
      duration: endsAt === null ? { kind: 'no_end' } : { kind: 'until', endsAt },
    },
    source: { kind: 'carried', carriedFrom },
  };
};

const newCredentialChoice = (input: {
  readonly flags: CardApprovalsFlags;
  readonly firstTime: AgentCardApprovalsRequest;
  readonly replacedLookup: ReplacedLookup;
  readonly now: number;
}): NewCredentialChoice => {
  const { replacedLookup } = input;
  if (replacedLookup.kind === 'lookup-failed') {
    return { kind: 'keep-off', reason: { kind: 'lookup-failed', flags: input.flags } };
  }
  if (input.flags.kind === 'given') {
    return { kind: 'send', request: input.flags.request, source: { kind: 'flags' } };
  }
  switch (replacedLookup.kind) {
    case 'all-revoked':
      return { kind: 'keep-off', reason: { kind: replacedLookup.kind } };
    case 'unrevoked':
      return carriedChoice(replacedLookup, input.now);
    case 'never-issued':
      return input.firstTime.kind === 'on'
        ? { kind: 'send', request: input.firstTime, source: { kind: 'default' } }
        : { kind: 'keep-off', reason: { kind: 'default' } };
  }
};

type NewCredentialCardApprovals =
  | {
      readonly kind: 'set';
      readonly setting: AgentCardApprovalsSetting;
      readonly source: CardSettingSource;
    }
  | { readonly kind: 'left-off'; readonly reason: LeftOffReason; readonly view: CardApprovalsView }
  | {
      readonly kind: 'not-set';
      readonly reason: string;
      readonly view: CardApprovalsView;
      readonly request: OnRequest;
    }
  | { readonly kind: 'outcome-unknown'; readonly request: OnRequest };

const storedView = (
  connection: CardApprovalsConnection,
  credentialId: string,
): Effect.Effect<CardApprovalsView> =>
  Effect.map(
    readCardList(connection, { credentialIds: [credentialId] }),
    (listed): CardApprovalsView =>
      listedView(credentialId, listed.kind === 'read' ? listed.value.agents : undefined) ?? {
        state: 'not_checked',
      },
  );

const leftOff = (
  connection: CardApprovalsConnection,
  credentialId: string,
  reason: LeftOffReason,
): Effect.Effect<NewCredentialCardApprovals> =>
  Effect.map(storedView(connection, credentialId), (view) => ({ kind: 'left-off', reason, view }));

const newCredentialCardApprovals = (
  runtime: CuratedOutput & { readonly now: () => number },
  connection: CardApprovalsConnection,
  input: {
    readonly subject: string;
    readonly credentialId: string;
    readonly flags: CardApprovalsFlags;
    readonly firstTime: AgentCardApprovalsRequest;
    readonly replacedLookup: ReplacedLookup;
  },
): Effect.Effect<NewCredentialCardApprovals> => {
  const choice = newCredentialChoice({ ...input, now: runtime.now() });
  if (choice.kind === 'keep-off') return leftOff(connection, input.credentialId, choice.reason);
  const { request, source } = choice;
  const notSet = (reason: string): Effect.Effect<NewCredentialCardApprovals> =>
    Effect.map(storedView(connection, input.credentialId), (view) => ({
      kind: 'not-set',
      reason,
      view,
      request,
    }));
  return warnThenSet(runtime, connection, {
    subject: input.subject,
    credentialId: input.credentialId,
    request,
    expectedVersion: 0,
    ...(source.kind === 'carried' ? { carriedFrom: source.carriedFrom } : {}),
  }).pipe(
    Effect.flatMap((sent) => {
      if (sent.kind === 'cap-failed') return notSet('Stendar could not read the shared card cap');
      if (sent.kind === 'unreadable') {
        return notSet('the daemon answered in a form Stendar cannot read');
      }
      if (sent.result.kind === 'set') {
        return Effect.succeed<NewCredentialCardApprovals>({
          kind: 'set',
          setting: sent.result.setting,
          source,
        });
      }
      if (
        sent.result.kind === 'end_time_out_of_range' &&
        source.kind === 'carried' &&
        request.duration.kind === 'until'
      ) {
        return leftOff(connection, input.credentialId, {
          kind: 'ended',
          replacedCount: source.carriedFrom.length,
          endsAt: request.duration.endsAt,
        });
      }
      if (sent.result.kind === 'replaced_changed') {
        return notSet(
          'the card setting of a credential this one replaces changed while this command ran',
        );
      }
      return notSet(`the daemon answered ${sent.result.kind}`);
    }),
    Effect.catch((cause) =>
      lostAnswerOf(cause) === undefined
        ? notSet(
            daemonRefusal(cause) === undefined
              ? 'the request failed'
              : 'the daemon refused the change',
          )
        : Effect.succeed<NewCredentialCardApprovals>({ kind: 'outcome-unknown', request }),
    ),
  );
};

const replacedText = (replacedCount: number): string =>
  replacedCount === 1 ? 'the credential this one replaces' : 'the credentials this one replaces';

const someReplacedText = (replacedCount: number): string =>
  replacedCount === 1 ? 'the credential this one replaces' : 'a credential this one replaces';

const carriedOverText = (source: CardSettingSource): string => {
  if (source.kind !== 'carried') return '';
  const replacedCount = source.carriedFrom.length;
  return replacedCount === 1
    ? `, carried over from ${replacedText(replacedCount)}`
    : `, carried over from ${replacedText(replacedCount)} with the lowest cap and the earliest end time among them`;
};

const leftOffText = (subject: string, credentialId: string, reason: LeftOffReason): string => {
  const run = `To turn them on, run: ${cardApprovalsOnCommandFor(
    credentialId,
    reason.kind === 'lookup-failed' && reason.flags.kind === 'given'
      ? cardApprovalsOnWords(reason.flags.request, { cap: '--cap', duration: '--for' })
      : [],
  )}`;
  switch (reason.kind) {
    case 'default':
      return `Card approvals are off for ${subject}, so a card answer from its app decides nothing. ${run}`;
    case 'carried':
      return `Card approvals stay off for ${subject}, as they were for ${someReplacedText(reason.replacedCount)}. ${run}`;
    case 'unseen':
      return `Card approvals stay off for ${subject}, because Stendar found no card setting for ${someReplacedText(reason.replacedCount)}, so it carried none over. ${run}`;
    case 'settings-unread':
      return `Card approvals stay off for ${subject}, because Stendar could not read from the daemon the card setting of ${someReplacedText(reason.replacedCount)}, so it carried none over. ${run}`;
    case 'ended':
      return `Card approvals stay off for ${subject}, because the setting carried over from ${replacedText(reason.replacedCount)} ended at ${reason.endsAt}. ${run}`;
    case 'lookup-failed':
      return `Card approvals stay off for ${subject}, because Stendar could not read from the daemon which credentials this one replaces, so it carried no setting over. ${run}`;
    case 'all-revoked':
      return `Card approvals stay off for ${subject}, because every credential the daemon lists under that name is revoked, so Stendar carried no setting over. ${run}`;
  }
};

const minuteMilliseconds = 60_000;

const turnOnAdvice = (input: {
  readonly credentialId: string;
  readonly request: OnRequest;
  readonly now: number;
  readonly lead: string;
}): string => {
  const { duration } = input.request;
  const command = (milliseconds: number | undefined): string =>
    cardApprovalsOnCommandFor(
      input.credentialId,
      cardApprovalsOnWords(
        {
          ...input.request,
          duration:
            milliseconds === undefined
              ? { kind: 'no_end' }
              : { kind: 'milliseconds', milliseconds },
        },
        { cap: '--cap', duration: '--for' },
      ),
    );
  switch (duration.kind) {
    case 'no_end':
      return `${input.lead} with: ${command(undefined)}`;
    case 'milliseconds':
      return `${input.lead} with: ${command(duration.milliseconds)}`;
    case 'until': {
      const left =
        Math.floor((Date.parse(duration.endsAt) - input.now) / minuteMilliseconds) *
        minuteMilliseconds;
      return left < minuteMilliseconds
        ? `The end time carried over, ${duration.endsAt}, is less than a minute away, so Stendar names no command to turn them on.`
        : `${input.lead} until ${duration.endsAt}, the end time carried over, with: ${command(left)}`;
    }
  }
};

export const newCredentialCardApprovalsText = (input: {
  readonly subject: string;
  readonly credentialId: string;
  readonly cards: NewCredentialCardApprovals;
  readonly now: number;
}): string => {
  const { cards, subject } = input;
  switch (cards.kind) {
    case 'set':
      return `Card approvals for ${subject}: ${agentCardApprovalsText({ approvals: cards.setting.approvals, state: 'on' })}${carriedOverText(cards.source)}.`;
    case 'left-off':
      return leftOffText(subject, input.credentialId, cards.reason);
    case 'not-set':
      return `Stendar did not turn card approvals on for ${subject}, because ${cards.reason}. Card approvals for ${subject}: ${cardApprovalsViewText(cards.view)}. ${turnOnAdvice({ ...input, request: cards.request, lead: 'Turn them on' })}`;
    case 'outcome-unknown':
      return `Stendar could not tell whether card approvals turned on for ${subject}. Check with: stendar credential list. ${turnOnAdvice({ ...input, request: cards.request, lead: 'If they are off, turn them on' })}`;
  }
};

const newCredentialCardApprovalsView = (cards: NewCredentialCardApprovals): CardApprovalsView => {
  switch (cards.kind) {
    case 'set':
      return { state: 'on', approvals: cards.setting.approvals, version: cards.setting.version };
    case 'left-off':
    case 'not-set':
      return cards.view;
    case 'outcome-unknown':
      return { state: 'not_checked' };
  }
};

const newCredentialCardApprovalsExitCode = (cards: NewCredentialCardApprovals): number => {
  switch (cards.kind) {
    case 'set':
      return integrationExitCodes.success;
    case 'left-off':
      return cards.reason.kind === 'settings-unread'
        ? integrationExitCodes.protocolError
        : integrationExitCodes.success;
    case 'not-set':
      return integrationExitCodes.protocolError;
    case 'outcome-unknown':
      return integrationExitCodes.outcomeUnknown;
  }
};

export type IssuedCardApprovals =
  | { readonly kind: 'no-card-scope' }
  | { readonly kind: 'card-scope'; readonly cards: NewCredentialCardApprovals };

export const issuedCardApprovals = (
  runtime: CuratedOutput & { readonly now: () => number },
  connection: CardApprovalsConnection,
  input: {
    readonly subject: string;
    readonly credentialId: string;
    readonly scopes: readonly string[];
    readonly flags: CardApprovalsFlags;
    readonly firstTime: AgentCardApprovalsRequest;
    readonly replacedLookup: ReplacedLookup;
  },
): Effect.Effect<IssuedCardApprovals> =>
  holdsCardScope(input.scopes)
    ? Effect.map(
        newCredentialCardApprovals(runtime, connection, input),
        (cards): IssuedCardApprovals => ({ kind: 'card-scope', cards }),
      )
    : Effect.succeed({ kind: 'no-card-scope' });

export const issuedCardApprovalsView = (approvals: IssuedCardApprovals): CardApprovalsView =>
  approvals.kind === 'no-card-scope'
    ? { state: 'not_eligible' }
    : newCredentialCardApprovalsView(approvals.cards);

export const issuedCardApprovalsExitCode = (
  issuedCode: number,
  approvals: IssuedCardApprovals,
): number =>
  issuedCode === integrationExitCodes.success && approvals.kind === 'card-scope'
    ? newCredentialCardApprovalsExitCode(approvals.cards)
    : issuedCode;

const setOutcomeLine = (
  credentialId: string,
  subject: string,
  result: AgentCardApprovalsSetResult,
): string => {
  switch (result.kind) {
    case 'set':
      return `Card approvals for ${subject}: ${agentCardApprovalsText({
        approvals: result.setting.approvals,
        state: result.setting.approvals.kind,
      })}.`;
    case 'version_conflict':
      return `The card approval setting for ${subject} changed while this command ran, so nothing changed. Run the command again.`;
    case 'replaced_changed':
      return `The card setting of a credential this request carries from changed while this command ran, so nothing changed. Run the command again.`;
    case 'unknown_credential':
      return `${credentialId} is not an unrevoked, unexpired credential, so nothing changed. Run stendar credential list to see your credentials.`;
    case 'not_eligible':
      return `${credentialId} has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope, so its agent's app cannot show an approval card and nothing changed. Issue the agent a credential with that scope, such as with stendar mcp setup or stendar mcp remote add.`;
    case 'end_time_out_of_range':
      return `The end time for ${subject} has passed or lies more than ${durationText(AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS)} ahead, so nothing changed.`;
    case 'clock_uncertain':
      return `The daemon's clock is not trusted yet, so card approvals cannot turn on and no card can approve now. Run the command again in ${retrySeconds(result.clock.retryAfterMilliseconds)} seconds.`;
  }
};

const parsedOrMalformed = <Output>(
  runtime: CuratedOutput,
  value: unknown,
  parse: (value: unknown) => Answer<Output>,
): Output | number => {
  const parsed = readable(value, parse);
  return parsed.kind === 'read' ? parsed.value : malformed(runtime);
};

const retrySeconds = (milliseconds: number): string => String(Math.ceil(milliseconds / 1_000));

export const runAgentCardApprovalsCommand = (
  command: AgentCardApprovalsCommand,
  runtime: CuratedOutput,
  connection: CardApprovalsConnection,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const listAnswer = yield* changeState(
      connection,
      succeededOrReported,
      AGENT_CARD_APPROVALS_LIST_OPERATION,
      { credentialIds: [command.credentialId] },
    );
    const listed = parsedOrMalformed(runtime, listAnswer, cardListOf);
    if (typeof listed === 'number') return listed;
    const current = listed.agents.find((agent) => agent.credentialId === command.credentialId);
    const subject =
      current === undefined
        ? command.credentialId
        : `${quotedTermsText(current.displayName)} (${command.credentialId})`;
    const sent = yield* warnThenSet(runtime, connection, {
      subject,
      credentialId: command.credentialId,
      request: command.request,
      expectedVersion: current?.version ?? 0,
    });
    if (sent.kind === 'cap-failed') return yield* Effect.fail(sent.cause);
    if (sent.kind === 'unreadable') return malformed(runtime);
    output(runtime, sent.answer);
    runtime.stderr.write(`${setOutcomeLine(command.credentialId, subject, sent.result)}\n`);
    return contractExitCode(agentCardApprovalsSetContract, sent.answer);
  });
