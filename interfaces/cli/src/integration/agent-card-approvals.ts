import type { Command } from 'commander';
import { quotedTermsText } from '@stendar/control/contracts/decision-material';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import {
  AGENT_CARD_APPROVALS_LIST_OPERATION,
  AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS,
  AGENT_CARD_APPROVALS_SET_OPERATION,
  AgentCardApprovalsEntrySchema,
  AgentCardApprovalsSettingSchema,
  AgentCardCapSchema,
  CardApprovalCapSettingSchema,
  agentCardApprovalsText,
  lowerCardApprovalCap,
  type AgentCardApprovals,
  type AgentCardApprovalsEntry,
  type AgentCardApprovalsRequest,
  type AgentCardApprovalsSetting,
  type AgentCardApprovalsState,
  type AgentCardCap,
  type CardApprovalCapSetting,
} from '@stendar/control/authority/approval-settings';
import { ACTIONS_APPROVE_ON_CARD_SCOPE } from '@stendar/control/authority/proposals';
import { Effect } from 'effect';
import {
  changeState,
  containsSecretField,
  type CuratedBinder,
  type CuratedConnection,
  type CuratedOutput,
  descriptor,
  durationMilliseconds,
  durationText,
  integer,
  malformed,
  output,
  record,
  succeededOrReported,
  text,
} from './curated-support.js';
import { integrationExitCodes } from './execute.js';
import type { IssuedAgentCredential } from './agent-credential-issuance.js';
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

export const cardApprovalsOnCommand = (credentialId: string): string =>
  posixCommand(['stendar', 'credential', 'card-approvals', credentialId, '--on']);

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

const CARD_APPROVAL_CAP_READ_OPERATION = 'authority.card-approval-cap.read';

type SharedCap = CardApprovalCapSetting;

type Answer<A> = { readonly kind: 'read'; readonly value: A } | { readonly kind: 'unreadable' };

const answered = <A>(value: A): Answer<A> => ({ kind: 'read', value });

const unreadable = { kind: 'unreadable' } as const;

const sharedCapOf = (value: unknown): Answer<SharedCap> => {
  const source = record(value);
  if (source?.kind !== 'cap') return unreadable;
  const setting = CardApprovalCapSettingSchema.safeParse(source.setting);
  return setting.success ? answered(setting.data) : unreadable;
};

export type ListedAgents = readonly AgentCardApprovalsEntry[];

type ListRead = { readonly kind: 'listed'; readonly agents: ListedAgents };

const clockUncertainOf = (
  source: Readonly<Record<string, unknown>>,
): Answer<{ readonly kind: 'clock_uncertain'; readonly retryAfterMilliseconds: number }> => {
  const retryAfterMilliseconds = integer(record(source.clock)?.retryAfterMilliseconds);
  return retryAfterMilliseconds === undefined
    ? unreadable
    : answered({ kind: 'clock_uncertain', retryAfterMilliseconds });
};

const listReadOf = (value: unknown): Answer<ListRead> => {
  const source = record(value);
  if (source?.kind !== 'listed' || !Array.isArray(source.agents)) return unreadable;
  const agents: AgentCardApprovalsEntry[] = [];
  for (const entry of source.agents) {
    const parsed = AgentCardApprovalsEntrySchema.safeParse(entry);
    if (!parsed.success) return unreadable;
    agents.push(parsed.data);
  }
  return answered({ kind: 'listed', agents });
};

type SetRead =
  | { readonly kind: 'set' | 'version_conflict'; readonly setting: AgentCardApprovalsSetting }
  | { readonly kind: 'unknown_credential' | 'not_eligible' | 'end_time_out_of_range' }
  | { readonly kind: 'clock_uncertain'; readonly retryAfterMilliseconds: number };

const setReadOf = (value: unknown): Answer<SetRead> => {
  const source = record(value);
  if (source?.kind === 'set' || source?.kind === 'version_conflict') {
    const setting = AgentCardApprovalsSettingSchema.safeParse(source.setting);
    return setting.success ? answered({ kind: source.kind, setting: setting.data }) : unreadable;
  }
  if (
    source?.kind === 'unknown_credential' ||
    source?.kind === 'not_eligible' ||
    source?.kind === 'end_time_out_of_range'
  ) {
    return answered({ kind: source.kind });
  }
  if (source?.kind === 'clock_uncertain') return clockUncertainOf(source);
  return unreadable;
};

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
  readonly shared: SharedCap;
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

export const readAgentCardApprovals = (
  connection: CardApprovalsConnection,
): Effect.Effect<ListedAgents | undefined> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const listed = listReadOf(result);
        return Effect.succeed(listed.kind === 'read' ? listed.value.agents : undefined);
      },
      refused: () => Effect.succeed(undefined),
      outcomeUnknown: () => Effect.succeed(undefined),
    },
    AGENT_CARD_APPROVALS_LIST_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed(() => undefined));

