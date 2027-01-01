import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Data, Effect } from 'effect';
import { z } from 'zod';
import {
  CHANNEL_DECISION_OUTCOMES,
  type ChannelDecisionOutcome,
} from '../../contracts/decision-material.js';
import {
  PairedPhonePasskeySchema,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  type PairedPhonePasskey,
  type PhonePushSubscription,
  type TerminalCode,
} from '../../contracts/paired-phone.js';
import {
  BYTES_32_BASE64URL,
  DecimalSchema,
  RELAY_URL_MAXIMUM_LENGTH,
  RELAY_URL_PATTERN,
  RelayRefusalCodeSchema,
  RelayTokenHashSchema,
  canonicalJsonStringify,
  compareDecimal,
  relayPageUrl,
  relaySocketUrl,
  secretMaterialPaths,
  type Decimal,
  type RelayRefusalCode,
  type RelayTokenHash,
} from '../../contracts/index.js';
import type { HumanId } from '../../identity/index.js';
import type { StorageTransactionError } from '../../resources/index.js';

export const MESSAGING_CHANNEL_STATES = [
  'awaiting_start',
  'awaiting_confirmation',
  'active',
  'disconnected',
] as const;
export type MessagingChannelState = (typeof MESSAGING_CHANNEL_STATES)[number];

export const MESSAGING_CHANNEL_KINDS = ['telegram', 'paired-phone'] as const;
export type MessagingChannelKind = (typeof MESSAGING_CHANNEL_KINDS)[number];
export const MESSAGING_REFERENCE_CHANNEL_KINDS = [
  'telegram',
] as const satisfies readonly MessagingChannelKind[];
export type MessagingReferenceChannelKind = (typeof MESSAGING_REFERENCE_CHANNEL_KINDS)[number];

export const MESSAGING_DECISION_MODES = ['notify', 'reject', 'approve_and_reject'] as const;
export type MessagingDecisionMode = (typeof MESSAGING_DECISION_MODES)[number];

export const MESSAGING_DECISION_MODE_FLAGS: Readonly<Record<MessagingDecisionMode, string>> = {
  notify: 'notify',
  reject: 'reject',
  approve_and_reject: 'approve-and-reject',
};

export const MESSAGING_APPROVE_CAP_KINDS = ['bounded', 'unbounded'] as const;
const [boundedApproveCap, unboundedApproveCap] = MESSAGING_APPROVE_CAP_KINDS;

const MessagingApproveCapSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal(boundedApproveCap), amount: DecimalSchema.regex(/[1-9]/u) }).strict(),
  z.object({ kind: z.literal(unboundedApproveCap) }).strict(),
]);
type MessagingApproveCap = z.infer<typeof MessagingApproveCapSchema>;

export const MessagingDecisionSettingsSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('notify') }).strict(),
  z.object({ kind: z.literal('reject') }).strict(),
  z.object({ kind: z.literal('approve_and_reject'), cap: MessagingApproveCapSchema }).strict(),
]);
export type MessagingDecisionSettings = z.infer<typeof MessagingDecisionSettingsSchema>;

export const MESSAGING_DECISION_OUTCOMES = CHANNEL_DECISION_OUTCOMES;
export type MessagingDecisionOutcome = ChannelDecisionOutcome;

export type MessagingDecisionOffer =
  | { readonly kind: 'none' }
  | { readonly kind: 'paused' }
  | { readonly kind: 'reject'; readonly approve: 'not_offered' | 'above_cap' }
  | { readonly kind: 'approve_and_reject' };

export const MESSAGING_REFUSED_TAP_REASONS = [
  'not_enrolled_user',
  'unknown_reference',
  'binding_mismatch',
] as const;
export type MessagingRefusedTapReason = (typeof MESSAGING_REFUSED_TAP_REASONS)[number];

export const MESSAGING_WEAKNESS_STATEMENT_REVISIONS = {
  telegram: 4,
  'paired-phone': 1,
} as const satisfies Readonly<Record<MessagingChannelKind, number>>;

export const messagingWeaknessStatementRevision = (kind: MessagingChannelKind): number =>
  MESSAGING_WEAKNESS_STATEMENT_REVISIONS[kind];

export const MESSAGING_START_CODE_LIFETIME_MILLISECONDS = 600_000;
export const MESSAGING_POLLING_GAP_MILLISECONDS = 120_000;
export const MESSAGING_CHANNEL_RECORD_TYPE = 'messaging-channel' as const;

