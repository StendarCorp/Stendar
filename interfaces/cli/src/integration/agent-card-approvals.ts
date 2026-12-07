import type { Command } from 'commander';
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

type ListedAgents = readonly AgentCardApprovalsEntry[];

type ListRead =
  | { readonly kind: 'listed'; readonly agents: ListedAgents }
  | { readonly kind: 'clock_uncertain'; readonly retryAfterMilliseconds: number };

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
  if (source?.kind === 'clock_uncertain') return clockUncertainOf(source);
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
  | { readonly kind: 'unknown_credential' | 'not_eligible' }
  | { readonly kind: 'clock_uncertain'; readonly retryAfterMilliseconds: number };

const setReadOf = (value: unknown): Answer<SetRead> => {
  const source = record(value);
  if (source?.kind === 'set' || source?.kind === 'version_conflict') {
    const setting = AgentCardApprovalsSettingSchema.safeParse(source.setting);
    return setting.success ? answered({ kind: source.kind, setting: setting.data }) : unreadable;
  }
  if (source?.kind === 'unknown_credential' || source?.kind === 'not_eligible') {
    return answered({ kind: source.kind });
  }
  if (source?.kind === 'clock_uncertain') return clockUncertainOf(source);
  return unreadable;
};

export const cardApprovalsWarning = (input: {
  readonly subject: string;
  readonly request: OnRequest;
  readonly shared: SharedCap;
}): string => {
  const cap = lowerCardApprovalCap({ shared: input.shared, agent: input.request.cap });
  const trades =
    cap.kind === 'unbounded'
      ? 'any trade it proposes, because no card cap applies'
      : `any trade it proposes with a worst-case notional up to ${cap.amount}`;
  const until =
    input.request.duration.kind === 'no_end'
      ? 'with no end time, until you turn card approvals off'
      : `for ${durationText(input.request.duration.milliseconds)}`;
  return `Warning: card approvals turn on for ${input.subject}. Whoever holds its credential can then approve, on an approval card in the agent's app, ${trades}, ${until}. Stendar records that answer as your approval.`;
};

export type CardApprovalsView =
  | {
      readonly state: AgentCardApprovalsState;
      readonly approvals: AgentCardApprovals;
      readonly version: number;
    }
  | { readonly state: 'not_eligible' }
  | { readonly state: 'unknown' };

export const readAgentCardApprovals = (
  connection: CardApprovalsConnection,
): Effect.Effect<ListedAgents | undefined> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const listed = listReadOf(result);
        return Effect.succeed(
          listed.kind === 'read' && listed.value.kind === 'listed'
            ? listed.value.agents
            : undefined,
        );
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
  if (agents === undefined) return { state: 'unknown' };
  const found = agents.find((agent) => agent.credentialId === credential.id);
  return found === undefined
    ? undefined
    : { state: found.state, approvals: found.approvals, version: found.version };
};

export const cardApprovalsViewText = (view: CardApprovalsView): string => {
  switch (view.state) {
    case 'not_eligible':
      return `card approvals off, because the credential has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope`;
    case 'unknown':
      return 'card approvals not checked';
    case 'on':
    case 'off':
    case 'ended':
      return agentCardApprovalsText(view);
  }
};

export type CardApprovalsTurnedOn =
  | { readonly kind: 'set'; readonly view: CardApprovalsView }
  | { readonly kind: 'not-set'; readonly reason: string }
  | { readonly kind: 'outcome-unknown' };

const handled = <A>(fallback: A) => ({
  refused: () => Effect.succeed(fallback),
  outcomeUnknown: () => Effect.succeed(fallback),
});

const readSharedCap = (connection: CardApprovalsConnection): Effect.Effect<SharedCap | undefined> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const shared = sharedCapOf(result);
        return Effect.succeed(shared.kind === 'read' ? shared.value : undefined);
      },
      ...handled(undefined),
    },
    CARD_APPROVAL_CAP_READ_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed(() => undefined));

