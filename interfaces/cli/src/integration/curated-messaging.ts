import { randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import type { Command } from 'commander';
import { exitingOnTermination, TerminationReceived } from '@stendar/control/resources/termination';
import { Cause, Effect, Exit } from 'effect';
import {
  changeState,
  containsSecretField,
  type CuratedBinder,
  type CuratedConnection,
  descriptor,
  integer,
  record,
  type RecordValue,
  reportOutcomeUnknownEnvelope,
  resultExitCode,
  secretFd,
  succeededOrReported,
  text,
  writeCommandResults,
} from './curated-support.js';
import { consentRefusalText, type ConsentOutcome } from './consent-prompt.js';
import {
  checkWith,
  outcomeUnknownAfter,
  outcomeUnknownStatement,
  InvocationOutcomeUnknown,
} from './outcome-unknown.js';
import { integrationExitCodes, type NotPromise } from './execute.js';
import type { SecretRead } from './secret-input.js';
import { escaped, joined, literal, numeral, shownRow, type TermsText } from './terminal-terms.js';
import {
  confirmedNoLimitFields,
  noLimitConfirmationRequired,
  noLimitConfirmations,
  noLimitPhrasePrompt,
  type NoLimitField,
} from './no-limit-confirmation.js';
import {
  MESSAGING_DECISION_MODE_FLAGS,
  MESSAGING_DECISION_MODES,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MESSAGING_WEAKNESS_STATEMENT_REVISION,
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  MessagingReplaceRequestIdSchema,
  messagingDecisionSettingsMaterial,
  messagingDecisionSettingsIsReduction,
  messagingWeaknessStatement,
  type MessagingChannelId,
  type MessagingDecisionSettings,
} from '@stendar/control/authority/messaging';

export type MessagingCommand =
  | {
      readonly kind: 'messaging-telegram-connect';
      readonly botTokenFd: number | undefined;
      readonly confirmAccount: number | undefined;
    }
  | {
      readonly kind: 'messaging-telegram-decisions';
      readonly settings: MessagingDecisionSettings;
      readonly acceptWeakness: boolean;
      readonly confirmedNoLimit: ReadonlySet<NoLimitField>;
    }
  | { readonly kind: 'messaging-telegram-token-replace'; readonly botTokenFd: number | undefined }
  | { readonly kind: 'messaging-telegram-disconnect' }
  | { readonly kind: 'messaging-status' };

export interface MessagingConnection extends CuratedConnection {
  readonly wait: (input: {
    readonly recordType: string;
    readonly recordId: string;
    readonly lastObservedVersion: number;
    readonly durationMs: number;
  }) => Promise<unknown>;
}

export type MessagingConsentStep =
  | { readonly kind: 'yes-no'; readonly prompt: TermsText }
  | { readonly kind: 'phrase'; readonly prompt: TermsText; readonly phrase: string };

export interface MessagingRuntime {
  readonly stdout: { readonly write: (text: string) => unknown };
  readonly stderr: Writable;
  readonly connection: MessagingConnection;
  readonly readBotToken: (fd: number | undefined) => Effect.Effect<SecretRead>;
  readonly confirmSteps: (steps: readonly MessagingConsentStep[]) => Effect.Effect<ConsentOutcome>;
  readonly interactive: boolean;
  readonly now: () => number;
  readonly lostReplyFollowMilliseconds?: number;
  readonly pause?: (milliseconds: number) => Effect.Effect<void>;
}

const messagingChannelRecordType = 'messaging-channel';
const lostReplyFollowMilliseconds = 30_000;
const waitSliceMilliseconds = 1_000;
const largestTelegramId = 2 ** 52;
const rejectedExitCode = 2;
const noLimitCap = 'no-limit';
const protocolErrorExitCode = 3;

interface StartedConnect {
  readonly channelId: string;
  readonly version: number;
  readonly botUsername: string;
  readonly startCode: string;
  readonly startCodeExpiresAt: string;
}

interface PendingAccount {
  readonly platformUserId: number;
  readonly displayName: string;
}

type FollowedConnect =
  | { readonly kind: 'awaiting_confirmation'; readonly account: PendingAccount }
  | { readonly kind: 'ended'; readonly end: RecordValue | undefined }
  | { readonly kind: 'expired' | 'wait_failed' };

type ConfirmationDecision = 'confirmed' | 'account_mismatch' | 'declined';

const telegramUserId = (value: unknown): number | undefined => {
  const raw = text(value);
  if (raw === undefined || !/^[1-9][0-9]{0,15}$/u.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed <= largestTelegramId ? parsed : undefined;
};

const tokenAndPassphraseDescriptors = (
  options: unknown,
): { readonly botTokenFd: number | undefined; readonly passphraseFd: number | undefined } => {
  const source = record(options) ?? {};
  const botTokenFd =
    source.botTokenFd === undefined ? undefined : descriptor(text(source.botTokenFd));
  if (source.botTokenFd !== undefined && botTokenFd === undefined) {
    throw new Error('--bot-token-fd must be a file descriptor number.');
  }
  const passphraseFd = secretFd(options);
  if (botTokenFd !== undefined && botTokenFd === passphraseFd) {
    throw new Error('--bot-token-fd and --secret-fd must name different descriptors.');
  }
  return { botTokenFd, passphraseFd };
};

export const registerMessagingCommands = (
  program: Command,
  bind: CuratedBinder<MessagingCommand>,
): void => {
  const messaging = program
    .command('messaging')
    .description('Connect and inspect messaging channels');
  const telegram = messaging
    .command('telegram')
    .description('Connect a Telegram bot that you created in @BotFather');
  bind(
    telegram
      .command('connect')
      .option('--bot-token-fd <fd>')
      .option('--confirm-account <id>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const { botTokenFd, passphraseFd } = tokenAndPassphraseDescriptors(options);
      const confirmAccount =
        source.confirmAccount === undefined ? undefined : telegramUserId(source.confirmAccount);
      if (source.confirmAccount !== undefined && confirmAccount === undefined) {
        throw new Error('--confirm-account must be a Telegram user ID.');
      }
      return {
        command: { kind: 'messaging-telegram-connect', botTokenFd, confirmAccount },
        secretFd: passphraseFd,
      };
    },
  );
  bind(
    telegram
      .command('decisions')
      .option('--mode <mode>')
      .option('--cap <usd>')
      .option('--accept-weakness')
      .option(noLimitConfirmations.perActionNotional.flag)
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      const mode = decisionModes[text(source.mode) ?? ''];
      if (mode === undefined) {
        throw new Error('--mode must be notify, reject, or approve-and-reject.');
      }
      const cap = text(source.cap);
      const parsed = MessagingDecisionSettingsSchema.safeParse(
        cap === undefined
          ? { kind: mode }
          : {
              kind: mode,
              cap: cap === noLimitCap ? { kind: 'unbounded' } : { kind: 'bounded', amount: cap },
            },
      );
      if (!parsed.success) {
        throw new Error(
          `--cap is a positive USD amount or ${noLimitCap}, required with --mode approve-and-reject and refused otherwise.`,
        );
      }
      return {
        command: {
          kind: 'messaging-telegram-decisions',
          settings: parsed.data,
          acceptWeakness: source.acceptWeakness === true,
          confirmedNoLimit: confirmedNoLimitFields(source),
        },
        secretFd: secretFd(options),
      };
    },
  );
  bind(
    telegram
      .command('token')
      .description('Manage the bot token of the Telegram messaging channel')
      .command('replace')
      .option('--bot-token-fd <fd>')
      .option('--secret-fd <fd>'),
    (options) => {
      const { botTokenFd, passphraseFd } = tokenAndPassphraseDescriptors(options);
      return {
        command: { kind: 'messaging-telegram-token-replace', botTokenFd },
        secretFd: passphraseFd,
      };
    },
  );
  bind(telegram.command('disconnect').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'messaging-telegram-disconnect' },
    secretFd: secretFd(options),
  }));
  bind(messaging.command('status').option('--secret-fd <fd>'), (options) => ({
    command: { kind: 'messaging-status' },
    secretFd: secretFd(options),
  }));
};