export const MESSAGING_CONFLICT_REASONS = ['second_poller', 'webhook_set'] as const;
export type MessagingConflictReason = (typeof MESSAGING_CONFLICT_REASONS)[number];

export const TELEGRAM_CHANNEL_END_KINDS = ['cancelled', 'disconnected', 'conflict'] as const;
export const PAIRED_PHONE_CHANNEL_END_KINDS = ['revoked'] as const;
export const MESSAGING_CHANNEL_END_KINDS = [
  ...TELEGRAM_CHANNEL_END_KINDS,
  ...PAIRED_PHONE_CHANNEL_END_KINDS,
] as const;
export const PAIRED_PHONE_CHANNEL_STATES = [
  'active',
  'disconnected',
] as const satisfies readonly MessagingChannelState[];

export type MessagingConflict =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'detected';
      readonly reason: MessagingConflictReason;
      readonly detectedAt: string;
    };

export type MessagingChannelEnd =
  | { readonly kind: Exclude<(typeof TELEGRAM_CHANNEL_END_KINDS)[number], 'conflict'> }
  | { readonly kind: 'conflict'; readonly reason: MessagingConflictReason };

export const MESSAGING_CONFLICT_NEXT_STEP =
  'Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.';

export const MESSAGING_CHANNEL_CONNECT_OPERATION = 'messaging.channel.connect' as const;
export const MESSAGING_CHANNEL_CONFIRM_OPERATION = 'messaging.channel.confirm' as const;
export const MESSAGING_CHANNEL_CANCEL_OPERATION = 'messaging.channel.cancel' as const;
export const MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION =
  'messaging.channel.credential.replace' as const;
export const MESSAGING_CHANNEL_DISCONNECT_OPERATION = 'messaging.channel.disconnect' as const;
export const MESSAGING_CHANNELS_READ_OPERATION = 'messaging.channels.read' as const;
export const MESSAGING_READ_SCOPE = 'messaging:read' as const;
export const RELAY_ENABLE_OPERATION = 'relay.enable' as const;
export const RELAY_DISABLE_OPERATION = 'relay.disable' as const;
export const RELAY_STATUS_READ_OPERATION = 'relay.status.read' as const;
export const RELAY_PAIRING_START_OPERATION = 'relay.pairing.start' as const;
export const RELAY_PAIRING_READ_OPERATION = 'relay.pairing.read' as const;
export const RELAY_PAIRING_CANCEL_OPERATION = 'relay.pairing.cancel' as const;
export const RELAY_DEVICE_RENAME_OPERATION = 'relay.device.rename' as const;
export const RELAY_DEVICE_REVOKE_OPERATION = 'relay.device.revoke' as const;
export const MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION =
  'messaging.channel.decision-settings.change' as const;
export const MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION =
  'messaging.channel.decision-settings.reduce' as const;
export type MessagingDecisionSettingsOperation =
  | typeof MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION
  | typeof MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION;