export const turnCardApprovalsOnForNewCredential = (
  runtime: CuratedOutput,
  connection: CardApprovalsConnection,
  input: { readonly subject: string; readonly credentialId: string; readonly request: OnRequest },
): Effect.Effect<CardApprovalsTurnedOn> =>
  Effect.gen(function* () {
    const shared = yield* readSharedCap(connection);
    if (shared === undefined) {
      return { kind: 'not-set', reason: 'Stendar could not read the shared card cap' } as const;
    }
    runtime.stderr.write(
      `${cardApprovalsWarning({ subject: input.subject, request: input.request, shared })}\n`,
    );
    return yield* changeState(
      connection,
      {
        succeeded: (result: unknown) => {
          const answer = setReadOf(result);
          if (answer.kind === 'read' && answer.value.kind === 'set') {
            const { setting } = answer.value;
            return Effect.succeed<CardApprovalsTurnedOn>({
              kind: 'set',
              view: { state: 'on', approvals: setting.approvals, version: setting.version },
            });
          }
          return Effect.succeed<CardApprovalsTurnedOn>({
            kind: 'not-set',
            reason: `the daemon answered ${answer.kind === 'read' ? answer.value.kind : 'in a form Stendar cannot read'}`,
          });
        },
        refused: () =>
          Effect.succeed<CardApprovalsTurnedOn>({
            kind: 'not-set',
            reason: 'the daemon refused the change',
          }),
        outcomeUnknown: () => Effect.succeed<CardApprovalsTurnedOn>({ kind: 'outcome-unknown' }),
      },
      AGENT_CARD_APPROVALS_SET_OPERATION,
      { credentialId: input.credentialId, approvals: input.request, expectedVersion: 0 },
    ).pipe(
      Effect.orElseSucceed(
        (): CardApprovalsTurnedOn => ({ kind: 'not-set', reason: 'the request failed' }),
      ),
    );
  });

export const cardApprovalsTurnedOnText = (input: {
  readonly subject: string;
  readonly credentialId: string;
  readonly turned: CardApprovalsTurnedOn;
}): string => {
  switch (input.turned.kind) {
    case 'set':
      return `Card approvals for ${input.subject}: ${cardApprovalsViewText(input.turned.view)}.`;
    case 'not-set':
      return `Card approvals for ${input.subject} stay off, because ${input.turned.reason}. Turn them on with: ${cardApprovalsOnCommand(input.credentialId)}`;
    case 'outcome-unknown':
      return `Stendar could not tell whether card approvals turned on for ${input.subject}. Check with: stendar credential list`;
  }
};

export const cardApprovalsTurnedOnView = (turned: CardApprovalsTurnedOn): CardApprovalsView =>
  turned.kind === 'set'
    ? turned.view
    : turned.kind === 'not-set'
      ? { state: 'off', approvals: { kind: 'off' }, version: 0 }
      : { state: 'unknown' };

export const cardApprovalsTurnedOnExitCode = (turned: CardApprovalsTurnedOn): number => {
  switch (turned.kind) {
    case 'set':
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
      return `${credentialId} is not an unrevoked credential, so nothing changed. Run stendar credential list to see your credentials.`;
    case 'not_eligible':
      return `${credentialId} has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope, so its agent's app cannot show an approval card and nothing changed. Issue the agent a credential with that scope, such as with stendar mcp setup or stendar mcp remote add.`;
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
    if (listed.kind === 'clock_uncertain') {
      output(runtime, listAnswer);
      runtime.stderr.write(
        `The daemon's clock is not trusted yet, so no card can approve now. Run the command again in ${retrySeconds(listed.retryAfterMilliseconds)} seconds.\n`,
      );
      return integrationExitCodes.rejection;
    }
    const current = listed.agents.find((agent) => agent.credentialId === command.credentialId);
    const subject =
      current === undefined
        ? command.credentialId
        : `${current.displayName} (${command.credentialId})`;
    if (command.request.kind === 'on') {
      const shared = parsedOrMalformed(
        runtime,
        yield* changeState(connection, succeededOrReported, CARD_APPROVAL_CAP_READ_OPERATION, {}),
        sharedCapOf,
      );
      if (typeof shared === 'number') return shared;
      runtime.stderr.write(
        `${cardApprovalsWarning({ subject, request: command.request, shared })}\n`,
      );
    }
    const setAnswer = yield* changeState(
      connection,
      succeededOrReported,
      AGENT_CARD_APPROVALS_SET_OPERATION,
      {
        credentialId: command.credentialId,
        approvals: command.request,
        expectedVersion: current?.version ?? 0,
      },
    );
    const result = parsedOrMalformed(runtime, setAnswer, setReadOf);
    if (typeof result === 'number') return result;
    output(runtime, setAnswer);
    runtime.stderr.write(`${setOutcomeLine(command.credentialId, subject, result)}\n`);
    return result.kind === 'set' ? integrationExitCodes.success : integrationExitCodes.rejection;
  });