const line = <T>(runtime: MessagingRuntime, value: NotPromise<T>): void => {
  runtime.stdout.write(`${JSON.stringify(value)}\n`);
};

const invoke = (
  runtime: MessagingRuntime,
  operationId: string,
  input: unknown,
): Effect.Effect<RecordValue | undefined, unknown> =>
  Effect.map(changeState(runtime.connection, succeededOrReported, operationId, input), (result) =>
    containsSecretField(result) ? undefined : record(result),
  );

const malformedResponse = (runtime: MessagingRuntime): number => {
  line(runtime, { kind: 'command-failed', code: 'MALFORMED_RESPONSE' });
  runtime.stderr.write('malformed runtime response\n');
  return protocolErrorExitCode;
};

const startedConnect = (result: RecordValue): StartedConnect | undefined => {
  const channelId = text(result.channelId);
  const version = integer(result.version);
  const botUsername = text(result.botUsername);
  const startCode = text(result.startCode);
  const startCodeExpiresAt = text(result.startCodeExpiresAt);
  return result.kind === 'started' &&
    channelId !== undefined &&
    version !== undefined &&
    botUsername !== undefined &&
    startCode !== undefined &&
    startCodeExpiresAt !== undefined
    ? { channelId, version, botUsername, startCode, startCodeExpiresAt }
    : undefined;
};