const generatedIdentifier = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9a-f]{32}$`, 'u'));

export const MessagingChannelIdSchema = generatedIdentifier('mch').brand<'MessagingChannelId'>();
export type MessagingChannelId = z.infer<typeof MessagingChannelIdSchema>;
export const MessagingCredentialHandleSchema =
  generatedIdentifier('mcr').brand<'MessagingCredentialHandle'>();
export type MessagingCredentialHandle = z.infer<typeof MessagingCredentialHandleSchema>;
export const MessagingSecretEffectIdSchema =
  generatedIdentifier('mse').brand<'MessagingSecretEffectId'>();
export type MessagingSecretEffectId = z.infer<typeof MessagingSecretEffectIdSchema>;
export const MessagingReplaceRequestIdSchema =
  generatedIdentifier('mrq').brand<'MessagingReplaceRequestId'>();
export type MessagingReplaceRequestId = z.infer<typeof MessagingReplaceRequestIdSchema>;
export const MessagingReferenceIdSchema =
  generatedIdentifier('mrf').brand<'MessagingReferenceId'>();
export type MessagingReferenceId = z.infer<typeof MessagingReferenceIdSchema>;

const telegramIdentifier = z
  .number()
  .int()
  .positive()
  .max(2 ** 52);
export const TelegramUserIdSchema = telegramIdentifier.brand<'TelegramUserId'>();
export type TelegramUserId = z.infer<typeof TelegramUserIdSchema>;
export const TelegramChatIdSchema = telegramIdentifier.brand<'TelegramChatId'>();
export type TelegramChatId = z.infer<typeof TelegramChatIdSchema>;
export const TelegramUpdateIdSchema = telegramIdentifier.brand<'TelegramUpdateId'>();
export type TelegramUpdateId = z.infer<typeof TelegramUpdateIdSchema>;
export const TelegramMessageIdSchema = telegramIdentifier.brand<'TelegramMessageId'>();
export type TelegramMessageId = z.infer<typeof TelegramMessageIdSchema>;
export const TelegramCallbackQueryIdSchema = z.string().min(1).brand<'TelegramCallbackQueryId'>();
export type TelegramCallbackQueryId = z.infer<typeof TelegramCallbackQueryIdSchema>;

export const MESSAGING_DELIVERY_STATES = ['pending', 'sent', 'failed'] as const;

export const MESSAGING_DELIVERY_FAILURES = [
  'rate_limited',
  'refused',
  'unavailable',
  'uncertain',
] as const;
export type MessagingDeliveryFailure = (typeof MESSAGING_DELIVERY_FAILURES)[number];

export type MessagingProposalResult =
  | 'approved'
  | 'approved_in_agent_app'
  | 'rejected'
  | 'rejected_in_agent_app'
  | 'changes_requested'
  | 'expired'
  | 'cancelled'
  | 'stopped'
  | 'held'
  | 'no_longer_waiting';

export interface MessagingDeliverySubject {
  readonly actionId: string;
  readonly assignmentVersion: number;
}

export type MessagingRetryableDeliveryFailure = Exclude<MessagingDeliveryFailure, 'refused'>;

export type MessagingDelivery = MessagingDeliverySubject & {
  readonly channelId: MessagingChannelId;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
} & (
    | {
        readonly state: 'pending';
        readonly messageId: null;
        readonly lastFailure: MessagingRetryableDeliveryFailure;
      }
    | {
        readonly state: 'sent';
        readonly messageId: TelegramMessageId;
        readonly lastFailure: MessagingRetryableDeliveryFailure | null;
        readonly replacedMessageId: TelegramMessageId | null;
        readonly paused: boolean;
      }
    | {
        readonly state: 'failed';
        readonly messageId: TelegramMessageId | null;
        readonly lastFailure: 'refused';
      }
  );
export const TelegramBotUsernameSchema = z.string().regex(/^[A-Za-z0-9_]{1,64}$/u);
export const MessagingDisplayNameSchema = z.string().min(1).max(256);
export const MessagingStartCodeSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/u)
  .brand<'TelegramStartCode'>();
export type MessagingStartCode = z.infer<typeof MessagingStartCodeSchema>;

export interface TelegramBot {
  readonly botUserId: TelegramUserId;
  readonly botUsername: string;
}

export interface MessagingAccount {
  readonly platformUserId: TelegramUserId;
  readonly chatId: TelegramChatId;
  readonly displayName: string;
}

export type MessagingChannelStatus =
  | { readonly state: 'awaiting_start'; readonly startCodeExpiresAt: string }
  | { readonly state: 'awaiting_confirmation'; readonly account: MessagingAccount }
  | {
      readonly state: 'active';
      readonly account: MessagingAccount;
      readonly settings: MessagingDecisionSettings;
      readonly conflict: MessagingConflict;
    }
  | { readonly state: 'disconnected'; readonly end: MessagingChannelEnd };

interface MessagingChannelRecord {
  readonly channelId: MessagingChannelId;
  readonly humanId: HumanId;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TelegramChannel extends MessagingChannelRecord {
  readonly kind: 'telegram';
  readonly bot: TelegramBot;
  readonly credentialHandle: MessagingCredentialHandle;
  readonly credentialReplaceRequestId: MessagingReplaceRequestId | null;
  readonly status: MessagingChannelStatus;
}

export const MAXIMUM_OPEN_PAIRED_PHONES = 8;
export const PAIRED_PHONE_PAIRING_LIFETIME_MILLISECONDS = 600_000;
export const RELAY_PAIRING_TERMINAL_WATCH_MILLISECONDS = 5_000;
export const RELAY_PAIRING_CONFIRM_HANDSHAKE_MILLISECONDS = 30_000;
export const PairedPhoneNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
export type PairedPhoneName = z.infer<typeof PairedPhoneNameSchema>;
export const PairedPhoneKeySchema = z.string().regex(BYTES_32_BASE64URL).brand<'PairedPhoneKey'>();
export type PairedPhoneKey = z.infer<typeof PairedPhoneKeySchema>;
export const PairedPhoneDeviceTokenHashSchema = RelayTokenHashSchema;
export type PairedPhoneDeviceTokenHash = RelayTokenHash;
export const RelayCredentialHandleSchema =
  generatedIdentifier('rcr').brand<'RelayCredentialHandle'>();
export type RelayCredentialHandle = z.infer<typeof RelayCredentialHandleSchema>;

export {
  PairedPhonePasskeySchema,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  type PairedPhonePasskey,
};

export interface PairedPhoneLink {
  readonly phoneKey: PairedPhoneKey;
  readonly deviceTokenHash: PairedPhoneDeviceTokenHash;
  readonly relayCredentialHandle: RelayCredentialHandle;
}

export type StoredPhonePush = PhonePushSubscription & { readonly enabledAt: string };

export type PairedPhoneStatus =
  | {
      readonly state: 'active';
      readonly settings: MessagingDecisionSettings;
      readonly link: PairedPhoneLink;
      readonly passkey: (PairedPhonePasskey & { readonly registeredAt: string }) | null;
      readonly push: StoredPhonePush | null;
    }
  | {
      readonly state: 'disconnected';
      readonly end: { readonly kind: (typeof PAIRED_PHONE_CHANNEL_END_KINDS)[number] };
    };

export interface PairedPhoneChannel extends MessagingChannelRecord {
  readonly kind: 'paired-phone';
  readonly name: PairedPhoneName;
  readonly lastContactAt: string | null;
  readonly status: PairedPhoneStatus;
}

export type MessagingChannel = TelegramChannel | PairedPhoneChannel;

export const STENDAR_OPERATED_RELAY_URL = 'wss://relay.stendar.com/relay';
export const RELAY_SETTINGS_STATES = ['disabled', 'enabled'] as const;
export const RELAY_ENDPOINT_KINDS = ['user-operated', 'stendar-operated'] as const;

const holdsNoSecretMaterial = (text: string): boolean =>
  relaySocketUrl(text) !== undefined &&
  secretMaterialPaths(text).length === 0 &&
  secretMaterialPaths(relayPageUrl(text)).length === 0;

export const RelayUrlSchema = z.string().refine(holdsNoSecretMaterial).brand<'RelayUrl'>();
export const RelayUrlTextSchema = z.string().max(RELAY_URL_MAXIMUM_LENGTH).regex(RELAY_URL_PATTERN);
export type RelayUrl = z.infer<typeof RelayUrlSchema>;
export const RelayAdmissionSchema = z.string().min(1).max(1_024);

export type RelayEndpoint =
  | { readonly kind: 'user-operated'; readonly url: RelayUrl }
  | { readonly kind: 'stendar-operated'; readonly url: RelayUrl };

export type RelaySettings =
  | { readonly state: 'disabled'; readonly version: number }
  | {
      readonly state: 'enabled';
      readonly endpoint: RelayEndpoint;
      readonly admissionHandle: RelayCredentialHandle | null;
      readonly version: number;
    };

export type MessagingConnectResult =
  | {
      readonly kind: 'started';
      readonly channelId: MessagingChannelId;
      readonly version: number;
      readonly botUsername: string;
      readonly startCode: MessagingStartCode;
      readonly startCodeExpiresAt: string;
    }
  | {
      readonly kind:
        | 'channel_exists'
        | 'token_rejected'
        | 'webhook_set'
        | 'telegram_unavailable'
        | 'custody_unavailable'
        | 'start_code_unavailable'
        | 'clock_uncertain';
    };

export type MessagingConfirmResult =
  | { readonly kind: 'confirmed'; readonly channelId: MessagingChannelId; readonly version: number }
  | { readonly kind: 'account_mismatch' | 'not_awaiting_confirmation' | 'unknown' };

export type MessagingCancelResult =
  | { readonly kind: 'cancelled'; readonly channelId: MessagingChannelId; readonly version: number }
  | { readonly kind: 'not_pending' | 'unknown' };

export type MessagingCredentialReplaceResult =
  | {
      readonly kind: 'replaced';
      readonly channelId: MessagingChannelId;
      readonly version: number;
      readonly previousTokenRevoked: boolean;
    }
  | {
      readonly kind:
        | 'unknown'
        | 'not_active'
        | 'bot_mismatch'
        | 'token_rejected'
        | 'webhook_set'
        | 'telegram_unavailable'
        | 'custody_unavailable';
    };

export type MessagingDisconnectResult =
  | {
      readonly kind: 'disconnected';
      readonly channelId: MessagingChannelId;
      readonly version: number;
    }
  | { readonly kind: 'not_active' | 'unknown' };

export type MessagingConflictView =
  | Exclude<MessagingConflict, { readonly kind: 'detected' }>
  | (Extract<MessagingConflict, { readonly kind: 'detected' }> & {
      readonly nextStep: typeof MESSAGING_CONFLICT_NEXT_STEP;
    });

export type TelegramChannelView = {
  readonly channelId: MessagingChannelId;
  readonly channelKind: 'telegram';
  readonly version: number;
  readonly lastSuccessfulPollAt: string | null;
  readonly decisionSettings: MessagingDecisionSettings | null;
  readonly pendingAccount: {
    readonly platformUserId: TelegramUserId;
    readonly displayName: string;
  } | null;
} & (
  | { readonly state: 'awaiting_start' | 'awaiting_confirmation' }
  | {
      readonly state: 'active';
      readonly conflict: MessagingConflictView;
      readonly credentialReplaceRequestId: MessagingReplaceRequestId | null;
    }
  | { readonly state: 'disconnected'; readonly end: MessagingChannelEnd }
);

export type PairedPhoneChannelView = {
  readonly channelId: MessagingChannelId;
  readonly channelKind: 'paired-phone';
  readonly version: number;
  readonly name: PairedPhoneName;
  readonly createdAt: string;
  readonly lastContactAt: string | null;
  readonly decisionSettings: MessagingDecisionSettings | null;
  readonly passkeyRegistered: boolean;
  readonly passkeyRegisteredAt: string | null;
} & (
  | { readonly state: 'active' }
  | { readonly state: 'disconnected'; readonly end: { readonly kind: 'revoked' } }
);

export type MessagingChannelView = TelegramChannelView | PairedPhoneChannelView;

export const messagingChannelPaused = (channel: {
  readonly status: MessagingChannelStatus;
}): boolean => channel.status.state === 'active' && channel.status.conflict.kind === 'detected';

export type MessagingDecisionSettingsAuthority =
  | {
      readonly operation: typeof MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION;
      readonly grant: OperationGrantEvidence;
    }
  | { readonly operation: typeof MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION };

export type MessagingDecisionSettingsChangeInput = MessagingDecisionSettingsAuthority &
  MessagingDecisionSettingsRequest;

interface MessagingDecisionSettingsRequest {
  readonly humanId: HumanId;
  readonly sessionId: string;
  readonly channelId: MessagingChannelId;
  readonly expectedVersion: number;
  readonly settings: MessagingDecisionSettings;
  readonly weaknessRevision: number;
  readonly challengeId: string;
  readonly signature: Uint8Array;
}

export type MessagingDecisionSettingsChangeResult =
  | { readonly kind: 'changed'; readonly channelId: MessagingChannelId; readonly version: number }
  | {
      readonly kind:
        | 'unknown'
        | 'not_active'
        | 'channel_changed'
        | 'weakness_revision_stale'
        | 'not_a_reduction'
        | 'authentication_required'
        | 'clock_uncertain';
    };

export interface MessagingOperationPrograms {
  readonly connect: (input: {
    readonly humanId: HumanId;
    readonly botToken: string;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<MessagingConnectResult, StorageTransactionError>;
  readonly confirm: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
    readonly platformUserId: TelegramUserId;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<MessagingConfirmResult, StorageTransactionError>;
  readonly cancel: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<MessagingCancelResult, StorageTransactionError>;
  readonly replaceCredential: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
    readonly botToken: string;
    readonly replaceRequestId: MessagingReplaceRequestId;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<MessagingCredentialReplaceResult, StorageTransactionError>;
  readonly disconnect: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<MessagingDisconnectResult, StorageTransactionError>;
  readonly read: (input: {
    readonly humanId: HumanId;
    readonly channelId?: MessagingChannelId;
  }) => Effect.Effect<readonly MessagingChannelView[], StorageTransactionError>;
  readonly changeDecisionSettings: (
    input: MessagingDecisionSettingsChangeInput,
  ) => Effect.Effect<MessagingDecisionSettingsChangeResult, StorageTransactionError>;
  readonly observeChannelVersion: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<
    { readonly humanId: HumanId; readonly version: number } | null,
    StorageTransactionError
  >;
}

export const RelayPairingIdSchema = generatedIdentifier('rpr').brand<'RelayPairingId'>();
export type RelayPairingId = z.infer<typeof RelayPairingIdSchema>;
export const RELAY_PAIRING_END_REASONS = [
  'expired',
  'cancelled',
  'replaced',
  'failed',
  'wrong_code',
  'too_many_phones',
  'custody_unavailable',
  'phone_kept',
] as const;
export type RelayPairingEndReason = (typeof RELAY_PAIRING_END_REASONS)[number];
export const RELAY_CONNECTION_STATES = ['idle', 'connecting', 'connected'] as const;
export type RelayConnectionState = (typeof RELAY_CONNECTION_STATES)[number];

export type RelayEndpointRequest =
  | { readonly kind: 'user-operated'; readonly url: RelayUrl }
  | { readonly kind: 'stendar-operated' };

export type RelayEnableOutcome =
  | { readonly kind: 'enabled'; readonly relay: RelayEndpoint }
  | { readonly kind: 'custody_unavailable' | 'relay_url_invalid' };

export type RelayDisableOutcome = { readonly kind: 'disabled' | 'already_disabled' };

export interface RelayStatusPhone {
  readonly channelId: MessagingChannelId;
  readonly name: PairedPhoneName;
  readonly lastContactAt: string | null;
  readonly connected: boolean;
}

export const RELAY_ADMISSION_STATES = ['none', 'held', 'missing'] as const;
export type RelayAdmissionState = (typeof RELAY_ADMISSION_STATES)[number];

const relayTimestamp = z.string().min(1).max(64);

export const RelayStatusViewSchema = z
  .object({
    kind: z.literal('status'),
    relay: z.discriminatedUnion('state', [
      z.object({ state: z.literal('disabled') }).strict(),
      z
        .object({
          state: z.literal('enabled'),
          endpoint: z
            .object({ kind: z.enum(RELAY_ENDPOINT_KINDS), url: RelayUrlTextSchema })
            .strict(),
          connection: z.enum(RELAY_CONNECTION_STATES),
          admission: z.enum(RELAY_ADMISSION_STATES),
          lastRefusal: z
            .object({ code: RelayRefusalCodeSchema, at: relayTimestamp })
            .strict()
            .nullable(),
        })
        .strict(),
    ]),
    phones: z
      .array(
        z
          .object({
            channelId: MessagingChannelIdSchema,
            name: PairedPhoneNameSchema,
            lastContactAt: relayTimestamp.nullable(),
            connected: z.boolean(),
          })
          .strict(),
      )
      .max(MAXIMUM_OPEN_PAIRED_PHONES),
  })
  .strict();

export type RelayAdmission =
  | { readonly kind: 'none' | 'missing' }
  | { readonly kind: 'held'; readonly value: string };

export interface RelayRefusal {
  readonly code: RelayRefusalCode;
  readonly at: string;
}

export interface RelayStatusView {
  readonly kind: 'status';
  readonly relay:
    | { readonly state: 'disabled' }
    | {
        readonly state: 'enabled';
        readonly endpoint: RelayEndpoint;
        readonly connection: RelayConnectionState;
        readonly admission: RelayAdmissionState;
        readonly lastRefusal: RelayRefusal | null;
      };
  readonly phones: readonly RelayStatusPhone[];
}

export type RelayPairingStartOutcome =
  | {
      readonly kind: 'started';
      readonly pairingId: RelayPairingId;
      readonly link: string;
      readonly expiresAt: string;
    }
  | {
      readonly kind: 'relay_disabled' | 'too_many_phones' | 'custody_unavailable';
    };

export type RelayPairingView =
  | {
      readonly kind: 'waiting' | 'finishing';
      readonly pairingId: RelayPairingId;
      readonly expiresAt: string;
    }
  | {
      readonly kind: 'awaiting_code';
      readonly pairingId: RelayPairingId;
      readonly expiresAt: string;
      readonly code: TerminalCode;
      readonly attemptsLeft: number;
    }
  | {
      readonly kind: 'paired';
      readonly pairingId: RelayPairingId;
      readonly channelId: MessagingChannelId;
    }
  | {
      readonly kind: 'ended';
      readonly pairingId: RelayPairingId;
      readonly reason: RelayPairingEndReason;
    }
  | { readonly kind: 'unknown' };

export type RelayPairingCancelOutcome = { readonly kind: 'cancelled' | 'not_open' | 'unknown' };

export type RelayDeviceChangeOutcome =
  | { readonly kind: 'changed'; readonly channelId: MessagingChannelId; readonly version: number }
  | { readonly kind: 'not_active' | 'unknown' };

export interface RelayOperationPrograms {
  readonly enable: (input: {
    readonly humanId: HumanId;
    readonly relay: RelayEndpointRequest;
    readonly admission: string | null;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<RelayEnableOutcome, StorageTransactionError>;
  readonly disable: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<RelayDisableOutcome, StorageTransactionError>;
  readonly status: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<RelayStatusView, StorageTransactionError>;
  readonly startPairing: (input: {
    readonly humanId: HumanId;
    readonly name: PairedPhoneName;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<RelayPairingStartOutcome, StorageTransactionError>;
  readonly readPairing: (input: {
    readonly humanId: HumanId;
    readonly pairingId: RelayPairingId;
  }) => Effect.Effect<RelayPairingView>;
  readonly cancelPairing: (input: {
    readonly humanId: HumanId;
    readonly pairingId: RelayPairingId;
  }) => Effect.Effect<RelayPairingCancelOutcome, StorageTransactionError>;
  readonly renameDevice: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
    readonly name: PairedPhoneName;
  }) => Effect.Effect<RelayDeviceChangeOutcome, StorageTransactionError>;
  readonly revokeDevice: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<RelayDeviceChangeOutcome, StorageTransactionError>;
}

export interface MintedMessagingStartCode {
  readonly code: MessagingStartCode;
  readonly codeHash: string;
}

const startCodeBytes = 16;

export const messagingStartCodeHash = (code: string): string =>
  createHash('sha256').update(code, 'utf8').digest('hex');

export const MESSAGING_START_CODE_MINT_ATTEMPTS = 8;

export class MessagingStartCodeExhausted extends Data.TaggedError('MessagingStartCodeExhausted')<{
  readonly attempts: number;
}> {}

export const mintMessagingStartCode = (
  randomBytes: (size: number) => Uint8Array,
): Effect.Effect<MintedMessagingStartCode, MessagingStartCodeExhausted> =>
  Effect.suspend(() => {
    for (let attempt = 0; attempt < MESSAGING_START_CODE_MINT_ATTEMPTS; attempt += 1) {
      const code = MessagingStartCodeSchema.parse(
        Buffer.from(randomBytes(startCodeBytes)).toString('base64url'),
      );
      if (secretMaterialPaths(code).length === 0) {
        return Effect.succeed({ code, codeHash: messagingStartCodeHash(code) });
      }
    }
    return Effect.fail(
      new MessagingStartCodeExhausted({ attempts: MESSAGING_START_CODE_MINT_ATTEMPTS }),
    );
  });

const weaknessStatementBodies: Readonly<Record<MessagingChannelKind, readonly string[]>> = {
  telegram: [
    'Telegram decisions are weaker than the CLI.',
    'A tap proves only that someone with access to your Telegram account tapped.',
    'Telegram can read these messages.',
    'Anyone who holds your bot token can read them, block them, send messages as your bot, and may be able to change what a sent message says.',
    'If Telegram is signed in on the computer where Stendar runs, an agent on that computer can tap Approve for you, so Telegram adds no protection.',
  ],
  'paired-phone': [
    'Phone decisions are weaker than the CLI.',
    'You decide in a browser on the phone, on a page the relay host serves.',
    'The relay forwards only encrypted frames and cannot read them, but a relay host that serves a hostile page can read what Stendar sends the phone and show you terms that are not the ones Stendar sent.',
    'An approval needs a signature from the one passkey this phone registered, and the page says a person unlocked it.',
    'Stendar cannot check that claim, and it cannot tell a passkey the phone holds from one a page made up: the first passkey to register is the one it trusts, so a relay host that serves a hostile page can register its own and approve up to the cap with nobody there.',
    'Register the passkey yourself as soon as you pair, and check when it was registered with stendar relay devices list.',
    'A rejection and a stop need no passkey, so anyone holding the unlocked phone, and a hostile page, can reject a proposal or stop everything.',
  ],
};

const approveCapSubjects: Readonly<Record<MessagingChannelKind, string>> = {
  telegram: 'Telegram',
  'paired-phone': 'this phone',
};

const approveCapStatement = (kind: MessagingChannelKind, cap: MessagingApproveCap): string =>
  cap.kind === 'bounded'
    ? `Approvals from ${approveCapSubjects[kind]} are limited to ${cap.amount} USD worst-case notional per action.`
    : `Approvals from ${approveCapSubjects[kind]} have no per-action limit.`;

export const messagingWeaknessStatement = (input: {
  readonly kind: MessagingChannelKind;
  readonly settings: Exclude<MessagingDecisionSettings, { readonly kind: 'notify' }>;
}): string =>
  [
    ...weaknessStatementBodies[input.kind],
    ...(input.settings.kind === 'approve_and_reject'
      ? [approveCapStatement(input.kind, input.settings.cap)]
      : []),
  ].join(' ');

const settingsDigestWords = 8;

export const messagingDecisionSettingsMaterial = (input: {
  readonly operation: MessagingDecisionSettingsOperation;
  readonly channelId: MessagingChannelId;
  readonly channelVersion: number;
  readonly settings: MessagingDecisionSettings;
  readonly weaknessRevision: number;
}): Readonly<Record<string, number>> => {
  const digest = createHash('sha256')
    .update(
      canonicalJsonStringify({
        operation: input.operation,
        channelId: input.channelId,
        settings: input.settings,
      }),
    )
    .digest();
  const material: Record<string, number> = {
    channelVersion: input.channelVersion,
    weaknessRevision: input.weaknessRevision,
  };
  for (let index = 0; index < settingsDigestWords; index += 1) {
    material[`digest${String(index)}`] = digest.readUInt32BE(index * 4);
  }
  return material;
};

const modeOrder: Readonly<Record<MessagingDecisionMode, number>> = {
  notify: 0,
  reject: 1,
  approve_and_reject: 2,
};

const approveCapIsAtMost = (next: MessagingApproveCap, current: MessagingApproveCap): boolean => {
  if (current.kind === 'unbounded') return true;
  return next.kind === 'bounded' && compareDecimal(next.amount, current.amount) <= 0;
};

export const messagingDecisionSettingsIsReduction = (input: {
  readonly current: MessagingDecisionSettings;
  readonly next: MessagingDecisionSettings;
}): boolean => {
  const { current, next } = input;
  if (next.kind === 'approve_and_reject') {
    return current.kind === 'approve_and_reject' && approveCapIsAtMost(next.cap, current.cap);
  }
  return modeOrder[next.kind] <= modeOrder[current.kind];
};

export const messagingPollIsRecent = (input: {
  readonly lastSuccessfulPollAt: string | null;
  readonly nowMilliseconds: number;
}): boolean =>
  input.lastSuccessfulPollAt !== null &&
  input.nowMilliseconds - Date.parse(input.lastSuccessfulPollAt) <=
    MESSAGING_POLLING_GAP_MILLISECONDS;

export const messagingDecisionOffer = (input: {
  readonly settings: MessagingDecisionSettings;
  readonly worstCaseNotional: Decimal;
  readonly showsEveryTermsLine: boolean;
}): MessagingDecisionOffer => {
  switch (input.settings.kind) {
    case 'notify':
      return { kind: 'none' };
    case 'reject':
      return { kind: 'reject', approve: 'not_offered' };
    case 'approve_and_reject':
      if (
        input.settings.cap.kind === 'bounded' &&
        compareDecimal(input.worstCaseNotional, input.settings.cap.amount) > 0
      ) {
        return { kind: 'reject', approve: 'above_cap' };
      }
      return input.showsEveryTermsLine
        ? { kind: 'approve_and_reject' }
        : { kind: 'reject', approve: 'not_offered' };
  }
};

export const messagingOfferOutcomes = (
  offer: MessagingDecisionOffer,
): readonly MessagingDecisionOutcome[] => {
  switch (offer.kind) {
    case 'none':
    case 'paused':
      return [];
    case 'reject':
      return ['reject'];
    case 'approve_and_reject':
      return ['approve', 'reject'];
  }
};

export const messagingSettingsAllowOutcome = (input: {
  readonly settings: MessagingDecisionSettings;
  readonly worstCaseNotional: Decimal;
  readonly outcome: MessagingDecisionOutcome;
}): boolean =>
  messagingOfferOutcomes(
    messagingDecisionOffer({
      settings: input.settings,
      worstCaseNotional: input.worstCaseNotional,
      showsEveryTermsLine: true,
    }),
  ).includes(input.outcome);

export const MessagingDecisionReferenceSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{22}$/u)
  .brand<'TelegramDecisionReference'>();
export type MessagingDecisionReference = z.infer<typeof MessagingDecisionReferenceSchema>;

export interface MintedMessagingDecisionReference {
  readonly reference: MessagingDecisionReference;
  readonly referenceHash: string;
}

const decisionReferenceBytes = 16;

export const messagingReferenceHash = (reference: string): string =>
  createHash('sha256').update(reference, 'utf8').digest('hex');

export const mintMessagingDecisionReference = (
  randomBytes: (size: number) => Uint8Array,
): MintedMessagingDecisionReference => {
  const reference = MessagingDecisionReferenceSchema.parse(
    Buffer.from(randomBytes(decisionReferenceBytes)).toString('base64url'),
  );
  return { reference, referenceHash: messagingReferenceHash(reference) };
};
