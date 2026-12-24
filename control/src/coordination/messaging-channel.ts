import { confirmGrantInTransaction } from '../identity/owner/assembly.js';
import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { Cause, Effect } from 'effect';
import { readActionRow, readStoredPlan } from '../actions/assembly.js';
import { readLatestProposalAssignment } from '../authority/proposals/assembly.js';
import { DecisionMaterialSchema } from '../authority/proposals/index.js';
import type { AuditPersistenceAccess } from '../audit/assembly.js';
import type { AuditRecordInput } from '../audit/index.js';
import {
  MESSAGING_AUDIT_EVENTS,
  advanceMessagingPollPosition,
  cancelMessagingChannel,
  changeMessagingDecisionSettings,
  compactMessagingDelivery,
  disconnectMessagingChannel,
  listMessagingDeliveries,
  recordMessagingConflict,
  replaceMessagingCredential,
  incrementMessagingRefusedTaps,
  listPendingMessagingReferences,
  retireMessagingReferences,
  takeClosedMessagingRefusedTaps,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  findOpenTelegramChannel,
  isMessagingCredentialHandleReferenced,
  listOpenPairedPhones,
  listOpenTelegramChannels,
  listUnfinishedMessagingSecretEffects,
  markMessagingSecretEffectAbandoned,
  markMessagingSecretEffectApplied,
  markMessagingSecretEffectRemoved,
  messagingStartCodeExpired,
  messagingChannelBot,
  readMessagingChannel,
  readTelegramChannel,
  readMessagingPollPosition,
  readMessagingSecretEffect,
  recordMessagingSecretEffectIntent,
  type MessagingSecretEffectRecord,
} from '../authority/messaging/assembly.js';
import {
  MESSAGING_CONFLICT_NEXT_STEP,
  messagingChannelPaused,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MESSAGING_START_CODE_LIFETIME_MILLISECONDS,
  messagingWeaknessStatementRevision,
  messagingDecisionSettingsMaterial,
  messagingDecisionSettingsIsReduction,
  messagingSettingsAllowOutcome,
  type MessagingDecisionSettings,
  type MessagingDecisionSettingsChangeResult,
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingSecretEffectIdSchema,
  messagingStartCodeHash,
  mintMessagingStartCode,
  type MessagingAccount,
  type MessagingChannel,
  type PairedPhoneChannel,
  type TelegramChannel,
  type MessagingChannelId,
  type MessagingChannelView,
  type MessagingConflict,
  type MessagingConflictReason,
  type MessagingDelivery,
  type MessagingConfirmResult,
  type MessagingConnectResult,
  type MessagingCredentialHandle,
  type MessagingOperationPrograms,
  type MessagingSecretEffectId,
  type MessagingStartCode,
  type TelegramBot,
  type TelegramChatId,
  type TelegramMessageId,
  type TelegramUpdateId,
  type TelegramUserId,
} from '../authority/messaging/index.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../identity/index.js';
import {
  ReadSnapshot,
  Unchanged,
  leaveSecretEffectForRecovery,
  annotateLog,
  secretEffectRecoveryStep,
  type MessagingCredentialCustody,
  type ProductDatabaseResource,
  type ResourceUnavailable,
  type SecretEffectRecoveryStep,
  type StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';
import {
  decisionChallengeMaterialCanonical,
  type HumanSessionService,
} from '../identity/sessions/assembly.js';
import { asStorageError } from './execution-start.js';
import {
  decideMessagingTap,
  type MessagingDecisionAccess,
  type MessagingDecisionResult,
  type MessagingTap,
  type UnreadFact,
} from './messaging-decision.js';
import { financialAuditAppender, financialNow, type FinancialNow } from './financial-support.js';
import { makeSingleOwnerGrantWrite, makeSingleOwnerWrite } from './owner-programs.js';

export type MessagingBotCheckResult =
  | { readonly kind: 'verified'; readonly bot: TelegramBot }
  | { readonly kind: 'token_rejected' }
  | { readonly kind: 'webhook_set' }
  | { readonly kind: 'unavailable' };

export type MessagingBotCheck = (input: {
  readonly credentialHandle: MessagingCredentialHandle;
}) => Effect.Effect<MessagingBotCheckResult>;

export interface MessagingOpenMessage {
  readonly messageId: TelegramMessageId;
  readonly title: string;
}

export type MessagingButtonClear = (input: {
  readonly channelId: MessagingChannelId;
  readonly credentialHandle: MessagingCredentialHandle;
  readonly chatId: TelegramChatId;
  readonly messages: readonly MessagingOpenMessage[];
}) => Effect.Effect<void>;

export type MessagingCoordinationAccess = MessagingDecisionAccess & AuditPersistenceAccess;

export interface MessagingChannelDependencies {
  readonly resource: ProductDatabaseResource;
  readonly access: MessagingCoordinationAccess;
  readonly clock: TrustedClockResource;
  readonly custody: MessagingCredentialCustody;
  readonly checkBot: MessagingBotCheck;
  readonly clearButtons: MessagingButtonClear;
  readonly sessions: Pick<HumanSessionService, 'spendDecisionChallenge'> & {
    readonly resource: ProductDatabaseResource;
  };
  readonly runtimeInstanceId: string;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export interface MessagingPollTarget {
  readonly channelId: MessagingChannelId;
  readonly credentialHandle: MessagingCredentialHandle;
  readonly afterUpdateId: TelegramUpdateId | null;
  readonly enrolledUserId: TelegramUserId | null;
}

export interface MessagingStartCodeUpdate {
  readonly code: MessagingStartCode;
  readonly account: MessagingAccount;
}

export interface MessagingTapAnswer {
  readonly callbackQueryId: string;
  readonly result: MessagingDecisionResult;
}

export type MessagingPollBatchResult =
  | {
      readonly kind: 'committed';
      readonly claimed: number;
      readonly taps: readonly MessagingTapAnswer[];
    }
  | { readonly kind: 'clock_uncertain' | 'channel_closed' };

export interface MessagingRecoveryReport {
  readonly applied: number;
  readonly removed: number;
  readonly failed: number;
}

export interface MessagingChannelPrograms extends MessagingOperationPrograms {
  readonly pollTargets: () => Effect.Effect<
    readonly MessagingPollTarget[],
    StorageTransactionError
  >;
  readonly commitPollBatch: (input: {
    readonly channelId: MessagingChannelId;
    readonly lastUpdateId: TelegramUpdateId | null;
    readonly startCodes: readonly MessagingStartCodeUpdate[];
    readonly taps: readonly MessagingTap[];
  }) => Effect.Effect<MessagingPollBatchResult, StorageTransactionError>;
  readonly recoverAtStartup: () => Effect.Effect<MessagingRecoveryReport, StorageTransactionError>;
  readonly retryRemovals: () => Effect.Effect<void, ResourceUnavailable | StorageTransactionError>;
  readonly recordConflict: (input: {
    readonly channelId: MessagingChannelId;
    readonly reason: MessagingConflictReason;
  }) => Effect.Effect<MessagingConflictRecordResult, StorageTransactionError>;
}

export interface MessagingConflictRecordResult {
  readonly kind: 'paused' | 'ended' | 'unchanged';
}

type AppendAuditInWrite = (context: TransactionContext, record: AuditRecordInput) => void;

const refusedTapMinuteMilliseconds = 60_000;
const connectRemovalFailureMessage = 'messaging channel connect handle removal failed';
const cancelRemovalFailureMessage = 'messaging channel cancel handle removal failed';
const replaceRemovalFailureMessage = 'messaging credential replace handle removal failed';
const disconnectRemovalFailureMessage = 'messaging channel disconnect handle removal failed';
const conflictRemovalFailureMessage = 'messaging channel conflict handle removal failed';
const sweepRemovalFailureMessage = 'messaging channel secret effect sweep removal failed';

type ConnectCommit =
  | {
      readonly kind: 'started';
      readonly channel: TelegramChannel;
      readonly superseded: MessagingSecretEffectRecord | null;
    }
  | { readonly kind: 'channel_exists' };

type RecoveryOutcome = 'applied' | 'removed' | 'failed' | 'skipped';

const botCheckRefusals = {
  token_rejected: 'token_rejected',
  webhook_set: 'webhook_set',
  unavailable: 'telegram_unavailable',
} as const satisfies Record<
  Exclude<MessagingBotCheckResult['kind'], 'verified'>,
  MessagingConnectResult['kind']
>;

const recoveryCommits = {
  mark_applied: { mark: markMessagingSecretEffectApplied, outcome: 'applied' },
  delete_then_mark_removed: { mark: markMessagingSecretEffectRemoved, outcome: 'removed' },
  mark_removed: { mark: markMessagingSecretEffectRemoved, outcome: 'removed' },
} as const satisfies Record<
  Exclude<SecretEffectRecoveryStep, 'none'>,
  {
    readonly mark: typeof markMessagingSecretEffectApplied;
    readonly outcome: RecoveryOutcome;
  }
>;

const sameConflict = (left: MessagingConflict, right: MessagingConflict): boolean =>
  left.kind === 'none'
    ? right.kind === 'none'
    : right.kind === 'detected' &&
      left.reason === right.reason &&
      left.detectedAt === right.detectedAt;

const removableBeforeDeletion = (record: MessagingSecretEffectRecord): boolean =>
  (record.kind === 'import' && record.state === 'abandoned') ||
  (record.kind === 'delete' && record.state === 'intended');

export const makeMessagingChannelPrograms = (
  dependencies: MessagingChannelDependencies,
): MessagingChannelPrograms => {
  const { resource, access, clock, custody, checkBot, clearButtons, sessions, runtimeInstanceId } =
    dependencies;
  const randomBytes = dependencies.randomBytes ?? nodeRandomBytes;
  const runSingleOwnerWrite = makeSingleOwnerWrite({ resource, access, clock });
  const runSingleOwnerGrantWrite = makeSingleOwnerGrantWrite({ resource, access, clock });
  const appendAuditRecordInWrite = financialAuditAppender({ resource, access });

  const hex = (): string => Buffer.from(randomBytes(16)).toString('hex');

  const auditRecord = (input: {
    readonly eventType: (typeof MESSAGING_AUDIT_EVENTS)[keyof typeof MESSAGING_AUDIT_EVENTS];
    readonly actorId: HumanId | null;
    readonly evidence: Readonly<Record<string, unknown>>;
    readonly recordedAt: string;
  }): AuditRecordInput => ({
    id: `aud_${hex()}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: input.eventType,
    actorId: input.actorId,
    evidence: input.evidence,
  });

  const channelAudit = (
    appendAudit: AppendAuditInWrite,
    context: TransactionContext,
    input: {
      readonly eventType: (typeof MESSAGING_AUDIT_EVENTS)[keyof typeof MESSAGING_AUDIT_EVENTS];
      readonly channel: MessagingChannel;
      readonly recordedAt: string;
    },
  ): void => {
    appendAudit(
      context,
      auditRecord({
        eventType: input.eventType,
        actorId: input.channel.humanId,
        evidence: { channelId: input.channel.channelId, channelKind: input.channel.kind },
        recordedAt: input.recordedAt,
      }),
    );
  };

  const secretEffectAudit = (
    appendAudit: AppendAuditInWrite,
    context: TransactionContext,
    input: {
      readonly eventType: (typeof MESSAGING_AUDIT_EVENTS)[keyof typeof MESSAGING_AUDIT_EVENTS];
      readonly record: MessagingSecretEffectRecord;
      readonly actorId: HumanId | null;
      readonly recordedAt: string;
      readonly step?: SecretEffectRecoveryStep;
    },
  ): void => {
    appendAudit(
      context,
      auditRecord({
        eventType: input.eventType,
        actorId: input.actorId,
        evidence: {
          secretEffectId: input.record.secretEffectId,
          kind: input.record.kind,
          state: input.record.state,
          ...(input.step === undefined ? {} : { step: input.step }),
        },
        recordedAt: input.recordedAt,
      }),
    );
  };

  const recordDeleteIntent = (
    context: TransactionContext,
    support: { readonly recordedAt: string; readonly appendAudit: AppendAuditInWrite },
    channel: TelegramChannel,
  ): MessagingSecretEffectRecord => {
    const record = recordMessagingSecretEffectIntent(context, {
      access,
      secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${hex()}`),
      kind: 'delete',
      credentialHandle: channel.credentialHandle,
      channelId: channel.channelId,
      recordedAt: support.recordedAt,
    });
    secretEffectAudit(support.appendAudit, context, {
      eventType: MESSAGING_AUDIT_EVENTS.secretEffectIntended,
      record,
      actorId: channel.humanId,
      recordedAt: support.recordedAt,
    });
    return record;
  };

  const removeHandle = (
    secretEffectId: MessagingSecretEffectId,
  ): Effect.Effect<void, ResourceUnavailable | StorageTransactionError> =>
    Effect.gen(function* () {
      const record = yield* resource.read((context) =>
        Effect.sync(() => readMessagingSecretEffect(context, { access, secretEffectId })),
      );
      if (record === null || record.state === 'removed' || !removableBeforeDeletion(record)) {
        return;
      }
      yield* custody.deleteHandle({ handle: record.credentialHandle });
      yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt, appendAudit }) => {
          const current = readMessagingSecretEffect(context, { access, secretEffectId });
          if (current === null || current.state === 'removed') return;
          const removed = markMessagingSecretEffectRemoved(context, {
            access,
            secretEffectId,
            recordedAt,
          });
          secretEffectAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
            record: removed,
            actorId: null,
            recordedAt,
          });
        },
      });
    });

  const leaveForRecovery = (
    removal: Effect.Effect<void, ResourceUnavailable | StorageTransactionError>,
    failure: { readonly message: string; readonly record: MessagingSecretEffectRecord },
  ): Effect.Effect<void> =>
    leaveSecretEffectForRecovery(removal, {
      message: failure.message,
      annotations: {
        channelId: failure.record.channelId,
        secretEffectId: failure.record.secretEffectId,
      },
    });

  const importToken = (
    handle: MessagingCredentialHandle,
    botToken: string,
  ): Effect.Effect<boolean> =>
    custody.importBearer({ handle, value: botToken, destination: { kind: 'telegram' } }).pipe(
      Effect.as(true),
      Effect.catchTags({
        ProtectedSecretAlreadyExists: () => Effect.succeed(false),
        ResourceUnavailable: () => Effect.succeed(false),
      }),
    );

  const abandonImport = (
    record: MessagingSecretEffectRecord,
    humanId: HumanId,
    message = connectRemovalFailureMessage,
  ): Effect.Effect<void> =>
    leaveForRecovery(
      Effect.andThen(
        runSingleOwnerWrite({
          requireTrustedTime: false,
          write: (context, { recordedAt, appendAudit }) => {
            const abandoned = markMessagingSecretEffectAbandoned(context, {
              access,
              secretEffectId: record.secretEffectId,
              recordedAt,
            });
            secretEffectAudit(appendAudit, context, {
              eventType: MESSAGING_AUDIT_EVENTS.secretEffectAbandoned,
              record: abandoned,
              actorId: humanId,
              recordedAt,
            });
          },
        }),
        removeHandle(record.secretEffectId),
      ),
      { message, record },
    );

  const connect: MessagingChannelPrograms['connect'] = ({ humanId, botToken, grant }) =>
    Effect.gen(function* () {
      const open = yield* resource.read((context) =>
        Effect.sync(() => findOpenTelegramChannel(context, { access, humanId })),
      );
      if (open?.status.state === 'active') return { kind: 'channel_exists' as const };
      const channelId = MessagingChannelIdSchema.parse(`mch_${hex()}`);
      const credentialHandle = MessagingCredentialHandleSchema.parse(`mcr_${hex()}`);
      const intent = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: false,
        grant,
        write: (context, { recordedAt, appendAudit }) => {
          const record = recordMessagingSecretEffectIntent(context, {
            access,
            secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${hex()}`),
            kind: 'import',
            credentialHandle,
            channelId,
            recordedAt,
          });
          secretEffectAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.secretEffectIntended,
            record,
            actorId: humanId,
            recordedAt,
          });
          return record;
        },
      });
      const imported = yield* importToken(credentialHandle, botToken);
      if (!imported) {
        yield* abandonImport(intent, humanId);
        return { kind: 'custody_unavailable' as const };
      }
      const checked = yield* checkBot({ credentialHandle });
      if (checked.kind !== 'verified') {
        yield* abandonImport(intent, humanId);
        return { kind: botCheckRefusals[checked.kind] };
      }
      const startCode = yield* mintMessagingStartCode(randomBytes).pipe(
        Effect.catchTag('MessagingStartCodeExhausted', () => Effect.succeed(null)),
      );
      if (startCode === null) {
        yield* abandonImport(intent, humanId);
        return { kind: 'start_code_unavailable' as const };
      }
      const committed = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: true,
        grant,
        write: (context, support): ConnectCommit => {
          const current = findOpenTelegramChannel(context, { access, humanId });
          if (current?.status.state === 'active') return { kind: 'channel_exists' };
          let superseded: MessagingSecretEffectRecord | null = null;
          if (current !== null) {
            const cancelled = cancelMessagingChannel(context, {
              access,
              channelId: current.channelId,
              humanId,
              recordedAt: support.recordedAt,
            });
            if (cancelled.kind !== 'cancelled') return { kind: 'channel_exists' };
            channelAudit(support.appendAudit, context, {
              eventType: MESSAGING_AUDIT_EVENTS.cancelled,
              channel: cancelled.channel,
              recordedAt: support.recordedAt,
            });
            superseded = recordDeleteIntent(context, support, cancelled.channel);
          }
          const channel = createMessagingChannel(context, {
            access,
            channelId,
            humanId,
            bot: checked.bot,
            credentialHandle,
            startCodeHash: startCode.codeHash,
            startCodeExpiresAt: new Date(
              Date.parse(support.recordedAt) + MESSAGING_START_CODE_LIFETIME_MILLISECONDS,
            ).toISOString(),
            recordedAt: support.recordedAt,
          });
          markMessagingSecretEffectApplied(context, {
            access,
            secretEffectId: intent.secretEffectId,
            recordedAt: support.recordedAt,
          });
          channelAudit(support.appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.connectStarted,
            channel,
            recordedAt: support.recordedAt,
          });
          return { kind: 'started', channel, superseded };
        },
      }).pipe(Effect.tapError(() => abandonImport(intent, humanId)));
      if (committed.kind !== 'started') {
        yield* abandonImport(intent, humanId);
        return { kind: committed.kind };
      }
      if (committed.superseded !== null) {
        yield* leaveForRecovery(removeHandle(committed.superseded.secretEffectId), {
          message: connectRemovalFailureMessage,
          record: committed.superseded,
        });
      }
      const { channel } = committed;
      if (channel.status.state !== 'awaiting_start') {
        return yield* Effect.die(new TypeError('a new messaging channel awaits its start code'));
      }
      return {
        kind: 'started' as const,
        channelId: channel.channelId,
        version: channel.version,
        botUsername: channel.bot.botUsername,
        startCode: startCode.code,
        startCodeExpiresAt: channel.status.startCodeExpiresAt,
      };
    });

  const confirm: MessagingChannelPrograms['confirm'] = ({ grant, ...input }) =>
    runSingleOwnerGrantWrite({
      requireTrustedTime: false,
      grant,
      write: (context, { recordedAt, appendAudit }): MessagingConfirmResult => {
        const confirmed = confirmMessagingChannel(context, { access, ...input, recordedAt });
        if (confirmed.kind !== 'confirmed') return { kind: confirmed.kind };
        channelAudit(appendAudit, context, {
          eventType: MESSAGING_AUDIT_EVENTS.connected,
          channel: confirmed.channel,
          recordedAt,
        });
        return {
          kind: 'confirmed',
          channelId: confirmed.channel.channelId,
          version: confirmed.channel.version,
        };
      },
    });

  const cancel: MessagingChannelPrograms['cancel'] = (input) =>
    Effect.gen(function* () {
      const cancelled = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const result = cancelMessagingChannel(context, {
            access,
            ...input,
            recordedAt: support.recordedAt,
          });
          if (result.kind !== 'cancelled') return { kind: result.kind } as const;
          channelAudit(support.appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.cancelled,
            channel: result.channel,
            recordedAt: support.recordedAt,
          });
          return {
            kind: 'cancelled' as const,
            channel: result.channel,
            deletion: recordDeleteIntent(context, support, result.channel),
          };
        },
      });
      if (cancelled.kind !== 'cancelled') return { kind: cancelled.kind };
      yield* leaveForRecovery(removeHandle(cancelled.deletion.secretEffectId), {
        message: cancelRemovalFailureMessage,
        record: cancelled.deletion,
      });
      return {
        kind: 'cancelled' as const,
        channelId: cancelled.channel.channelId,
        version: cancelled.channel.version,
      };
    });

  const telegramView = (
    context: TransactionContext,
    channel: TelegramChannel,
  ): MessagingChannelView => {
    const { status } = channel;
    const fields = {
      channelId: channel.channelId,
      channelKind: channel.kind,
      version: channel.version,
      lastSuccessfulPollAt: readMessagingPollPosition(context, {
        access,
        channelId: channel.channelId,
      }).lastSuccessfulPollAt,
      decisionSettings: status.state === 'active' ? status.settings : null,
      pendingAccount:
        status.state === 'awaiting_confirmation'
          ? {
              platformUserId: status.account.platformUserId,
              displayName: status.account.displayName,
            }
          : null,
    };
    switch (status.state) {
      case 'awaiting_start':
      case 'awaiting_confirmation':
        return { ...fields, state: status.state };
      case 'active':
        return {
          ...fields,
          state: status.state,
          credentialReplaceRequestId: channel.credentialReplaceRequestId,
          conflict:
            status.conflict.kind === 'none'
              ? status.conflict
              : { ...status.conflict, nextStep: MESSAGING_CONFLICT_NEXT_STEP },
        };
      case 'disconnected':
        return { ...fields, state: status.state, end: status.end };
    }
  };

  const pairedPhoneView = (channel: PairedPhoneChannel): MessagingChannelView => {
    const fields = {
      channelId: channel.channelId,
      channelKind: channel.kind,
      version: channel.version,
      name: channel.name,
      createdAt: channel.createdAt,
      lastContactAt: channel.lastContactAt,
    };
    switch (channel.status.state) {
      case 'active':
        return {
          ...fields,
          state: 'active',
          decisionSettings: channel.status.settings,
          passkeyRegistered: channel.status.passkey !== null,
          passkeyRegisteredAt: channel.status.passkey?.registeredAt ?? null,
        };
      case 'disconnected':
        return {
          ...fields,
          state: 'disconnected',
          end: channel.status.end,
          decisionSettings: null,
          passkeyRegistered: false,
          passkeyRegisteredAt: null,
        };
    }
  };

  const channelView = (
    context: TransactionContext,
    channel: MessagingChannel,
  ): MessagingChannelView =>
    channel.kind === 'telegram' ? telegramView(context, channel) : pairedPhoneView(channel);

  const read: MessagingChannelPrograms['read'] = ({ humanId, channelId }) =>
    resource.read((context) =>
      Effect.sync(() => {
        const channels =
          channelId === undefined
            ? [
                findOpenTelegramChannel(context, { access, humanId }),
                ...listOpenPairedPhones(context, { access, humanId }),
              ]
            : [readMessagingChannel(context, { access, channelId })];
        return channels.flatMap((channel) =>
          channel === null || channel.humanId !== humanId ? [] : [channelView(context, channel)],
        );
      }),
    );

  const replaceCredential: MessagingChannelPrograms['replaceCredential'] = ({
    humanId,
    channelId,
    botToken,
    replaceRequestId,
    grant,
  }) =>
    Effect.gen(function* () {
      const channelRead = yield* resource.read((context) =>
        Effect.sync(() => ReadSnapshot.take(context, messagingChannelBot({ access, channelId }))),
      );
      const channel = channelRead.value;
      if (channel === null || channel.humanId !== humanId) return { kind: 'unknown' as const };
      if (channel.status.state !== 'active') return { kind: 'not_active' as const };
      const checkedConflict = channel.status.conflict;
      const credentialHandle = MessagingCredentialHandleSchema.parse(`mcr_${hex()}`);
      const intent = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: false,
        grant,
        write: (context, { recordedAt, appendAudit }) => {
          const record = recordMessagingSecretEffectIntent(context, {
            access,
            secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${hex()}`),
            kind: 'import',
            credentialHandle,
            channelId,
            recordedAt,
          });
          secretEffectAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.secretEffectIntended,
            record,
            actorId: humanId,
            recordedAt,
          });
          return record;
        },
      });
      const abandon = abandonImport(intent, humanId, replaceRemovalFailureMessage);
      const imported = yield* importToken(credentialHandle, botToken);
      if (!imported) {
        yield* abandon;
        return { kind: 'custody_unavailable' as const };
      }
      const bot = yield* checkBot({ credentialHandle });
      if (bot.kind !== 'verified') {
        yield* abandon;
        return { kind: botCheckRefusals[bot.kind] };
      }
      if (bot.bot.botUserId !== channel.bot.botUserId) {
        yield* abandon;
        return { kind: 'bot_mismatch' as const };
      }
      const committed = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: false,
        grant,
        write: (context, support) => {
          const confirmed = Unchanged.confirm(context, channelRead);
          const current = confirmed.current;
          if (current?.humanId !== humanId || current.status.state !== 'active') {
            return { kind: 'not_active' as const };
          }
          if (confirmed.kind === 'changed') return { kind: 'bot_mismatch' as const };
          const replaced = replaceMessagingCredential(context, {
            access,
            channel: current,
            checkedBot: confirmed.proof,
            credentialHandle,
            replaceRequestId,
            clearConflict: sameConflict(current.status.conflict, checkedConflict),
            recordedAt: support.recordedAt,
          });
          markMessagingSecretEffectApplied(context, {
            access,
            secretEffectId: intent.secretEffectId,
            recordedAt: support.recordedAt,
          });
          for (const delivery of listMessagingDeliveries(context, { access, channelId })) {
            if (delivery.state !== 'failed') continue;
            compactMessagingDelivery(context, {
              access,
              channelId,
              subject: {
                actionId: delivery.actionId,
                assignmentVersion: delivery.assignmentVersion,
              },
              version: delivery.version,
            });
          }
          channelAudit(support.appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.credentialReplaced,
            channel: replaced,
            recordedAt: support.recordedAt,
          });
          return {
            kind: 'replaced' as const,
            channel: replaced,
            previousHandle: current.credentialHandle,
            deletion: recordDeleteIntent(context, support, current),
          };
        },
      }).pipe(Effect.tapError(() => abandon));
      if (committed.kind !== 'replaced') {
        yield* abandon;
        return { kind: committed.kind };
      }
      const previous = yield* checkBot({ credentialHandle: committed.previousHandle });
      yield* leaveForRecovery(removeHandle(committed.deletion.secretEffectId), {
        message: replaceRemovalFailureMessage,
        record: committed.deletion,
      });
      return {
        kind: 'replaced' as const,
        channelId,
        version: committed.channel.version,
        previousTokenRevoked: previous.kind === 'token_rejected',
      };
    });

  const openMessagesOf = (
    context: TransactionContext,
    deliveries: readonly MessagingDelivery[],
  ): readonly MessagingOpenMessage[] =>
    deliveries.flatMap((delivery) => {
      const latest = readLatestProposalAssignment(context, {
        access,
        actionId: delivery.actionId,
      });
      if (latest === null) return [];
      const { title } = DecisionMaterialSchema.parse(latest.material);
      const shown = [
        delivery.messageId,
        delivery.state === 'sent' ? delivery.replacedMessageId : null,
      ].filter((messageId): messageId is TelegramMessageId => messageId !== null);
      return shown.map((messageId) => ({ messageId, title }));
    });

  const retirePendingReferences = (
    context: TransactionContext,
    input: { readonly channelId: MessagingChannelId; readonly recordedAt: string },
  ): void => {
    retireMessagingReferences(context, {
      access,
      referenceIds: listPendingMessagingReferences(context, {
        access,
        channelId: input.channelId,
      }).map((reference) => reference.referenceId),
      recordedAt: input.recordedAt,
    });
  };

  const disconnect: MessagingChannelPrograms['disconnect'] = ({ humanId, channelId }) =>
    Effect.gen(function* () {
      const ended = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const disconnected = disconnectMessagingChannel(context, {
            access,
            channelId,
            humanId,
            recordedAt: support.recordedAt,
          });
          if (disconnected.kind !== 'disconnected') return { kind: disconnected.kind };
          const deliveries = listMessagingDeliveries(context, { access, channelId });
          const messages = openMessagesOf(context, deliveries);
          retirePendingReferences(context, { channelId, recordedAt: support.recordedAt });
          for (const delivery of deliveries) {
            compactMessagingDelivery(context, {
              access,
              channelId,
              subject: {
                actionId: delivery.actionId,
                assignmentVersion: delivery.assignmentVersion,
              },
              version: delivery.version,
            });
          }
          channelAudit(support.appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.disconnected,
            channel: disconnected.channel,
            recordedAt: support.recordedAt,
          });
          return {
            kind: 'disconnected' as const,
            channel: disconnected.channel,
            chatId: disconnected.account.chatId,
            messages,
            deletion: recordDeleteIntent(context, support, disconnected.channel),
          };
        },
      });
      if (ended.kind !== 'disconnected') return { kind: ended.kind };
      yield* clearButtons({
        channelId,
        credentialHandle: ended.channel.credentialHandle,
        chatId: ended.chatId,
        messages: ended.messages,
      });
      yield* leaveForRecovery(removeHandle(ended.deletion.secretEffectId), {
        message: disconnectRemovalFailureMessage,
        record: ended.deletion,
      });
      return {
        kind: 'disconnected' as const,
        channelId,
        version: ended.channel.version,
      };
    });

  const recordConflict: MessagingChannelPrograms['recordConflict'] = ({ channelId, reason }) =>
    Effect.gen(function* () {
      const recorded = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const outcome = recordMessagingConflict(context, {
            access,
            channelId,
            reason,
            recordedAt: support.recordedAt,
          });
          if (outcome.kind === 'unchanged') return { kind: 'unchanged' as const };
          support.appendAudit(
            context,
            auditRecord({
              eventType: MESSAGING_AUDIT_EVENTS.conflictDetected,
              actorId: null,
              evidence: {
                channelId: outcome.channel.channelId,
                channelKind: outcome.channel.kind,
                reason,
              },
              recordedAt: support.recordedAt,
            }),
          );
          if (outcome.kind === 'paused') {
            retirePendingReferences(context, { channelId, recordedAt: support.recordedAt });
            return { kind: 'paused' as const };
          }
          return {
            kind: 'ended' as const,
            deletion: recordDeleteIntent(context, support, outcome.channel),
          };
        },
      });
      if (recorded.kind !== 'ended') return { kind: recorded.kind };
      yield* leaveForRecovery(removeHandle(recorded.deletion.secretEffectId), {
        message: conflictRemovalFailureMessage,
        record: recorded.deletion,
      });
      return { kind: 'ended' as const };
    });

  const observeChannelVersion: MessagingChannelPrograms['observeChannelVersion'] = ({
    channelId,
  }) =>
    resource.read((context) =>
      Effect.sync(() => {
        const channel = readMessagingChannel(context, { access, channelId });
        return channel === null ? null : { humanId: channel.humanId, version: channel.version };
      }),
    );

  const pollTargets: MessagingChannelPrograms['pollTargets'] = () =>
    resource.read((context) =>
      Effect.map(financialNow(context, { clock, access }), (now) =>
        listOpenTelegramChannels(context, { access })
          .filter(
            (channel) =>
              (now.kind !== 'trusted' ||
                !messagingStartCodeExpired(channel, now.nowMilliseconds)) &&
              !messagingChannelPaused(channel),
          )
          .map((channel) => ({
            channelId: channel.channelId,
            credentialHandle: channel.credentialHandle,
            afterUpdateId: readMessagingPollPosition(context, {
              access,
              channelId: channel.channelId,
            }).lastUpdateId,
            enrolledUserId:
              channel.status.state === 'active' ? channel.status.account.platformUserId : null,
          })),
      ),
    );

  const commitPollBatch: MessagingChannelPrograms['commitPollBatch'] = (input) => {
    const undecided: UnreadFact[] = [];
    return runSingleOwnerWrite({
      requireTrustedTime: true,
      write: (context, { recordedAt, appendAudit, now }): MessagingPollBatchResult => {
        const channel = readTelegramChannel(context, { access, channelId: input.channelId });
        if (channel === null || channel.status.state === 'disconnected') {
          return { kind: 'channel_closed' };
        }
        const nowMilliseconds = Date.parse(recordedAt);
        const minuteStartedAt = new Date(
          Math.floor(nowMilliseconds / refusedTapMinuteMilliseconds) * refusedTapMinuteMilliseconds,
        ).toISOString();
        let claimed = 0;
        for (const update of input.startCodes) {
          const outcome = claimMessagingStartCode(context, {
            access,
            channelId: input.channelId,
            startCodeHash: messagingStartCodeHash(update.code),
            account: update.account,
            nowMilliseconds: Date.parse(recordedAt),
            recordedAt,
          });
          if (outcome === 'claimed') claimed += 1;
          if (outcome === 'account_unparseable') {
            appendAudit(
              context,
              auditRecord({
                eventType: MESSAGING_AUDIT_EVENTS.startCodeSkipped,
                actorId: null,
                evidence: {
                  channelId: channel.channelId,
                  channelKind: channel.kind,
                  reason: outcome,
                },
                recordedAt,
              }),
            );
          }
        }
        const taps = input.taps.map((tap): MessagingTapAnswer => {
          const decided = decideMessagingTap(context, {
            dependencies: { resource, access, clock },
            appendAudit,
            runtimeInstanceId,
            channel,
            tap,
            now,
            noteUnread: (unread) => {
              undecided.push(unread);
            },
          });
          if (decided.refusedReason !== null) {
            incrementMessagingRefusedTaps(context, {
              access,
              channelId: channel.channelId,
              reason: decided.refusedReason,
              minuteStartedAt,
            });
          }
          if ('unreadable' in decided) undecided.push(decided.unreadable);
          return { callbackQueryId: tap.callbackQueryId, result: decided.result };
        });
        for (const closed of takeClosedMessagingRefusedTaps(context, {
          access,
          channelId: channel.channelId,
          openMinuteStartedAt: minuteStartedAt,
        })) {
          appendAudit(
            context,
            auditRecord({
              eventType: MESSAGING_AUDIT_EVENTS.tapRefused,
              actorId: null,
              evidence: {
                channelId: channel.channelId,
                channelKind: channel.kind,
                reason: closed.reason,
                minuteStartedAt: closed.minuteStartedAt,
                count: closed.count,
              },
              recordedAt,
            }),
          );
        }
        advanceMessagingPollPosition(context, {
          access,
          channelId: input.channelId,
          lastUpdateId: input.lastUpdateId,
          polledAt: recordedAt,
        });
        return { kind: 'committed', claimed, taps };
      },
    }).pipe(
      Effect.tap(() =>
        Effect.forEach(undecided, ({ actionId, cause }) =>
          Effect.logWarning(
            'a Telegram tap decided nothing, because what it needs cannot be read',
            Cause.fail(cause),
          ).pipe(
            annotateLog({
              channelId: input.channelId,
              ...(actionId === null ? {} : { actionId }),
            }),
          ),
        ),
      ),
    );
  };

  const commitRecoveryStep = (
    context: TransactionContext,
    record: MessagingSecretEffectRecord,
    step: Exclude<SecretEffectRecoveryStep, 'none'>,
    recordedAt: string,
  ): RecoveryOutcome => {
    const { mark, outcome } = recoveryCommits[step];
    const moved = mark(context, { access, secretEffectId: record.secretEffectId, recordedAt });
    secretEffectAudit(appendAuditRecordInWrite, context, {
      eventType: MESSAGING_AUDIT_EVENTS.secretEffectRecovered,
      record: moved,
      actorId: null,
      recordedAt,
      step,
    });
    return outcome;
  };

  const recoveryStepOf = (
    context: TransactionContext,
    record: MessagingSecretEffectRecord,
    handles: ReadonlyArray<string>,
  ): SecretEffectRecoveryStep =>
    secretEffectRecoveryStep({
      kind: record.kind,
      state: record.state,
      referencedByCommittedState: isMessagingCredentialHandleReferenced(context, {
        access,
        credentialHandle: record.credentialHandle,
      }),
      listedInCustody: handles.includes(record.credentialHandle),
    });

  const recoverRecord = (
    secretEffectId: MessagingSecretEffectId,
  ): Effect.Effect<RecoveryOutcome, StorageTransactionError> =>
    Effect.flatMap(custody.listHandles(), (handles) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const recordedAt = new Date(yield* clock.wallClockNow()).toISOString();
          const record = yield* Effect.try({
            try: () => readMessagingSecretEffect(context, { access, secretEffectId }),
            catch: asStorageError,
          });
          if (record === null) return 'skipped' as const;
          const step = recoveryStepOf(context, record, handles);
          if (step === 'none') return 'skipped' as const;
          if (step === 'delete_then_mark_removed') {
            yield* custody.deleteHandle({ handle: record.credentialHandle });
          }
          return yield* Effect.try({
            try: () => commitRecoveryStep(context, record, step, recordedAt),
            catch: asStorageError,
          });
        }),
      ),
    ).pipe(Effect.catchTag('ResourceUnavailable', () => Effect.succeed<RecoveryOutcome>('failed')));

  const recoverAtStartup: MessagingChannelPrograms['recoverAtStartup'] = () =>
    Effect.flatMap(
      resource.read((context) =>
        Effect.sync(() => listUnfinishedMessagingSecretEffects(context, { access })),
      ),
      (records) =>
        Effect.reduce(
          records,
          (): MessagingRecoveryReport => ({ applied: 0, removed: 0, failed: 0 }),
          (report, record) =>
            Effect.map(recoverRecord(record.secretEffectId), (outcome) =>
              outcome === 'skipped' ? report : { ...report, [outcome]: report[outcome] + 1 },
            ),
        ),
    );

  const retireDisallowedReferences = (
    context: TransactionContext,
    input: {
      readonly channelId: MessagingChannelId;
      readonly settings: MessagingDecisionSettings;
      readonly recordedAt: string;
    },
  ): void => {
    const disallowed = listPendingMessagingReferences(context, {
      access,
      channelId: input.channelId,
    }).filter((reference) => {
      const action = readActionRow(context, access, reference.actionId);
      const plan = action === null ? null : readStoredPlan(context, access, action.record.planId);
      return (
        plan === null ||
        !messagingSettingsAllowOutcome({
          settings: input.settings,
          worstCaseNotional: plan.effectFacts.worstCaseNotional,
          outcome: reference.outcome,
        })
      );
    });
    retireMessagingReferences(context, {
      access,
      referenceIds: disallowed.map((reference) => reference.referenceId),
      recordedAt: input.recordedAt,
    });
  };

  const settingsChangeOnContext = (
    context: TransactionContext,
    input: Parameters<MessagingChannelPrograms['changeDecisionSettings']>[0],
    now: FinancialNow,
  ): MessagingDecisionSettingsChangeResult => {
    const settled = sessions.spendDecisionChallenge(context, {
      challengeId: input.challengeId,
      signature: input.signature,
      operation: input.operation,
      humanId: input.humanId,
      sessionId: input.sessionId,
      callerClock: now.kind === 'trusted' ? 'trusted' : 'uncertain',
    });
    if (now.kind !== 'trusted') return { kind: 'clock_uncertain' };
    const recordedAt = now.recordedAt;
    const channel = readMessagingChannel(context, { access, channelId: input.channelId });
    if (channel === null || channel.humanId !== input.humanId) return { kind: 'unknown' };
    if (channel.status.state !== 'active') return { kind: 'not_active' };
    if (channel.version !== input.expectedVersion) return { kind: 'channel_changed' };
    if (input.weaknessRevision !== messagingWeaknessStatementRevision(channel.kind)) {
      return { kind: 'weakness_revision_stale' };
    }
    if (
      input.operation === MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION &&
      !messagingDecisionSettingsIsReduction({
        current: channel.status.settings,
        next: input.settings,
      })
    ) {
      return { kind: 'not_a_reduction' };
    }
    if (settled.kind !== 'spent') {
      return {
        kind: settled.reason === 'clock-uncertain' ? 'clock_uncertain' : 'authentication_required',
      };
    }
    if (
      settled.materialCanonical !==
      decisionChallengeMaterialCanonical(
        messagingDecisionSettingsMaterial({
          operation: input.operation,
          channelId: channel.channelId,
          channelVersion: channel.version,
          settings: input.settings,
          weaknessRevision: input.weaknessRevision,
        }),
      )
    ) {
      return { kind: 'authentication_required' };
    }
    const changed = changeMessagingDecisionSettings(context, {
      access,
      channel,
      settings: input.settings,
      recordedAt,
    });
    retireDisallowedReferences(context, {
      channelId: channel.channelId,
      settings: input.settings,
      recordedAt,
    });
    appendAuditRecordInWrite(
      context,
      auditRecord({
        eventType: MESSAGING_AUDIT_EVENTS.decisionSettingsChanged,
        actorId: input.humanId,
        evidence: {
          channelId: channel.channelId,
          channelKind: channel.kind,
          mode: input.settings.kind,
          cap: input.settings.kind === 'approve_and_reject' ? input.settings.cap : null,
        },
        recordedAt,
      }),
    );
    return { kind: 'changed', channelId: changed.channelId, version: changed.version };
  };

  const changeDecisionSettings: MessagingChannelPrograms['changeDecisionSettings'] = (input) =>
    sessions.resource.write((context) =>
      Effect.gen(function* () {
        if (input.operation === MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION) {
          const { grant } = input;
          yield* Effect.try({
            try: () => confirmGrantInTransaction(context, { access, grant }),
            catch: asStorageError,
          });
        }
        const now = yield* financialNow(context, { clock, access });
        return yield* Effect.try({
          try: () => settingsChangeOnContext(context, input, now),
          catch: asStorageError,
        });
      }),
    );

  const retryRemovals: MessagingChannelPrograms['retryRemovals'] = () =>
    Effect.gen(function* () {
      const records = yield* resource.read((context) =>
        Effect.sync(() =>
          listUnfinishedMessagingSecretEffects(context, { access }).filter(removableBeforeDeletion),
        ),
      );
      if (records.length === 0) return;
      const handles = yield* custody.listHandles();
      const removable = yield* resource.read((context) =>
        Effect.sync(() =>
          records.filter((record) => recoveryStepOf(context, record, handles) !== 'none'),
        ),
      );
      yield* Effect.forEach(
        removable,
        (record) =>
          leaveForRecovery(removeHandle(record.secretEffectId), {
            message: sweepRemovalFailureMessage,
            record,
          }),
        { discard: true },
      );
    });

  return {
    connect,
    confirm,
    cancel,
    replaceCredential,
    disconnect,
    read,
    changeDecisionSettings,
    observeChannelVersion,
    pollTargets,
    commitPollBatch,
    recoverAtStartup,
    retryRemovals,
    recordConflict,
  };
};