const channelOf = (read: RecordValue | undefined, channelId: string): RecordValue | undefined =>
  Array.isArray(read?.channels)
    ? read.channels.map((entry) => record(entry)).find((entry) => entry?.channelId === channelId)
    : undefined;

const pendingAccountOf = (channel: RecordValue): PendingAccount | undefined => {
  const account = record(channel.pendingAccount);
  const platformUserId = integer(account?.platformUserId);
  const displayName = text(account?.displayName);
  return platformUserId === undefined || displayName === undefined
    ? undefined
    : { platformUserId, displayName };
};

const follow = (
  runtime: MessagingRuntime,
  started: StartedConnect,
): Effect.Effect<FollowedConnect, unknown> =>
  Effect.gen(function* () {
    const expiresAt = Date.parse(started.startCodeExpiresAt);
    let observed = started.version;
    while (runtime.now() < expiresAt) {
      const waited = record(
        yield* Effect.tryPromise({
          try: () =>
            runtime.connection.wait({
              recordType: messagingChannelRecordType,
              recordId: started.channelId,
              lastObservedVersion: observed,
              durationMs: Math.max(1, Math.min(waitSliceMilliseconds, expiresAt - runtime.now())),
            }),
          catch: (cause) => cause,
        }),
      );
      if (waited?.kind === 'record-unchanged') continue;
      if (waited?.kind !== 'record-changed') return { kind: 'wait_failed' as const };
      const channel = channelOf(
        yield* invoke(runtime, 'messaging.channels.read', {}),
        started.channelId,
      );
      if (channel === undefined) {
        const ended = channelOf(
          yield* invoke(runtime, 'messaging.channels.read', { channelId: started.channelId }),
          started.channelId,
        );
        return { kind: 'ended' as const, end: record(ended?.end) };
      }
      const account =
        channel.state === 'awaiting_confirmation' ? pendingAccountOf(channel) : undefined;
      if (account !== undefined) return { kind: 'awaiting_confirmation' as const, account };
      observed = integer(channel.version) ?? observed + 1;
    }
    return { kind: 'expired' as const };
  });

const cancelPending = (
  runtime: MessagingRuntime,
  channelId: string,
  outcome: Readonly<Record<string, unknown>>,
  exitCode: number,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const cancelled = yield* invoke(runtime, 'messaging.channel.cancel', { channelId });
    line(runtime, { ...outcome, cancelled: cancelled?.kind === 'cancelled' });
    return exitCode;
  });