export const cardApprovalsViewOf = (
  credential: { readonly id: string; readonly scopes: readonly string[] },
  agents: ListedAgents | undefined,
): CardApprovalsView | undefined => {
  if (!credential.scopes.includes(ACTIONS_APPROVE_ON_CARD_SCOPE)) return { state: 'not_eligible' };
  if (agents === undefined) return { state: 'not_checked' };
  const found = agents.find((agent) => agent.credentialId === credential.id);
  return found === undefined
    ? undefined
    : { state: found.state, approvals: found.approvals, version: found.version };
};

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
  | { readonly kind: 'answered'; readonly answer: unknown; readonly result: SetRead }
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
      AGENT_CARD_APPROVALS_SET_OPERATION,
      {
        credentialId: input.credentialId,
        approvals: input.request,
        expectedVersion: input.expectedVersion,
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

type ReplacedCredential = IssuedAgentCredential['previousCredential'];

type CardSettingSource = 'flags' | 'default' | 'carried';

type NewCredentialChoice =
  | { readonly kind: 'send'; readonly request: OnRequest; readonly source: CardSettingSource }
  | { readonly kind: 'keep-off'; readonly source: Exclude<CardSettingSource, 'flags'> | 'unseen' };

const carriedRequest = (entry: AgentCardApprovalsEntry): AgentCardApprovalsRequest =>
  entry.approvals.kind === 'off' || entry.state === 'ended'
    ? { kind: 'off' }
    : {
        kind: 'on',
        cap: entry.approvals.cap,
        duration:
          entry.approvals.endsAt === null
            ? { kind: 'no_end' }
            : { kind: 'until', endsAt: entry.approvals.endsAt },
      };

const choiceOf = (
  request: AgentCardApprovalsRequest,
  source: Exclude<CardSettingSource, 'flags'>,
): NewCredentialChoice =>
  request.kind === 'on' ? { kind: 'send', request, source } : { kind: 'keep-off', source };

const newCredentialChoice = (input: {
  readonly flags: CardApprovalsFlags;
  readonly firstTime: AgentCardApprovalsRequest;
  readonly replaced: ReplacedCredential;
  readonly agents: ListedAgents | undefined;
}): NewCredentialChoice => {
  if (input.flags.kind === 'given') {
    return { kind: 'send', request: input.flags.request, source: 'flags' };
  }
  const { replaced } = input;
  if (replaced.kind === 'none' || replaced.kind === 'not-found') {
    return choiceOf(input.firstTime, 'default');
  }
  if (replaced.kind === 'unreadable' || replaced.kind === 'not-bound') {
    return { kind: 'keep-off', source: 'unseen' };
  }
  const entry = input.agents?.find((agent) => agent.credentialId === replaced.credentialId);
  return entry === undefined
    ? { kind: 'keep-off', source: 'unseen' }
    : choiceOf(carriedRequest(entry), 'carried');
};

export type NewCredentialCardApprovals =
  | {
      readonly kind: 'set';
      readonly setting: AgentCardApprovalsSetting;
      readonly source: CardSettingSource;
    }
  | {
      readonly kind: 'left-off';
      readonly source: Extract<NewCredentialChoice, { readonly kind: 'keep-off' }>['source'];
    }
  | { readonly kind: 'not-set'; readonly reason: string; readonly view: CardApprovalsView }
  | { readonly kind: 'outcome-unknown' };

const storedView = (
  connection: CardApprovalsConnection,
  credentialId: string,
): Effect.Effect<CardApprovalsView> =>
  Effect.map(
    readAgentCardApprovals(connection),
    (agents): CardApprovalsView =>
      cardApprovalsViewOf(
        { id: credentialId, scopes: [ACTIONS_APPROVE_ON_CARD_SCOPE] },
        agents,
      ) ?? {
        state: 'not_checked',
      },
  );

const notSet = (
  connection: CardApprovalsConnection,
  credentialId: string,
  reason: string,
): Effect.Effect<NewCredentialCardApprovals> =>
  Effect.map(storedView(connection, credentialId), (view) => ({ kind: 'not-set', reason, view }));

export const newCredentialCardApprovals = (
  runtime: CuratedOutput,
  connection: CardApprovalsConnection,
  input: {
    readonly subject: string;
    readonly credentialId: string;
    readonly flags: CardApprovalsFlags;
    readonly firstTime: AgentCardApprovalsRequest;
    readonly replaced: ReplacedCredential;
    readonly agents: ListedAgents | undefined;
  },
): Effect.Effect<NewCredentialCardApprovals> => {
  const choice = newCredentialChoice(input);
  if (choice.kind === 'keep-off')
    return Effect.succeed({ kind: 'left-off', source: choice.source });
  return warnThenSet(runtime, connection, {
    subject: input.subject,
    credentialId: input.credentialId,
    request: choice.request,
    expectedVersion: 0,
  }).pipe(
    Effect.flatMap((sent) => {
      if (sent.kind === 'cap-failed') {
        return notSet(connection, input.credentialId, 'Stendar could not read the shared card cap');
      }
      if (sent.kind === 'unreadable') {
        return notSet(
          connection,
          input.credentialId,
          'the daemon answered in a form Stendar cannot read',
        );
      }
      if (sent.result.kind === 'set') {
        return Effect.succeed<NewCredentialCardApprovals>({
          kind: 'set',
          setting: sent.result.setting,
          source: choice.source,
        });
      }
      return notSet(connection, input.credentialId, `the daemon answered ${sent.result.kind}`);
    }),
    Effect.catch((cause) =>
      lostAnswerOf(cause) === undefined
        ? notSet(
            connection,
            input.credentialId,
            daemonRefusal(cause) === undefined
              ? 'the request failed'
              : 'the daemon refused the change',
          )
        : Effect.succeed<NewCredentialCardApprovals>({ kind: 'outcome-unknown' }),
    ),
  );
};

const carriedOver = ', carried over from the credential this one replaces';

const leftOffText = (
  subject: string,
  source: Extract<NewCredentialCardApprovals, { readonly kind: 'left-off' }>['source'],
  turnOn: string,
): string => {
  switch (source) {
    case 'default':
      return `Card approvals are off for ${subject}, so a card answer from its app decides nothing. To turn them on, run: ${turnOn}`;
    case 'carried':
      return `Card approvals stay off for ${subject}, as they were for the credential this one replaces. To turn them on, run: ${turnOn}`;
    case 'unseen':
      return `Card approvals stay off for ${subject}, because Stendar could not read the card setting of the credential this one replaces, so it carried none over. To turn them on, run: ${turnOn}`;
  }
};

export const newCredentialCardApprovalsText = (input: {
  readonly subject: string;
  readonly credentialId: string;
  readonly cards: NewCredentialCardApprovals;
}): string => {
  const { cards, subject } = input;
  const turnOn = cardApprovalsOnCommand(input.credentialId);
  switch (cards.kind) {
    case 'set':
      return `Card approvals for ${subject}: ${agentCardApprovalsText({ approvals: cards.setting.approvals, state: 'on' })}${cards.source === 'carried' ? carriedOver : ''}.`;
    case 'left-off':
      return leftOffText(subject, cards.source, turnOn);
    case 'not-set':
      return `Stendar did not turn card approvals on for ${subject}, because ${cards.reason}. Card approvals for ${subject}: ${cardApprovalsViewText(cards.view)}. Turn them on with: ${turnOn}`;
    case 'outcome-unknown':
      return `Stendar could not tell whether card approvals turned on for ${subject}. Check with: stendar credential list`;
  }
};

export const newCredentialCardApprovalsView = (
  cards: NewCredentialCardApprovals,
): CardApprovalsView => {
  switch (cards.kind) {
    case 'set':
      return { state: 'on', approvals: cards.setting.approvals, version: cards.setting.version };
    case 'left-off':
      return { state: 'off', approvals: { kind: 'off' }, version: 0 };
    case 'not-set':
      return cards.view;
    case 'outcome-unknown':
      return { state: 'not_checked' };
  }
};

export const newCredentialCardApprovalsExitCode = (cards: NewCredentialCardApprovals): number => {
  switch (cards.kind) {
    case 'set':
    case 'left-off':
      return integrationExitCodes.success;
    case 'not-set':
      return integrationExitCodes.protocolError;
    case 'outcome-unknown':
      return integrationExitCodes.outcomeUnknown;
  }
};

const setOutcomeLine = (credentialId: string, subject: string, result: SetRead): string => {
  switch (result.kind) {
    case 'set':
      return `Card approvals for ${subject}: ${agentCardApprovalsText({
        approvals: result.setting.approvals,
        state: result.setting.approvals.kind,
      })}.`;
    case 'version_conflict':
      return `The card approval setting for ${subject} changed while this command ran, so nothing changed. Run the command again.`;
    case 'unknown_credential':
      return `${credentialId} is not an unrevoked, unexpired credential, so nothing changed. Run stendar credential list to see your credentials.`;
    case 'not_eligible':
      return `${credentialId} has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope, so its agent's app cannot show an approval card and nothing changed. Issue the agent a credential with that scope, such as with stendar mcp setup or stendar mcp remote add.`;
    case 'end_time_out_of_range':
      return `The end time for ${subject} has passed or lies more than ${durationText(AGENT_CARD_APPROVALS_MAXIMUM_MILLISECONDS)} ahead, so nothing changed.`;
    case 'clock_uncertain':
      return `The daemon's clock is not trusted yet, so card approvals cannot turn on and no card can approve now. Run the command again in ${retrySeconds(result.retryAfterMilliseconds)} seconds.`;
  }
};

const parsedOrMalformed = <Output>(
  runtime: CuratedOutput,
  value: unknown,
  parse: (value: unknown) => Answer<Output>,
): Output | number => {
  if (record(value) === undefined || containsSecretField(value)) return malformed(runtime);
  const parsed = parse(value);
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
      {},
    );
    const listed = parsedOrMalformed(runtime, listAnswer, listReadOf);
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
    return sent.result.kind === 'set'
      ? integrationExitCodes.success
      : integrationExitCodes.rejection;
  });