const consentedOrRefusalShown = (runtime: MessagingRuntime, outcome: ConsentOutcome): boolean => {
  if (outcome === 'confirmed') return true;
  if (outcome !== 'declined') runtime.stderr.write(`${consentRefusalText(outcome)}\n`);
  return false;
};

const accountConfirmed = (
  command: Extract<MessagingCommand, { readonly kind: 'messaging-telegram-connect' }>,
  runtime: MessagingRuntime,
  account: PendingAccount,
): Effect.Effect<ConfirmationDecision> => {
  if (command.confirmAccount !== undefined) {
    return Effect.succeed(
      command.confirmAccount === account.platformUserId ? 'confirmed' : 'account_mismatch',
    );
  }
  return Effect.map(
    runtime.confirmSteps([
      {
        kind: 'yes-no',
        prompt: shownRow(
          literal('Connect the Telegram account '),
          account.displayName,
          joined(literal(' (user ID '), numeral(account.platformUserId), literal(')? [y/N] ')),
        ),
      },
    ]),
    (answer) => (consentedOrRefusalShown(runtime, answer) ? 'confirmed' : 'declined'),
  );
};

const connect = (
  command: Extract<MessagingCommand, { readonly kind: 'messaging-telegram-connect' }>,
  runtime: MessagingRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    if (command.confirmAccount === undefined && !runtime.interactive) {
      runtime.stderr.write(
        'No terminal can confirm the Telegram account. Pass --confirm-account <Telegram user ID>.\n',
      );
      line(runtime, { kind: 'command-failed', code: 'CONFIRMATION_REQUIRED' });
      return rejectedExitCode;
    }
    const token = yield* runtime.readBotToken(command.botTokenFd);
    if (token.kind === 'rejected') {
      runtime.stderr.write(`${token.message}\n`);
      line(runtime, { kind: 'command-failed', code: 'BOT_TOKEN_UNREADABLE' });
      return rejectedExitCode;
    }
    const result = yield* Effect.ensuring(
      token.reveal((botToken) => invoke(runtime, 'messaging.channel.connect', { botToken })),
      Effect.sync(() => token.wipe()),
    );
    if (result === undefined) return malformedResponse(runtime);
    const started = startedConnect(result);
    if (started === undefined) {
      line(runtime, result);
      return resultExitCode(result, new Set(['started']));
    }
    const link = `https://t.me/${started.botUsername}?start=${started.startCode}`;
    const manualStart = `/start ${started.startCode}`;
    line(runtime, {
      kind: 'start-link',
      channelId: started.channelId,
      botUsername: started.botUsername,
      link,
      manualStart,
      startCodeExpiresAt: started.startCodeExpiresAt,
    });
    runtime.stderr.write(
      `Open ${link} and tap Start, or send ${manualStart} to @${started.botUsername} in a private chat. The code works once, until ${started.startCodeExpiresAt}.\n`,
    );
    const followed = yield* exitingOnTermination(follow(runtime, started));
    switch (followed.kind) {
      case 'expired':
        return yield* cancelPending(
          runtime,
          started.channelId,
          { kind: 'start-code-expired' },
          rejectedExitCode,
        );
      case 'wait_failed':
        line(runtime, { kind: 'command-failed', code: 'WAIT_FAILED' });
        return protocolErrorExitCode;
      case 'ended':
        line(runtime, {
          kind: 'connect-ended',
          channelId: started.channelId,
          ...(followed.end === undefined ? {} : { end: followed.end }),
        });
        if (followed.end?.kind === 'conflict') {
          runtime.stderr.write(
            'Someone else polls this bot or set a webhook on it, so the connect ended. Revoke the bot token in @BotFather, then run `stendar messaging telegram connect` with the new token.\n',
          );
        }
        return rejectedExitCode;
      case 'awaiting_confirmation':
        break;
    }
    const decision = yield* accountConfirmed(command, runtime, followed.account);
    if (decision !== 'confirmed') {
      return yield* cancelPending(runtime, started.channelId, { kind: decision }, rejectedExitCode);
    }
    const confirmed = yield* invoke(runtime, 'messaging.channel.confirm', {
      channelId: started.channelId,
      platformUserId: followed.account.platformUserId,
    });
    if (confirmed === undefined) return malformedResponse(runtime);
    line(runtime, confirmed);
    return resultExitCode(confirmed, new Set(['confirmed']));
  });

const decisionModes: Readonly<Record<string, MessagingDecisionSettings['kind']>> =
  Object.fromEntries(
    MESSAGING_DECISION_MODES.map((mode) => [MESSAGING_DECISION_MODE_FLAGS[mode], mode]),
  );

const listedChannels = (read: RecordValue | undefined): readonly RecordValue[] | 'malformed' => {
  if (!Array.isArray(read?.channels)) return 'malformed';
  const channels: RecordValue[] = [];
  for (const entry of read.channels) {
    const channel = record(entry);
    if (channel === undefined) return 'malformed';
    channels.push(channel);
  }
  return channels;
};

type ActiveTelegramChannelRead =
  | {
      readonly kind: 'channel';
      readonly channelId: MessagingChannelId;
      readonly version: number;
      readonly settings: MessagingDecisionSettings;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' };

const activeTelegramChannel = (read: RecordValue | undefined): ActiveTelegramChannelRead => {
  const channels = listedChannels(read);
  if (channels === 'malformed') return { kind: 'malformed' };
  const channel = channels.find(
    (entry) => entry.channelKind === 'telegram' && entry.state === 'active',
  );
  if (channel === undefined) return { kind: 'none' };
  const channelId = MessagingChannelIdSchema.safeParse(channel.channelId);
  const version = integer(channel.version);
  const settings = MessagingDecisionSettingsSchema.safeParse(channel.decisionSettings);
  return channelId.success && version !== undefined && settings.success
    ? { kind: 'channel', channelId: channelId.data, version, settings: settings.data }
    : { kind: 'malformed' };
};

const weaknessAccepted = (
  command: Extract<MessagingCommand, { readonly kind: 'messaging-telegram-decisions' }>,
  runtime: MessagingRuntime,
  reduction: boolean,
): Effect.Effect<
  'accepted' | 'declined' | 'confirmation_required' | 'no_limit_confirmation_required'
> =>
  Effect.gen(function* () {
    if (reduction || command.settings.kind === 'notify') return 'accepted';
    const statementText = messagingWeaknessStatement(command.settings);
    const statement = `${statementText}\n`;
    const noLimitAsked =
      command.settings.kind === 'approve_and_reject' &&
      command.settings.cap.kind === 'unbounded' &&
      !command.confirmedNoLimit.has('perActionNotional');
    if (!runtime.interactive) {
      runtime.stderr.write(statement);
      if (!command.acceptWeakness) return 'confirmation_required';
      return noLimitAsked ? 'no_limit_confirmation_required' : 'accepted';
    }
    const shownStatement = joined(escaped(statementText), literal('\n'));
    const noLimitStep = (shown: TermsText): MessagingConsentStep => ({
      kind: 'phrase',
      prompt: joined(shown, noLimitPhrasePrompt('perActionNotional')),
      phrase: noLimitConfirmations.perActionNotional.phrase,
    });
    if (command.acceptWeakness && !noLimitAsked) {
      runtime.stderr.write(statement);
      return 'accepted';
    }
    const steps: readonly MessagingConsentStep[] = command.acceptWeakness
      ? [noLimitStep(shownStatement)]
      : [
          {
            kind: 'yes-no',
            prompt: joined(shownStatement, literal('Turn on these Telegram decisions? [y/N] ')),
          },
          ...(noLimitAsked ? [noLimitStep(literal(''))] : []),
        ];
    const consented = yield* runtime.confirmSteps(steps);
    return consentedOrRefusalShown(runtime, consented) ? 'accepted' : 'declined';
  });

const decisions = (
  command: Extract<MessagingCommand, { readonly kind: 'messaging-telegram-decisions' }>,
  runtime: MessagingRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const channel = activeTelegramChannel(yield* invoke(runtime, 'messaging.channels.read', {}));
    if (channel.kind === 'malformed') return malformedResponse(runtime);
    if (channel.kind === 'none') {
      line(runtime, { kind: 'command-failed', code: 'NO_ACTIVE_MESSAGING_CHANNEL' });
      return rejectedExitCode;
    }
    const reduction = messagingDecisionSettingsIsReduction({
      current: channel.settings,
      next: command.settings,
    });
    const accepted = yield* weaknessAccepted(command, runtime, reduction);
    if (accepted === 'confirmation_required') {
      runtime.stderr.write(
        'No terminal can confirm the weakness statement. Pass --accept-weakness to accept it.\n',
      );
      line(runtime, { kind: 'command-failed', code: 'WEAKNESS_CONFIRMATION_REQUIRED' });
      return rejectedExitCode;
    }
    if (accepted === 'no_limit_confirmation_required') {
      const refusal = noLimitConfirmationRequired('perActionNotional');
      runtime.stderr.write(`${refusal.message}\n`);
      line(runtime, { kind: 'command-failed', code: refusal.code });
      return rejectedExitCode;
    }
    if (accepted === 'declined') {
      line(runtime, { kind: 'declined' });
      return rejectedExitCode;
    }
    const operation = reduction
      ? MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION
      : MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION;
    const materialVersions = messagingDecisionSettingsMaterial({
      operation,
      channelId: channel.channelId,
      channelVersion: channel.version,
      settings: command.settings,
      weaknessRevision: MESSAGING_WEAKNESS_STATEMENT_REVISION,
    });
    const begun = record(
      yield* Effect.tryPromise({
        try: () => runtime.connection.beginFreshChallenge(operation, materialVersions),
        catch: (cause) => cause,
      }),
    );
    const challengeId = text(begun?.challengeId);
    const challenge = text(begun?.challenge);
    if (begun?.kind !== 'challenge' || challengeId === undefined || challenge === undefined) {
      return malformedResponse(runtime);
    }
    const result = yield* invoke(runtime, operation, {
      channelId: channel.channelId,
      expectedVersion: channel.version,
      settings: command.settings,
      weaknessRevision: MESSAGING_WEAKNESS_STATEMENT_REVISION,
      challengeId,
      signature: runtime.connection.decisionSignature({
        challengeId,
        challenge,
        operation,
        materialVersions,
      }),
    });
    if (result === undefined) return malformedResponse(runtime);
    line(runtime, result);
    return resultExitCode(result, new Set(['changed']));
  });

type TelegramChannelRead =
  | {
      readonly kind: 'channel';
      readonly channelId: string;
      readonly state: unknown;
      readonly version: number;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' };

const openTelegramChannel = (read: RecordValue | undefined): TelegramChannelRead => {
  const channels = listedChannels(read);
  if (channels === 'malformed') return { kind: 'malformed' };
  const channel = channels.find(
    (entry) => entry.channelKind === 'telegram' && entry.state !== 'disconnected',
  );
  if (channel === undefined) return { kind: 'none' };
  const channelId = MessagingChannelIdSchema.safeParse(channel.channelId);
  const version = integer(channel.version);
  if (!channelId.success || version === undefined) return { kind: 'malformed' };
  return { kind: 'channel', channelId: channelId.data, state: channel.state, version };
};

const followAfterLostReply = (
  runtime: MessagingRuntime,
  channelId: string,
  fromVersion: number,
  settled: (channel: RecordValue) => boolean,
): Effect.Effect<{
  readonly settled: boolean;
  readonly channel: RecordValue | undefined;
}> => {
  let lastStored: RecordValue | undefined;
  return Effect.gen(function* () {
    const deadline =
      runtime.now() + (runtime.lostReplyFollowMilliseconds ?? lostReplyFollowMilliseconds);
    const pause = runtime.pause ?? ((milliseconds: number) => Effect.sleep(milliseconds));
    let observed = fromVersion;
    for (;;) {
      const read = yield* invoke(runtime, 'messaging.channels.read', { channelId }).pipe(
        Effect.map((value) => ({ answered: true, channel: channelOf(value, channelId) })),
        Effect.catch(() => Effect.succeed({ answered: false, channel: undefined })),
      );
      const channel = read.channel;
      if (channel !== undefined && settled(channel)) return { settled: true, channel };
      lastStored = channel ?? lastStored;
      const remaining = deadline - runtime.now();
      if (remaining <= 0) return { settled: false, channel: lastStored };
      observed = integer(channel?.version) ?? observed;
      const slice = Math.max(1, Math.min(waitSliceMilliseconds, remaining));
      const waited = yield* Effect.tryPromise({
        try: () =>
          runtime.connection.wait({
            recordType: messagingChannelRecordType,
            recordId: channelId,
            lastObservedVersion: observed,
            durationMs: slice,
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!read.answered || !waited) yield* pause(slice);
    }
  }).pipe(
    exitingOnTermination,
    Effect.catchDefect((defect) =>
      defect instanceof TerminationReceived
        ? Effect.succeed({ settled: false, channel: lastStored })
        : Effect.die(defect),
    ),
  );
};

const unconfirmed = (
  runtime: MessagingRuntime,
  input: {
    readonly kind: 'replace-unconfirmed' | 'disconnect-unconfirmed';
    readonly unknown: InvocationOutcomeUnknown;
    readonly lostRequestId: string | undefined;
    readonly channel: RecordValue | undefined;
  },
): number => {
  const exitCode = integrationExitCodes.outcomeUnknown;
  writeCommandResults(runtime.stdout, {
    printed: [
      JSON.stringify({
        kind: input.kind,
        channel: input.channel ?? null,
        operationId: input.unknown.operationId,
        code: input.unknown.code,
      }),
    ],
    exitCode,
    connection: { lastRequestId: () => input.lostRequestId },
  });
  runtime.stderr.write(
    `${outcomeUnknownStatement(input.unknown, { check: checkWith('stendar messaging status') })}\n`,
  );
  return exitCode;
};

const previousTokenWarning =
  "Telegram still accepts the previous bot token, or Stendar could not check it. Anyone who holds that token can still read and edit the bot's messages. Revoke it in @BotFather, then run `stendar messaging telegram token replace` with the new token.\n";

const tokenReplace = (
  command: Extract<MessagingCommand, { readonly kind: 'messaging-telegram-token-replace' }>,
  runtime: MessagingRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const channel = openTelegramChannel(yield* invoke(runtime, 'messaging.channels.read', {}));
    if (channel.kind === 'malformed') return malformedResponse(runtime);
    if (channel.kind === 'none' || channel.state !== 'active') {
      line(runtime, { kind: 'command-failed', code: 'NO_ACTIVE_MESSAGING_CHANNEL' });
      return rejectedExitCode;
    }
    const token = yield* runtime.readBotToken(command.botTokenFd);
    if (token.kind === 'rejected') {
      runtime.stderr.write(`${token.message}\n`);
      line(runtime, { kind: 'command-failed', code: 'BOT_TOKEN_UNREADABLE' });
      return rejectedExitCode;
    }
    const replaceRequestId = MessagingReplaceRequestIdSchema.parse(
      `mrq_${randomBytes(16).toString('hex')}`,
    );
    const replied = yield* Effect.exit(
      Effect.ensuring(
        token.reveal((botToken) =>
          invoke(runtime, 'messaging.channel.credential.replace', {
            channelId: channel.channelId,
            botToken,
            replaceRequestId,
          }),
        ),
        Effect.sync(() => token.wipe()),
      ),
    );
    if (Exit.isFailure(replied)) {
      const lostRequestId = runtime.connection.lastRequestId();
      const failure = Cause.squash(replied.cause);
      const unknown = outcomeUnknownAfter(failure, {
        operationId: 'messaging.channel.credential.replace',
      });
      if (unknown === undefined) return yield* Effect.fail(failure);
      runtime.stderr.write(previousTokenWarning);
      const followed = yield* followAfterLostReply(
        runtime,
        channel.channelId,
        channel.version,
        (stored) =>
          stored.state === 'active' && stored.credentialReplaceRequestId === replaceRequestId,
      );
      if (followed.settled) {
        line(runtime, {
          kind: 'replaced',
          channelId: channel.channelId,
          version: integer(followed.channel?.version),
        });
        return 0;
      }
      return unconfirmed(runtime, {
        kind: 'replace-unconfirmed',
        unknown,
        lostRequestId,
        channel: followed.channel,
      });
    }
    const result = replied.value;
    if (result === undefined) return malformedResponse(runtime);
    line(runtime, result);
    if (result.kind === 'replaced' && result.previousTokenRevoked !== true) {
      runtime.stderr.write(previousTokenWarning);
    }
    return resultExitCode(result, new Set(['replaced']));
  });

const disconnect = (runtime: MessagingRuntime): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const channel = openTelegramChannel(yield* invoke(runtime, 'messaging.channels.read', {}));
    if (channel.kind === 'malformed') return malformedResponse(runtime);
    if (channel.kind === 'none') {
      line(runtime, { kind: 'command-failed', code: 'NO_MESSAGING_CHANNEL' });
      return rejectedExitCode;
    }
    const operationId =
      channel.state === 'active' ? 'messaging.channel.disconnect' : 'messaging.channel.cancel';
    const replied = yield* Effect.exit(
      invoke(runtime, operationId, { channelId: channel.channelId }),
    );
    if (Exit.isFailure(replied)) {
      const lostRequestId = runtime.connection.lastRequestId();
      const failure = Cause.squash(replied.cause);
      const unknown = outcomeUnknownAfter(failure, { operationId });
      if (unknown === undefined) return yield* Effect.fail(failure);
      const expectedEnd = channel.state === 'active' ? 'disconnected' : 'cancelled';
      const followed = yield* followAfterLostReply(
        runtime,
        channel.channelId,
        channel.version,
        (stored) => stored.state === 'disconnected' && record(stored.end)?.kind === expectedEnd,
      );
      if (followed.settled) {
        line(runtime, {
          kind: expectedEnd,
          channelId: channel.channelId,
          version: integer(followed.channel?.version),
        });
        return 0;
      }
      return unconfirmed(runtime, {
        kind: 'disconnect-unconfirmed',
        unknown,
        lostRequestId,
        channel: followed.channel,
      });
    }
    const result = replied.value;
    if (result === undefined) return malformedResponse(runtime);
    line(runtime, result);
    return resultExitCode(result, new Set(['disconnected', 'cancelled']));
  });

const status = (runtime: MessagingRuntime): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const read = yield* invoke(runtime, 'messaging.channels.read', {});
    if (read === undefined) return malformedResponse(runtime);
    line(runtime, read);
    for (const channel of Array.isArray(read.channels) ? read.channels : []) {
      const nextStep = text(record(record(channel)?.conflict)?.nextStep);
      if (nextStep !== undefined) runtime.stderr.write(`${nextStep}\n`);
    }
    return resultExitCode(read, new Set(['channels']));
  });

const runMessaging = (
  command: MessagingCommand,
  runtime: MessagingRuntime,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'messaging-telegram-connect':
      return connect(command, runtime);
    case 'messaging-telegram-decisions':
      return decisions(command, runtime);
    case 'messaging-telegram-token-replace':
      return tokenReplace(command, runtime);
    case 'messaging-telegram-disconnect':
      return disconnect(runtime);
    case 'messaging-status':
      return status(runtime);
  }
};

export const runMessagingCommand = (
  command: MessagingCommand,
  runtime: MessagingRuntime,
): Effect.Effect<number, unknown> =>
  runMessaging(command, runtime).pipe(
    Effect.catch((cause) =>
      cause instanceof InvocationOutcomeUnknown
        ? Effect.sync(() =>
            reportOutcomeUnknownEnvelope(
              runtime,
              runtime.connection,
              cause,
              checkWith('stendar messaging status'),
            ),
          )
        : Effect.fail(cause),
    ),
  );
