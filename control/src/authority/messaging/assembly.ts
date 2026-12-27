import { Data } from 'effect';
import { z } from 'zod';
import {
  canonicalDecimalCheck,
  generatedIdCheck,
  safeTokenCheck,
  sqlList,
} from '../../contracts/persistence-checks.js';
import {
  PairedPhoneChallengeIdSchema,
  PhonePushSubscriptionSchema,
  WEB_PUSH_AUTH_SECRET_BYTES,
  WEB_PUSH_ENDPOINT_MAXIMUM_LENGTH,
  WEB_PUSH_PUBLIC_KEY_BYTES,
  type PairedPhoneChallengeId,
  type PhonePushSubscription,
} from '../../contracts/paired-phone.js';
import { RELAY_URL_MAXIMUM_LENGTH } from '../../contracts/relay-wire.js';
import { signCountAdvances } from '../../contracts/webauthn.js';
import { HumanIdSchema, humanId, type HumanId } from '../../identity/index.js';
import {
  damaged,
  readableAmong,
  isAllowedSecretEffectMove,
  isTerminalSecretEffectState,
  SECRET_EFFECT_KINDS,
  SECRET_EFFECT_STATES,
  type StoredRow,
  type AttemptedRead,
  type SecretEffectKind,
  type SecretEffectState,
  type SnapshotReader,
  type StoredRows,
  type TransactionContext,
  type Unchanged,
} from '../../resources/index.js';
import {
  MESSAGING_CHANNEL_END_KINDS,
  MESSAGING_CHANNEL_KINDS,
  PAIRED_PHONE_CHANNEL_END_KINDS,
  PAIRED_PHONE_CHANNEL_STATES,
  RELAY_ENDPOINT_KINDS,
  RELAY_SETTINGS_STATES,
  TELEGRAM_CHANNEL_END_KINDS,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayCredentialHandleSchema,
  RelayUrlSchema,
  type PairedPhoneChannel,
  type PairedPhoneLink,
  type PairedPhoneName,
  type PairedPhonePasskey,
  type PairedPhoneStatus,
  type RelayCredentialHandle,
  type RelayEndpoint,
  type RelaySettings,
  type TelegramChannel,
  MESSAGING_CHANNEL_STATES,
  MESSAGING_CONFLICT_REASONS,
  MESSAGING_APPROVE_CAP_KINDS,
  MESSAGING_DECISION_MODES,
  MESSAGING_DECISION_OUTCOMES,
  MESSAGING_DELIVERY_FAILURES,
  MESSAGING_REFUSED_TAP_REASONS,
  MessagingReferenceIdSchema,
  MessagingReplaceRequestIdSchema,
  MESSAGING_DELIVERY_STATES,
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  PairedPhonePasskeySchema,
  MessagingCredentialHandleSchema,
  MessagingDisplayNameSchema,
  MessagingSecretEffectIdSchema,
  TelegramBotUsernameSchema,
  messagingPollIsRecent,
  TelegramChatIdSchema,
  TelegramMessageIdSchema,
  TelegramUpdateIdSchema,
  TelegramUserIdSchema,
  type MessagingAccount,
  type MessagingChannel,
  type MessagingChannelId,
  type MessagingChannelStatus,
  type MessagingChannelEnd,
  type MessagingConflict,
  type MessagingConflictReason,
  type MessagingCredentialHandle,
  type MessagingDecisionOutcome,
  type MessagingDecisionSettings,
  type MessagingDelivery,
  type MessagingDeliveryFailure,
  type MessagingDeliverySubject,
  type MessagingReferenceId,
  type MessagingReplaceRequestId,
  type MessagingRefusedTapReason,
  type MessagingSecretEffectId,
  type TelegramMessageId,
  type TelegramBot,
  type TelegramUpdateId,
  type TelegramUserId,
} from './index.js';

export const MESSAGING_FACT_IDS = {
  channels: 'authority.messaging-channels',
  relaySettings: 'authority.relay-settings',
  deliveries: 'authority.messaging-deliveries',
  pollPositions: 'authority.messaging-poll-positions',
  references: 'authority.messaging-references',
  refusedTaps: 'authority.messaging-refused-taps',
  secretEffects: 'authority.messaging-secret-effects',
  pairedPhoneChallenges: 'authority.paired-phone-challenges',
} as const;

export const MESSAGING_AUDIT_EVENTS = {
  connectStarted: 'messaging.channel.connect-started',
  connected: 'messaging.channel.connected',
  cancelled: 'messaging.channel.cancelled',
  credentialReplaced: 'messaging.channel.credential-replaced',
  disconnected: 'messaging.channel.disconnected',
  conflictDetected: 'messaging.channel.conflict-detected',
  startCodeSkipped: 'messaging.start-code.skipped',
  decisionSettingsChanged: 'messaging.channel.decision-settings-changed',
  tapRefused: 'messaging.tap.refused',
  secretEffectIntended: 'messaging.secret-effect.intended',
  secretEffectAbandoned: 'messaging.secret-effect.abandoned',
  secretEffectRemoved: 'messaging.secret-effect.removed',
  secretEffectRecovered: 'messaging.secret-effect.recovered',
  phonePaired: 'messaging.paired-phone.paired',
  phoneRenamed: 'messaging.paired-phone.renamed',
  phoneRevoked: 'messaging.paired-phone.revoked',
  phonePasskeyRegistered: 'messaging.paired-phone.passkey-registered',
  phoneNotificationsOn: 'messaging.paired-phone.notifications-on',
  phoneNotificationsOff: 'messaging.paired-phone.notifications-off',
  pairingStarted: 'messaging.paired-phone.pairing-started',
  pairingCancelled: 'messaging.paired-phone.pairing-cancelled',
  pairingWrongCode: 'messaging.paired-phone.pairing-wrong-code',
  relayEnabled: 'messaging.relay.enabled',
  relayDisabled: 'messaging.relay.disabled',
} as const;

export interface MessagingPersistenceDefinition {
  readonly factId: (typeof MESSAGING_FACT_IDS)[keyof typeof MESSAGING_FACT_IDS];
  readonly tableName: string;
  readonly createStatement: string;
}

export interface MessagingPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const MESSAGING_REFERENCE_STATES = ['pending', 'consumed', 'retired'] as const;

const channelsTable = 'stendar_authority_messaging_channels';
const deliveriesTable = 'stendar_authority_messaging_deliveries';
const pollPositionsTable = 'stendar_authority_messaging_poll_positions';
const secretEffectsTable = 'stendar_authority_messaging_secret_effects';
const SECRET_EFFECT_PURPOSES = ['messaging-credential', 'relay-credential'] as const;
type SecretEffectPurpose = (typeof SECRET_EFFECT_PURPOSES)[number];

const referencesTable = 'stendar_authority_messaging_references';
const refusedTapsTable = 'stendar_authority_messaging_refused_taps';
const relaySettingsTable = 'stendar_authority_relay_settings';
const pairedPhoneChallengesTable = 'stendar_authority_paired_phone_challenges';
const PAIRED_PHONE_CHALLENGE_PURPOSES = ['registration', 'decision'] as const;
const PAIRED_PHONE_CHALLENGE_STATES = ['open', 'used'] as const;
const relaySettingsRowId = 'relay';

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;
const hashCheck = (column: string): string =>
  `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;
const nonEmptyCheck = (column: string): string => `(length(${column}) > 0)`;
const base64urlOfBytesCheck = (column: string, bytes: number): string =>
  `(length(${column}) = ${String(Math.ceil((bytes * 4) / 3))} AND ${column} NOT GLOB '*[^A-Za-z0-9_-]*')`;
const base64url32Check = (column: string): string =>
  `(length(${column}) = 43 AND ${column} NOT GLOB '*[^A-Za-z0-9_-]*')`;
const nullColumns = (columns: readonly string[]): string =>
  columns.map((column) => `${column} IS NULL`).join(' AND ');
const telegramColumns = [
  'bot_user_id',
  'bot_username',
  'credential_handle',
  'credential_replace_request_id',
  'start_code_hash',
  'start_code_expires_at',
  'platform_user_id',
  'chat_id',
  'display_name',
  'conflict_reason',
  'conflict_detected_at',
] as const;
const pairedPhoneColumns = [
  'name',
  'phone_key',
  'device_token_hash',
  'relay_credential_handle',
  'passkey_credential_id',
  'passkey_public_key',
  'passkey_algorithm',
  'passkey_origin',
  'passkey_registered_at',
  'passkey_sign_count',
  'last_contact_at',
  'push_endpoint',
  'push_p256dh',
  'push_auth',
  'push_enabled_at',
] as const;
const noDecisionSettings =
  'decision_mode IS NULL AND approve_cap_kind IS NULL AND approve_cap IS NULL';

const noConflictOrEndColumns =
  'conflict_reason IS NULL AND conflict_detected_at IS NULL AND end_kind IS NULL';
const conflictPairColumns = '(conflict_reason IS NULL) = (conflict_detected_at IS NULL)';
const awaitingStartColumns = `start_code_hash IS NOT NULL AND start_code_expires_at IS NOT NULL AND platform_user_id IS NULL AND chat_id IS NULL AND display_name IS NULL AND decision_mode IS NULL AND approve_cap_kind IS NULL AND approve_cap IS NULL AND ${noConflictOrEndColumns}`;
const accountColumns =
  'start_code_hash IS NULL AND start_code_expires_at IS NULL AND platform_user_id IS NOT NULL AND chat_id IS NOT NULL AND display_name IS NOT NULL';
const activeColumns = `${accountColumns} AND decision_mode IS NOT NULL AND end_kind IS NULL AND ${conflictPairColumns}`;
const disconnectedColumns = `start_code_hash IS NULL AND start_code_expires_at IS NULL AND platform_user_id IS NULL AND chat_id IS NULL AND display_name IS NULL AND decision_mode IS NULL AND approve_cap_kind IS NULL AND approve_cap IS NULL AND end_kind IS NOT NULL AND (end_kind = 'conflict') = (conflict_reason IS NOT NULL) AND ${conflictPairColumns}`;
const telegramState = `(state = 'awaiting_start' AND ${awaitingStartColumns}) OR (state = 'awaiting_confirmation' AND ${accountColumns} AND ${noDecisionSettings} AND ${noConflictOrEndColumns}) OR (state = 'active' AND ${activeColumns}) OR (state = 'disconnected' AND ${disconnectedColumns})`;
const telegramShape = `${nullColumns(pairedPhoneColumns)} AND bot_user_id IS NOT NULL AND bot_username IS NOT NULL AND credential_handle IS NOT NULL AND (end_kind IS NULL OR end_kind IN (${sqlList(TELEGRAM_CHANNEL_END_KINDS)})) AND (${telegramState})`;
const pairedPhoneLinkColumns =
  '(phone_key IS NULL) = (device_token_hash IS NULL) AND (phone_key IS NULL) = (relay_credential_handle IS NULL)';
const passkeyColumns =
  '(passkey_credential_id IS NULL) = (passkey_public_key IS NULL) AND (passkey_credential_id IS NULL) = (passkey_algorithm IS NULL) AND (passkey_credential_id IS NULL) = (passkey_origin IS NULL) AND (passkey_credential_id IS NULL) = (passkey_registered_at IS NULL) AND (passkey_credential_id IS NULL) = (passkey_sign_count IS NULL) AND (passkey_credential_id IS NULL OR phone_key IS NOT NULL)';
const pushColumns =
  '(push_endpoint IS NULL) = (push_p256dh IS NULL) AND (push_endpoint IS NULL) = (push_auth IS NULL) AND (push_endpoint IS NULL) = (push_enabled_at IS NULL) AND (push_endpoint IS NULL OR phone_key IS NOT NULL)';
const pairedPhoneState = `(state = 'active' AND phone_key IS NOT NULL AND decision_mode IS NOT NULL AND end_kind IS NULL) OR (state = 'disconnected' AND phone_key IS NULL AND ${noDecisionSettings} AND end_kind IN (${sqlList(PAIRED_PHONE_CHANNEL_END_KINDS)}))`;
const pairedPhoneShape = `${nullColumns(telegramColumns)} AND name IS NOT NULL AND state IN (${sqlList(PAIRED_PHONE_CHANNEL_STATES)}) AND ${pairedPhoneLinkColumns} AND ${passkeyColumns} AND ${pushColumns} AND (${pairedPhoneState})`;

export const MESSAGING_PERSISTENCE_DEFINITIONS: readonly MessagingPersistenceDefinition[] = [
  {
    factId: MESSAGING_FACT_IDS.channels,
    tableName: channelsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${channelsTable} (${[
      `channel_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('channel_id', 'mch')}`,
      `human_id TEXT NOT NULL CHECK ${safeTokenCheck('human_id')}`,
      `kind TEXT NOT NULL CHECK (kind IN (${sqlList(MESSAGING_CHANNEL_KINDS)}))`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(MESSAGING_CHANNEL_STATES)}))`,
      `bot_user_id INTEGER CHECK (bot_user_id IS NULL OR ${positiveIntegerCheck('bot_user_id')})`,
      'bot_username TEXT CHECK (bot_username IS NULL OR length(bot_username) BETWEEN 1 AND 64)',
      `credential_handle TEXT CHECK (credential_handle IS NULL OR ${generatedIdCheck('credential_handle', 'mcr')})`,
      `credential_replace_request_id TEXT CHECK (credential_replace_request_id IS NULL OR ${generatedIdCheck('credential_replace_request_id', 'mrq')})`,
      `start_code_hash TEXT CHECK (start_code_hash IS NULL OR ${hashCheck('start_code_hash')})`,
      'start_code_expires_at TEXT',
      `platform_user_id INTEGER CHECK (platform_user_id IS NULL OR ${positiveIntegerCheck('platform_user_id')})`,
      `chat_id INTEGER CHECK (chat_id IS NULL OR ${positiveIntegerCheck('chat_id')})`,
      'display_name TEXT CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 256)',
      `conflict_reason TEXT CHECK (conflict_reason IS NULL OR conflict_reason IN (${sqlList(MESSAGING_CONFLICT_REASONS)}))`,
      `conflict_detected_at TEXT CHECK (conflict_detected_at IS NULL OR ${nonEmptyCheck('conflict_detected_at')})`,
      'name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 64)',
      `phone_key TEXT CHECK (phone_key IS NULL OR ${base64url32Check('phone_key')})`,
      `device_token_hash TEXT UNIQUE CHECK (device_token_hash IS NULL OR ${base64url32Check('device_token_hash')})`,
      `relay_credential_handle TEXT UNIQUE CHECK (relay_credential_handle IS NULL OR ${generatedIdCheck('relay_credential_handle', 'rcr')})`,
      'passkey_credential_id TEXT CHECK (passkey_credential_id IS NULL OR length(passkey_credential_id) BETWEEN 2 AND 1366)',
      'passkey_public_key TEXT CHECK (passkey_public_key IS NULL OR length(passkey_public_key) BETWEEN 2 AND 2732)',
      "passkey_algorithm INTEGER CHECK (passkey_algorithm IS NULL OR typeof(passkey_algorithm) = 'integer')",
      'passkey_origin TEXT CHECK (passkey_origin IS NULL OR length(passkey_origin) BETWEEN 1 AND 2048)',
      `passkey_registered_at TEXT CHECK (passkey_registered_at IS NULL OR ${nonEmptyCheck('passkey_registered_at')})`,
      "passkey_sign_count INTEGER CHECK (passkey_sign_count IS NULL OR (typeof(passkey_sign_count) = 'integer' AND passkey_sign_count >= 0 AND passkey_sign_count <= 4294967295))",
      `last_contact_at TEXT CHECK (last_contact_at IS NULL OR ${nonEmptyCheck('last_contact_at')})`,
      `push_endpoint TEXT CHECK (push_endpoint IS NULL OR length(push_endpoint) BETWEEN 1 AND ${String(WEB_PUSH_ENDPOINT_MAXIMUM_LENGTH)})`,
      `push_p256dh TEXT CHECK (push_p256dh IS NULL OR ${base64urlOfBytesCheck('push_p256dh', WEB_PUSH_PUBLIC_KEY_BYTES)})`,
      `push_auth TEXT CHECK (push_auth IS NULL OR ${base64urlOfBytesCheck('push_auth', WEB_PUSH_AUTH_SECRET_BYTES)})`,
      `push_enabled_at TEXT CHECK (push_enabled_at IS NULL OR ${nonEmptyCheck('push_enabled_at')})`,
      `decision_mode TEXT CHECK (decision_mode IS NULL OR decision_mode IN (${sqlList(MESSAGING_DECISION_MODES)}))`,
      `approve_cap_kind TEXT CHECK (approve_cap_kind IS NULL OR approve_cap_kind IN (${sqlList(MESSAGING_APPROVE_CAP_KINDS)}))`,
      `approve_cap TEXT CHECK (approve_cap IS NULL OR (${canonicalDecimalCheck('approve_cap')} AND approve_cap <> '0'))`,
      `end_kind TEXT CHECK (end_kind IS NULL OR end_kind IN (${sqlList(MESSAGING_CHANNEL_END_KINDS)}))`,
      `created_at TEXT NOT NULL CHECK ${nonEmptyCheck('created_at')}`,
      `updated_at TEXT NOT NULL CHECK ${nonEmptyCheck('updated_at')}`,
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
      "CHECK ((decision_mode = 'approve_and_reject') = (approve_cap_kind IS NOT NULL) OR (decision_mode IS NULL AND approve_cap_kind IS NULL))",
      "CHECK ((approve_cap_kind = 'bounded') = (approve_cap IS NOT NULL) OR (approve_cap_kind IS NULL AND approve_cap IS NULL))",
      `CHECK ((kind = 'telegram' AND ${telegramShape}) OR (kind = 'paired-phone' AND ${pairedPhoneShape}))`,
    ].join(', ')})`,
  },
  {
    factId: MESSAGING_FACT_IDS.channels,
    tableName: channelsTable,
    createStatement: `CREATE UNIQUE INDEX IF NOT EXISTS stendar_authority_messaging_channels_one_open_telegram ON ${channelsTable} (human_id) WHERE state <> 'disconnected' AND kind = 'telegram'`,
  },
  {
    factId: MESSAGING_FACT_IDS.pollPositions,
    tableName: pollPositionsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${pollPositionsTable} (${[
      `channel_id TEXT PRIMARY KEY REFERENCES ${channelsTable} (channel_id)`,
      `last_update_id INTEGER CHECK (last_update_id IS NULL OR ${positiveIntegerCheck('last_update_id')})`,
      `last_successful_poll_at TEXT NOT NULL CHECK ${nonEmptyCheck('last_successful_poll_at')}`,
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
    ].join(', ')})`,
  },
  {
    factId: MESSAGING_FACT_IDS.secretEffects,
    tableName: secretEffectsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${secretEffectsTable} (${[
      `secret_effect_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('secret_effect_id', 'mse')}`,
      `kind TEXT NOT NULL CHECK (kind IN (${sqlList(SECRET_EFFECT_KINDS)}))`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(SECRET_EFFECT_STATES)}))`,
      `purpose TEXT NOT NULL CHECK (purpose IN (${sqlList(SECRET_EFFECT_PURPOSES)}))`,
      'credential_handle TEXT NOT NULL',
      'channel_id TEXT',
      `created_at TEXT NOT NULL CHECK ${nonEmptyCheck('created_at')}`,
      `updated_at TEXT NOT NULL CHECK ${nonEmptyCheck('updated_at')}`,
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
      `CHECK ((purpose = 'messaging-credential' AND ${generatedIdCheck('credential_handle', 'mcr')} AND channel_id IS NOT NULL AND ${generatedIdCheck('channel_id', 'mch')}) OR (purpose = 'relay-credential' AND ${generatedIdCheck('credential_handle', 'rcr')} AND (channel_id IS NULL OR ${generatedIdCheck('channel_id', 'mch')})))`,
    ].join(', ')})`,
  },
  {
    factId: MESSAGING_FACT_IDS.deliveries,
    tableName: deliveriesTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${deliveriesTable} (${[
      `channel_id TEXT NOT NULL REFERENCES ${channelsTable} (channel_id)`,
      `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      `assignment_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('assignment_version')}`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(MESSAGING_DELIVERY_STATES)}))`,
      `message_id INTEGER CHECK (message_id IS NULL OR ${positiveIntegerCheck('message_id')})`,
      `last_failure TEXT CHECK (last_failure IS NULL OR last_failure IN (${sqlList(MESSAGING_DELIVERY_FAILURES)}))`,
      `replaced_message_id INTEGER CHECK (replaced_message_id IS NULL OR ${positiveIntegerCheck('replaced_message_id')})`,
      'paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1))',
      `created_at TEXT NOT NULL CHECK ${nonEmptyCheck('created_at')}`,
      `updated_at TEXT NOT NULL CHECK ${nonEmptyCheck('updated_at')}`,
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
      'PRIMARY KEY (channel_id, action_id, assignment_version)',
      "CHECK ((state = 'pending' AND message_id IS NULL AND last_failure IS NOT NULL AND last_failure <> 'refused') OR (state = 'sent' AND message_id IS NOT NULL AND (last_failure IS NULL OR last_failure <> 'refused')) OR (state = 'failed' AND last_failure = 'refused'))",
      "CHECK (replaced_message_id IS NULL OR state = 'sent')",
      "CHECK (paused = 0 OR state = 'sent')",
    ].join(', ')})`,
  },
  {
    factId: MESSAGING_FACT_IDS.references,
    tableName: referencesTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${referencesTable} (${[
      `reference_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('reference_id', 'mrf')}`,
      `reference_hash TEXT NOT NULL UNIQUE CHECK ${hashCheck('reference_hash')}`,
      `channel_id TEXT NOT NULL REFERENCES ${channelsTable} (channel_id)`,
      `action_id TEXT NOT NULL CHECK ${generatedIdCheck('action_id', 'act')}`,
      `action_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('action_version')}`,
      `plan_digest TEXT NOT NULL CHECK ${hashCheck('plan_digest')}`,
      `material_digest TEXT NOT NULL CHECK ${hashCheck('material_digest')}`,
      `assignment_version INTEGER NOT NULL CHECK ${positiveIntegerCheck('assignment_version')}`,
      `decision_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('decision_epoch')}`,
      `human_id TEXT NOT NULL CHECK ${safeTokenCheck('human_id')}`,
      `human_authority_epoch INTEGER NOT NULL CHECK ${positiveIntegerCheck('human_authority_epoch')}`,
      `runtime_instance_id TEXT NOT NULL CHECK ${nonEmptyCheck('runtime_instance_id')}`,
      "discontinuity_count INTEGER NOT NULL CHECK (typeof(discontinuity_count) = 'integer' AND discontinuity_count >= 0)",
      `platform_user_id INTEGER NOT NULL CHECK ${positiveIntegerCheck('platform_user_id')}`,
      `chat_id INTEGER NOT NULL CHECK ${positiveIntegerCheck('chat_id')}`,
      `message_id INTEGER CHECK (message_id IS NULL OR ${positiveIntegerCheck('message_id')})`,
      `outcome TEXT NOT NULL CHECK (outcome IN (${sqlList(MESSAGING_DECISION_OUTCOMES)}))`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(MESSAGING_REFERENCE_STATES)}))`,
      `issued_at TEXT NOT NULL CHECK ${nonEmptyCheck('issued_at')}`,
      `expires_at TEXT NOT NULL CHECK ${nonEmptyCheck('expires_at')}`,
      'resolved_at TEXT',
      "CHECK ((state = 'pending') = (resolved_at IS NULL))",
    ].join(', ')})`,
  },
  {
    factId: MESSAGING_FACT_IDS.references,
    tableName: referencesTable,
    createStatement: `CREATE INDEX IF NOT EXISTS stendar_authority_messaging_references_message ON ${referencesTable} (channel_id, message_id)`,
  },
  {
    factId: MESSAGING_FACT_IDS.refusedTaps,
    tableName: refusedTapsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${refusedTapsTable} (${[
      `channel_id TEXT NOT NULL REFERENCES ${channelsTable} (channel_id)`,
      `reason TEXT NOT NULL CHECK (reason IN (${sqlList(MESSAGING_REFUSED_TAP_REASONS)}))`,
      `minute_started_at TEXT NOT NULL CHECK ${nonEmptyCheck('minute_started_at')}`,
      `count INTEGER NOT NULL CHECK ${positiveIntegerCheck('count')}`,
      'PRIMARY KEY (channel_id, reason, minute_started_at)',
    ].join(', ')})`,
  },
];

export const RELAY_SETTINGS_PERSISTENCE_DEFINITIONS: readonly MessagingPersistenceDefinition[] = [
  {
    factId: MESSAGING_FACT_IDS.relaySettings,
    tableName: relaySettingsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${relaySettingsTable} (${[
      `settings_id TEXT PRIMARY KEY CHECK (settings_id = '${relaySettingsRowId}')`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(RELAY_SETTINGS_STATES)}))`,
      `relay_kind TEXT CHECK (relay_kind IS NULL OR relay_kind IN (${sqlList(RELAY_ENDPOINT_KINDS)}))`,
      `relay_url TEXT CHECK (relay_url IS NULL OR length(relay_url) BETWEEN 1 AND ${String(RELAY_URL_MAXIMUM_LENGTH)})`,
      `admission_handle TEXT CHECK (admission_handle IS NULL OR ${generatedIdCheck('admission_handle', 'rcr')})`,
      `updated_at TEXT NOT NULL CHECK ${nonEmptyCheck('updated_at')}`,
      `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
      "CHECK ((state = 'enabled' AND relay_kind IS NOT NULL AND relay_url IS NOT NULL) OR (state = 'disabled' AND relay_kind IS NULL AND relay_url IS NULL AND admission_handle IS NULL))",
    ].join(', ')})`,
  },
];

export const PAIRED_PHONE_CHALLENGE_PERSISTENCE_DEFINITIONS: readonly MessagingPersistenceDefinition[] =
  [
    {
      factId: MESSAGING_FACT_IDS.pairedPhoneChallenges,
      tableName: pairedPhoneChallengesTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${pairedPhoneChallengesTable} (${[
        `challenge_id TEXT PRIMARY KEY CHECK ${generatedIdCheck('challenge_id', 'ppc')}`,
        `channel_id TEXT NOT NULL REFERENCES ${channelsTable} (channel_id)`,
        `purpose TEXT NOT NULL CHECK (purpose IN (${sqlList(PAIRED_PHONE_CHALLENGE_PURPOSES)}))`,
        `challenge TEXT NOT NULL UNIQUE CHECK ${base64url32Check('challenge')}`,
        `human_id TEXT NOT NULL CHECK ${safeTokenCheck('human_id')}`,
        `action_id TEXT CHECK (action_id IS NULL OR ${generatedIdCheck('action_id', 'act')})`,
        `action_version INTEGER CHECK (action_version IS NULL OR ${positiveIntegerCheck('action_version')})`,
        `plan_digest TEXT CHECK (plan_digest IS NULL OR ${hashCheck('plan_digest')})`,
        `material_digest TEXT CHECK (material_digest IS NULL OR ${hashCheck('material_digest')})`,
        `assignment_version INTEGER CHECK (assignment_version IS NULL OR ${positiveIntegerCheck('assignment_version')})`,
        `decision_epoch INTEGER CHECK (decision_epoch IS NULL OR ${positiveIntegerCheck('decision_epoch')})`,
        `human_authority_epoch INTEGER CHECK (human_authority_epoch IS NULL OR ${positiveIntegerCheck('human_authority_epoch')})`,
        `outcome TEXT CHECK (outcome IS NULL OR outcome IN (${sqlList(MESSAGING_DECISION_OUTCOMES)}))`,
        `state TEXT NOT NULL CHECK (state IN (${sqlList(PAIRED_PHONE_CHALLENGE_STATES)}))`,
        `issued_at TEXT NOT NULL CHECK ${nonEmptyCheck('issued_at')}`,
        `expires_at TEXT NOT NULL CHECK ${nonEmptyCheck('expires_at')}`,
        `used_at TEXT CHECK (used_at IS NULL OR ${nonEmptyCheck('used_at')})`,
        "CHECK ((state = 'used') = (used_at IS NOT NULL))",
        "CHECK ((purpose = 'decision' AND action_id IS NOT NULL AND action_version IS NOT NULL AND plan_digest IS NOT NULL AND material_digest IS NOT NULL AND assignment_version IS NOT NULL AND decision_epoch IS NOT NULL AND human_authority_epoch IS NOT NULL AND outcome IS NOT NULL) OR (purpose = 'registration' AND action_id IS NULL AND action_version IS NULL AND plan_digest IS NULL AND material_digest IS NULL AND assignment_version IS NULL AND decision_epoch IS NULL AND human_authority_epoch IS NULL AND outcome IS NULL))",
      ].join(', ')})`,
    },
    {
      factId: MESSAGING_FACT_IDS.pairedPhoneChallenges,
      tableName: pairedPhoneChallengesTable,
      createStatement: `CREATE INDEX IF NOT EXISTS stendar_authority_paired_phone_challenges_channel ON ${pairedPhoneChallengesTable} (channel_id)`,
    },
  ];

export class MessagingStoredFactError extends Data.TaggedError('MessagingStoredFactError')<{
  readonly fact:
    | 'channel'
    | 'relay_settings'
    | 'secret_effect'
    | 'poll_position'
    | 'delivery'
    | 'reference'
    | 'refused_tap'
    | 'paired_phone_challenge';
  readonly id: string;
  readonly cause?: unknown;
}> {}

interface SecretEffectFields {
  readonly secretEffectId: MessagingSecretEffectId;
  readonly kind: SecretEffectKind;
  readonly state: SecretEffectState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly version: number;
}

export interface MessagingSecretEffectRecord extends SecretEffectFields {
  readonly credentialHandle: MessagingCredentialHandle;
  readonly channelId: MessagingChannelId;
}

export interface RelaySecretEffectRecord extends SecretEffectFields {
  readonly credentialHandle: RelayCredentialHandle;
  readonly channelId: MessagingChannelId | null;
}

export interface MessagingPollPosition {
  readonly lastUpdateId: TelegramUpdateId | null;
  readonly lastSuccessfulPollAt: string | null;
}

const positiveVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const storedTime = z.string().min(1);

const parseStored = <Output>(
  fact: MessagingStoredFactError['fact'],
  id: unknown,
  schema: z.ZodType<Output>,
  value: unknown,
): Output => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new MessagingStoredFactError({
      fact,
      id: typeof id === 'string' ? id : 'unknown',
      cause: parsed.error,
    });
  }
  return parsed.data;
};

const secretEffectFieldsSchema = z.object({
  secretEffectId: MessagingSecretEffectIdSchema,
  kind: z.enum(SECRET_EFFECT_KINDS),
  state: z.enum(SECRET_EFFECT_STATES),
  createdAt: storedTime,
  updatedAt: storedTime,
  version: positiveVersion,
});

const messagingSecretEffectSchema = secretEffectFieldsSchema.extend({
  credentialHandle: MessagingCredentialHandleSchema,
  channelId: MessagingChannelIdSchema,
});

const relaySecretEffectSchema = secretEffectFieldsSchema.extend({
  credentialHandle: RelayCredentialHandleSchema,
  channelId: MessagingChannelIdSchema.nullable(),
});

const secretEffectColumns =
  'secret_effect_id, kind, state, purpose, credential_handle, channel_id, created_at, updated_at, version';

const accountSchema = z.object({
  platformUserId: TelegramUserIdSchema,
  chatId: TelegramChatIdSchema,
  displayName: MessagingDisplayNameSchema,
});

const telegramRowSchema = z.object({
  channel_id: MessagingChannelIdSchema,
  human_id: z.string().min(1),
  kind: z.literal('telegram'),
  state: z.enum(MESSAGING_CHANNEL_STATES),
  bot_user_id: TelegramUserIdSchema,
  bot_username: TelegramBotUsernameSchema,
  credential_handle: MessagingCredentialHandleSchema,
  credential_replace_request_id: MessagingReplaceRequestIdSchema.nullable(),
  start_code_expires_at: storedTime.nullable(),
  platform_user_id: z.number().nullable(),
  chat_id: z.number().nullable(),
  display_name: z.string().nullable(),
  decision_mode: z.enum(MESSAGING_DECISION_MODES).nullable(),
  approve_cap_kind: z.enum(MESSAGING_APPROVE_CAP_KINDS).nullable(),
  approve_cap: z.string().nullable(),
  conflict_reason: z.enum(MESSAGING_CONFLICT_REASONS).nullable(),
  conflict_detected_at: storedTime.nullable(),
  end_kind: z.enum(TELEGRAM_CHANNEL_END_KINDS).nullable(),
  created_at: storedTime,
  updated_at: storedTime,
  version: positiveVersion,
});

type TelegramRow = z.infer<typeof telegramRowSchema>;

const pairedPhoneRowSchema = z.object({
  channel_id: MessagingChannelIdSchema,
  human_id: z.string().min(1),
  kind: z.literal('paired-phone'),
  state: z.enum(PAIRED_PHONE_CHANNEL_STATES),
  name: PairedPhoneNameSchema,
  phone_key: z.string().nullable(),
  device_token_hash: z.string().nullable(),
  relay_credential_handle: z.string().nullable(),
  passkey_credential_id: z.string().nullable(),
  passkey_public_key: z.string().nullable(),
  passkey_algorithm: z.number().nullable(),
  passkey_origin: z.string().nullable(),
  passkey_registered_at: z.string().nullable(),
  passkey_sign_count: z.number().nullable(),
  last_contact_at: storedTime.nullable(),
  push_endpoint: z.string().nullable(),
  push_p256dh: z.string().nullable(),
  push_auth: z.string().nullable(),
  push_enabled_at: z.string().nullable(),
  decision_mode: z.enum(MESSAGING_DECISION_MODES).nullable(),
  approve_cap_kind: z.enum(MESSAGING_APPROVE_CAP_KINDS).nullable(),
  approve_cap: z.string().nullable(),
  end_kind: z.enum(PAIRED_PHONE_CHANNEL_END_KINDS).nullable(),
  created_at: storedTime,
  updated_at: storedTime,
  version: positiveVersion,
});

type PairedPhoneRow = z.infer<typeof pairedPhoneRowSchema>;

const channelSelect = `SELECT ${[
  'channel_id',
  'human_id',
  'kind',
  'state',
  ...telegramColumns.filter((column) => column !== 'start_code_hash'),
  ...pairedPhoneColumns,
  'decision_mode',
  'approve_cap_kind',
  'approve_cap',
  'end_kind',
  'created_at',
  'updated_at',
  'version',
].join(', ')} FROM ${channelsTable}`;

const storedChannelError = (row: { readonly channel_id: string }): MessagingStoredFactError =>
  new MessagingStoredFactError({ fact: 'channel', id: row.channel_id });

const channelConflict = (row: TelegramRow): MessagingConflict => {
  if (row.conflict_reason === null && row.conflict_detected_at === null) return { kind: 'none' };
  if (row.conflict_reason === null || row.conflict_detected_at === null) {
    throw storedChannelError(row);
  }
  return { kind: 'detected', reason: row.conflict_reason, detectedAt: row.conflict_detected_at };
};

const channelEnd = (row: TelegramRow): MessagingChannelEnd => {
  switch (row.end_kind) {
    case 'cancelled':
    case 'disconnected':
      return { kind: row.end_kind };
    case 'conflict':
      if (row.conflict_reason === null) throw storedChannelError(row);
      return { kind: 'conflict', reason: row.conflict_reason };
    case null:
      throw storedChannelError(row);
  }
};

const decisionSettings = (row: {
  readonly channel_id: string;
  readonly decision_mode: string | null;
  readonly approve_cap_kind: string | null;
  readonly approve_cap: string | null;
}): MessagingDecisionSettings =>
  parseStored(
    'channel',
    row.channel_id,
    MessagingDecisionSettingsSchema,
    row.approve_cap_kind === null
      ? { kind: row.decision_mode }
      : {
          kind: row.decision_mode,
          cap:
            row.approve_cap === null
              ? { kind: row.approve_cap_kind }
              : { kind: row.approve_cap_kind, amount: row.approve_cap },
        },
  );

const telegramStatus = (row: TelegramRow): MessagingChannelStatus => {
  const account = (): MessagingAccount =>
    parseStored('channel', row.channel_id, accountSchema, {
      platformUserId: row.platform_user_id,
      chatId: row.chat_id,
      displayName: row.display_name,
    });
  switch (row.state) {
    case 'awaiting_start':
      if (row.start_code_expires_at === null) throw storedChannelError(row);
      return { state: row.state, startCodeExpiresAt: row.start_code_expires_at };
    case 'awaiting_confirmation':
      return { state: row.state, account: account() };
    case 'active':
      return {
        state: row.state,
        account: account(),
        settings: decisionSettings(row),
        conflict: channelConflict(row),
      };
    case 'disconnected':
      return { state: row.state, end: channelEnd(row) };
  }
};

const pairedPhoneLinkSchema = z.object({
  phoneKey: PairedPhoneKeySchema,
  deviceTokenHash: PairedPhoneDeviceTokenHashSchema,
  relayCredentialHandle: RelayCredentialHandleSchema,
});

const storedPasskeySchema = PairedPhonePasskeySchema.extend({ registeredAt: storedTime });
const storedPushSchema = PhonePushSubscriptionSchema.extend({ enabledAt: storedTime });

const pairedPhoneStatus = (row: PairedPhoneRow): PairedPhoneStatus => {
  switch (row.state) {
    case 'active':
      return {
        state: 'active',
        settings: decisionSettings(row),
        link: parseStored('channel', row.channel_id, pairedPhoneLinkSchema, {
          phoneKey: row.phone_key,
          deviceTokenHash: row.device_token_hash,
          relayCredentialHandle: row.relay_credential_handle,
        }),
        passkey:
          row.passkey_credential_id === null
            ? null
            : parseStored('channel', row.channel_id, storedPasskeySchema, {
                credentialId: row.passkey_credential_id,
                publicKey: row.passkey_public_key,
                algorithm: row.passkey_algorithm,
                origin: row.passkey_origin,
                signCount: row.passkey_sign_count,
                registeredAt: row.passkey_registered_at,
              }),
        push:
          row.push_endpoint === null
            ? null
            : parseStored('channel', row.channel_id, storedPushSchema, {
                endpoint: row.push_endpoint,
                p256dh: row.push_p256dh,
                auth: row.push_auth,
                enabledAt: row.push_enabled_at,
              }),
      };
    case 'disconnected':
      if (row.end_kind !== 'revoked' || row.phone_key !== null) throw storedChannelError(row);
      return { state: 'disconnected', end: { kind: 'revoked' } };
  }
};

const telegramChannelFromRow = (row: StoredRow) =>
  row.decode('chat', (row): TelegramChannel => {
    const parsed = parseStored('channel', row.channel_id, telegramRowSchema, row);
    return {
      kind: 'telegram',
      channelId: parsed.channel_id,
      humanId: humanId(parsed.human_id),
      bot: { botUserId: parsed.bot_user_id, botUsername: parsed.bot_username },
      credentialHandle: parsed.credential_handle,
      credentialReplaceRequestId: parsed.credential_replace_request_id,
      status: telegramStatus(parsed),
      version: parsed.version,
      createdAt: parsed.created_at,
      updatedAt: parsed.updated_at,
    };
  });

const pairedPhoneChannelFromRow = (row: StoredRow) =>
  row.decode('chat', (row): PairedPhoneChannel => {
    const parsed = parseStored('channel', row.channel_id, pairedPhoneRowSchema, row);
    return {
      kind: 'paired-phone',
      channelId: parsed.channel_id,
      humanId: humanId(parsed.human_id),
      name: parsed.name,
      lastContactAt: parsed.last_contact_at,
      status: pairedPhoneStatus(parsed),
      version: parsed.version,
      createdAt: parsed.created_at,
      updatedAt: parsed.updated_at,
    };
  });

const channelFromRow = (row: StoredRow) =>
  row.decode(
    'chat',
    (columns, row): MessagingChannel =>
      columns.kind === 'paired-phone'
        ? pairedPhoneChannelFromRow(row)
        : telegramChannelFromRow(row),
  );

interface SecretEffectMoveInput {
  readonly access: MessagingPersistenceAccess;
  readonly secretEffectId: MessagingSecretEffectId;
  readonly recordedAt: string;
}

interface SecretEffectIntentInput<Handle, Channel> {
  readonly access: MessagingPersistenceAccess;
  readonly secretEffectId: MessagingSecretEffectId;
  readonly kind: SecretEffectKind;
  readonly credentialHandle: Handle;
  readonly channelId: Channel;
  readonly recordedAt: string;
}

const unfinishedCondition = SECRET_EFFECT_KINDS.flatMap((kind) =>
  SECRET_EFFECT_STATES.filter((state) => !isTerminalSecretEffectState(kind, state)).map(
    (state) => `(kind = '${kind}' AND state = '${state}')`,
  ),
).join(' OR ');

const secretEffectStore = <Stored extends SecretEffectFields>(
  purpose: SecretEffectPurpose,
  schema: z.ZodType<Stored>,
) => {
  const fromRow = (row: StoredRow) =>
    row.decode('chat setup', (row) =>
      parseStored('secret_effect', row.secret_effect_id, schema, {
        secretEffectId: row.secret_effect_id,
        kind: row.kind,
        state: row.state,
        credentialHandle: row.credential_handle,
        channelId: row.channel_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        version: row.version,
      }),
    );

  const record = (
    context: TransactionContext,
    input: SecretEffectIntentInput<unknown, unknown>,
  ): Stored => {
    const intended = schema.parse({
      secretEffectId: input.secretEffectId,
      kind: input.kind,
      state: 'intended',
      credentialHandle: input.credentialHandle,
      channelId: input.channelId,
      createdAt: input.recordedAt,
      updatedAt: input.recordedAt,
      version: 1,
    });
    input.access.execute(
      context,
      `INSERT INTO ${secretEffectsTable} (${secretEffectColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.secretEffectId,
        input.kind,
        'intended',
        purpose,
        input.credentialHandle,
        input.channelId,
        input.recordedAt,
        input.recordedAt,
        1,
      ],
    );
    return intended;
  };

  const read = (
    context: TransactionContext,
    input: {
      readonly access: MessagingPersistenceAccess;
      readonly secretEffectId: MessagingSecretEffectId;
    },
  ): Stored | null => {
    const row = input.access.queryRows(
      context,
      `SELECT ${secretEffectColumns} FROM ${secretEffectsTable} WHERE secret_effect_id = ? AND purpose = ?`,
      [input.secretEffectId, purpose],
    ).first;
    return row === undefined ? null : fromRow(row);
  };

  const move = (
    context: TransactionContext,
    input: SecretEffectMoveInput,
    to: SecretEffectState,
  ): Stored => {
    const current = read(context, input);
    if (current === null) {
      throw new TypeError(`messaging secret effect ${input.secretEffectId} does not exist`);
    }
    if (!isAllowedSecretEffectMove(current.kind, current.state, to)) {
      throw new TypeError(
        `messaging secret effect ${current.kind} cannot move from ${current.state} to ${to}`,
      );
    }
    const moved = schema.parse({
      ...current,
      state: to,
      updatedAt: input.recordedAt,
      version: current.version + 1,
    });
    input.access.execute(
      context,
      `UPDATE ${secretEffectsTable} SET state = ?, updated_at = ?, version = ? WHERE secret_effect_id = ?`,
      [moved.state, moved.updatedAt, moved.version, moved.secretEffectId],
    );
    return moved;
  };

  const unfinishedRows = (
    context: TransactionContext,
    input: { readonly access: MessagingPersistenceAccess },
  ): StoredRows =>
    input.access.queryRows(
      context,
      `SELECT ${secretEffectColumns} FROM ${secretEffectsTable} WHERE purpose = ? AND (${unfinishedCondition}) ORDER BY created_at, secret_effect_id`,
      [purpose],
    );

  const listUnfinished = (
    context: TransactionContext,
    input: { readonly access: MessagingPersistenceAccess },
  ): readonly Stored[] => unfinishedRows(context, input).map((row) => fromRow(row));

  const listReadableUnfinished = (
    context: TransactionContext,
    input: { readonly access: MessagingPersistenceAccess },
  ): readonly Stored[] => readableAmong(unfinishedRows(context, input).each((row) => fromRow(row)));

  return { record, read, move, listUnfinished, listReadableUnfinished };
};

const messagingSecretEffects = secretEffectStore(
  'messaging-credential',
  messagingSecretEffectSchema,
);
const relaySecretEffects = secretEffectStore('relay-credential', relaySecretEffectSchema);

export const recordMessagingSecretEffectIntent = (
  context: TransactionContext,
  input: SecretEffectIntentInput<MessagingCredentialHandle, MessagingChannelId>,
): MessagingSecretEffectRecord => messagingSecretEffects.record(context, input);

export const readMessagingSecretEffect = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly secretEffectId: MessagingSecretEffectId;
  },
): MessagingSecretEffectRecord | null => messagingSecretEffects.read(context, input);

export const markMessagingSecretEffectApplied = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): MessagingSecretEffectRecord => messagingSecretEffects.move(context, input, 'applied');

export const markMessagingSecretEffectAbandoned = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): MessagingSecretEffectRecord => messagingSecretEffects.move(context, input, 'abandoned');

export const markMessagingSecretEffectRemoved = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): MessagingSecretEffectRecord => messagingSecretEffects.move(context, input, 'removed');

export const listRecoverableMessagingSecretEffects = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): readonly MessagingSecretEffectRecord[] =>
  messagingSecretEffects.listReadableUnfinished(context, input);

export const listUnfinishedMessagingSecretEffects = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): readonly MessagingSecretEffectRecord[] => messagingSecretEffects.listUnfinished(context, input);

export const recordRelaySecretEffectIntent = (
  context: TransactionContext,
  input: SecretEffectIntentInput<RelayCredentialHandle, MessagingChannelId | null>,
): RelaySecretEffectRecord => relaySecretEffects.record(context, input);

export const readRelaySecretEffect = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly secretEffectId: MessagingSecretEffectId;
  },
): RelaySecretEffectRecord | null => relaySecretEffects.read(context, input);

export const markRelaySecretEffectApplied = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): RelaySecretEffectRecord => relaySecretEffects.move(context, input, 'applied');

export const markRelaySecretEffectAbandoned = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): RelaySecretEffectRecord => relaySecretEffects.move(context, input, 'abandoned');

export const markRelaySecretEffectRemoved = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): RelaySecretEffectRecord => relaySecretEffects.move(context, input, 'removed');

export const listUnfinishedRelaySecretEffects = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): readonly RelaySecretEffectRecord[] => relaySecretEffects.listReadableUnfinished(context, input);

export const isMessagingCredentialHandleReferenced = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly credentialHandle: MessagingCredentialHandle;
  },
): boolean =>
  input.access.queryRows(
    context,
    `SELECT 1 AS referenced FROM ${channelsTable} WHERE credential_handle = ? AND state <> 'disconnected' LIMIT 1`,
    [input.credentialHandle],
  ).length > 0;

export const createMessagingChannel = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly bot: TelegramBot;
    readonly credentialHandle: MessagingCredentialHandle;
    readonly startCodeHash: string;
    readonly startCodeExpiresAt: string;
    readonly recordedAt: string;
  },
): TelegramChannel => {
  input.access.execute(
    context,
    `INSERT INTO ${channelsTable} (channel_id, human_id, kind, state, bot_user_id, bot_username, credential_handle, start_code_hash, start_code_expires_at, created_at, updated_at, version) VALUES (?, ?, 'telegram', 'awaiting_start', ?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      input.channelId,
      input.humanId,
      input.bot.botUserId,
      input.bot.botUsername,
      input.credentialHandle,
      input.startCodeHash,
      input.startCodeExpiresAt,
      input.recordedAt,
      input.recordedAt,
    ],
  );
  return {
    kind: 'telegram',
    channelId: input.channelId,
    humanId: input.humanId,
    bot: input.bot,
    credentialHandle: input.credentialHandle,
    credentialReplaceRequestId: null,
    status: { state: 'awaiting_start', startCodeExpiresAt: input.startCodeExpiresAt },
    version: 1,
    createdAt: input.recordedAt,
    updatedAt: input.recordedAt,
  };
};

export const readTelegramChannel = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): TelegramChannel | null => {
  const row = input.access.queryRows(
    context,
    `${channelSelect} WHERE channel_id = ? AND kind = 'telegram'`,
    [input.channelId],
  ).first;
  return row === undefined ? null : telegramChannelFromRow(row);
};

export const readPairedPhoneChannel = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): PairedPhoneChannel | null => {
  const row = input.access.queryRows(
    context,
    `${channelSelect} WHERE channel_id = ? AND kind = 'paired-phone'`,
    [input.channelId],
  ).first;
  return row === undefined ? null : pairedPhoneChannelFromRow(row);
};

export const readMessagingChannel = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): MessagingChannel | null => {
  const row = input.access.queryRows(context, `${channelSelect} WHERE channel_id = ?`, [
    input.channelId,
  ]).first;
  return row === undefined ? null : channelFromRow(row);
};

export const findOpenTelegramChannel = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly humanId: HumanId },
): TelegramChannel | null => {
  const row = input.access.queryRows(
    context,
    `${channelSelect} WHERE human_id = ? AND kind = 'telegram' AND state <> 'disconnected'`,
    [input.humanId],
  ).first;
  return row === undefined ? null : telegramChannelFromRow(row);
};

export const listOpenTelegramChannels = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): readonly AttemptedRead<TelegramChannel>[] =>
  input.access
    .queryRows(
      context,
      `${channelSelect} WHERE kind = 'telegram' AND state <> 'disconnected' ORDER BY created_at, channel_id`,
    )
    .each((row) => telegramChannelFromRow(row));

export const listOpenPairedPhones = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly humanId?: HumanId },
): readonly AttemptedRead<PairedPhoneChannel>[] =>
  input.access
    .queryRows(
      context,
      `${channelSelect} WHERE kind = 'paired-phone' AND state <> 'disconnected' AND (? IS NULL OR human_id = ?) ORDER BY created_at, channel_id`,
      [input.humanId ?? null, input.humanId ?? null],
    )
    .each((row) => pairedPhoneChannelFromRow(row));

interface ChannelBump<Channel extends MessagingChannel> {
  readonly access: MessagingPersistenceAccess;
  readonly channel: Channel;
  readonly assignments: string;
  readonly parameters: readonly unknown[];
  readonly recordedAt: string;
}

const bumpRow = <Channel extends MessagingChannel>(
  context: TransactionContext,
  input: ChannelBump<Channel> & {
    readonly reread: (
      context: TransactionContext,
      input: {
        readonly access: MessagingPersistenceAccess;
        readonly channelId: MessagingChannelId;
      },
    ) => Channel | null;
  },
): Channel => {
  input.access.execute(
    context,
    `UPDATE ${channelsTable} SET ${input.assignments}, updated_at = ?, version = ? WHERE channel_id = ? AND version = ?`,
    [
      ...input.parameters,
      input.recordedAt,
      input.channel.version + 1,
      input.channel.channelId,
      input.channel.version,
    ],
  );
  const updated = input.reread(context, {
    access: input.access,
    channelId: input.channel.channelId,
  });
  if (updated?.version !== input.channel.version + 1) {
    throw new TypeError(`messaging channel ${input.channel.channelId} changed concurrently`);
  }
  return updated;
};

const bumpedChannel = (
  context: TransactionContext,
  input: ChannelBump<TelegramChannel>,
): TelegramChannel => bumpRow(context, { ...input, reread: readTelegramChannel });

const bumpedPairedPhone = (
  context: TransactionContext,
  input: ChannelBump<PairedPhoneChannel>,
): PairedPhoneChannel => bumpRow(context, { ...input, reread: readPairedPhoneChannel });

export const messagingStartCodeExpired = (
  channel: TelegramChannel,
  nowMilliseconds: number,
): boolean =>
  channel.status.state === 'awaiting_start' &&
  Date.parse(channel.status.startCodeExpiresAt) <= nowMilliseconds;

const startCodeHashOfRow = (row: StoredRow) => row.column('chat', 'start_code_hash', z.string());

export const claimMessagingStartCode = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly startCodeHash: string;
    readonly account: MessagingAccount;
    readonly nowMilliseconds: number;
    readonly recordedAt: string;
  },
): 'claimed' | 'ignored' | 'account_unparseable' => {
  const stored = input.access.queryRows(
    context,
    `SELECT start_code_hash FROM ${channelsTable} WHERE channel_id = ? AND state = 'awaiting_start'`,
    [input.channelId],
  ).first;
  const channel = readTelegramChannel(context, input);
  if (
    stored === undefined ||
    channel === null ||
    channel.status.state !== 'awaiting_start' ||
    startCodeHashOfRow(stored) !== input.startCodeHash ||
    messagingStartCodeExpired(channel, input.nowMilliseconds)
  ) {
    return 'ignored';
  }
  const parsed = accountSchema.safeParse(input.account);
  if (!parsed.success) return 'account_unparseable';
  const account = parsed.data;
  bumpedChannel(context, {
    access: input.access,
    channel,
    assignments:
      "state = 'awaiting_confirmation', start_code_hash = NULL, start_code_expires_at = NULL, platform_user_id = ?, chat_id = ?, display_name = ?",
    parameters: [account.platformUserId, account.chatId, account.displayName],
    recordedAt: input.recordedAt,
  });
  return 'claimed';
};

export const confirmMessagingChannel = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly platformUserId: TelegramUserId;
    readonly recordedAt: string;
  },
):
  | { readonly kind: 'confirmed'; readonly channel: TelegramChannel }
  | { readonly kind: 'account_mismatch' | 'not_awaiting_confirmation' | 'unknown' } => {
  const channel = readTelegramChannel(context, input);
  if (channel === null || channel.humanId !== input.humanId) return { kind: 'unknown' };
  if (channel.status.state !== 'awaiting_confirmation') {
    return { kind: 'not_awaiting_confirmation' };
  }
  if (channel.status.account.platformUserId !== input.platformUserId) {
    return { kind: 'account_mismatch' };
  }
  return {
    kind: 'confirmed',
    channel: bumpedChannel(context, {
      access: input.access,
      channel,
      assignments: "state = 'active', decision_mode = 'notify'",
      parameters: [],
      recordedAt: input.recordedAt,
    }),
  };
};

const decisionSettingsParameters = (settings: MessagingDecisionSettings): readonly unknown[] => [
  settings.kind,
  settings.kind === 'approve_and_reject' ? settings.cap.kind : null,
  settings.kind === 'approve_and_reject' && settings.cap.kind === 'bounded'
    ? settings.cap.amount
    : null,
];

export const changeMessagingDecisionSettings = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channel: MessagingChannel;
    readonly settings: MessagingDecisionSettings;
    readonly recordedAt: string;
  },
): MessagingChannel => {
  const change = {
    access: input.access,
    assignments: 'decision_mode = ?, approve_cap_kind = ?, approve_cap = ?',
    parameters: decisionSettingsParameters(input.settings),
    recordedAt: input.recordedAt,
  };
  switch (input.channel.kind) {
    case 'telegram':
      return bumpedChannel(context, { ...change, channel: input.channel });
    case 'paired-phone':
      return bumpedPairedPhone(context, { ...change, channel: input.channel });
  }
};

const endedChannelAssignments =
  "state = 'disconnected', start_code_hash = NULL, start_code_expires_at = NULL, platform_user_id = NULL, chat_id = NULL, display_name = NULL, decision_mode = NULL, approve_cap_kind = NULL, approve_cap = NULL";

export const cancelMessagingChannel = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly recordedAt: string;
  },
):
  | { readonly kind: 'cancelled'; readonly channel: TelegramChannel }
  | { readonly kind: 'not_pending' | 'unknown' } => {
  const channel = readTelegramChannel(context, input);
  if (channel === null || channel.humanId !== input.humanId) return { kind: 'unknown' };
  if (
    channel.status.state !== 'awaiting_start' &&
    channel.status.state !== 'awaiting_confirmation'
  ) {
    return { kind: 'not_pending' };
  }
  return {
    kind: 'cancelled',
    channel: bumpedChannel(context, {
      access: input.access,
      channel,
      assignments: `${endedChannelAssignments}, end_kind = 'cancelled'`,
      parameters: [],
      recordedAt: input.recordedAt,
    }),
  };
};

export const disconnectMessagingChannel = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly recordedAt: string;
  },
):
  | {
      readonly kind: 'disconnected';
      readonly channel: TelegramChannel;
      readonly account: MessagingAccount;
    }
  | { readonly kind: 'not_active' | 'unknown' } => {
  const channel = readTelegramChannel(context, input);
  if (channel === null || channel.humanId !== input.humanId) return { kind: 'unknown' };
  if (channel.status.state !== 'active') return { kind: 'not_active' };
  return {
    kind: 'disconnected',
    account: channel.status.account,
    channel: bumpedChannel(context, {
      access: input.access,
      channel,
      assignments: `${endedChannelAssignments}, conflict_reason = NULL, conflict_detected_at = NULL, end_kind = 'disconnected'`,
      parameters: [],
      recordedAt: input.recordedAt,
    }),
  };
};

export const recordMessagingConflict = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly reason: MessagingConflictReason;
    readonly recordedAt: string;
  },
):
  | { readonly kind: 'paused' | 'ended'; readonly channel: TelegramChannel }
  | { readonly kind: 'unchanged' } => {
  const channel = readTelegramChannel(context, input);
  if (channel === null) return { kind: 'unchanged' };
  switch (channel.status.state) {
    case 'disconnected':
      return { kind: 'unchanged' };
    case 'active':
      if (channel.status.conflict.kind === 'detected') return { kind: 'unchanged' };
      return {
        kind: 'paused',
        channel: bumpedChannel(context, {
          access: input.access,
          channel,
          assignments: 'conflict_reason = ?, conflict_detected_at = ?',
          parameters: [input.reason, input.recordedAt],
          recordedAt: input.recordedAt,
        }),
      };
    case 'awaiting_start':
    case 'awaiting_confirmation':
      return {
        kind: 'ended',
        channel: bumpedChannel(context, {
          access: input.access,
          channel,
          assignments: `${endedChannelAssignments}, conflict_reason = ?, conflict_detected_at = ?, end_kind = 'conflict'`,
          parameters: [input.reason, input.recordedAt],
          recordedAt: input.recordedAt,
        }),
      };
  }
};

const credentialReplaceAssignments = 'credential_handle = ?, credential_replace_request_id = ?';

export const messagingChannelBot = (input: {
  readonly access: MessagingPersistenceAccess;
  readonly channelId: MessagingChannelId;
}): SnapshotReader<'messaging_channel_bot', TelegramChannel | null> => ({
  subject: 'messaging_channel_bot',
  read: (context) => readTelegramChannel(context, input),
  holds: (taken, current) =>
    taken !== null &&
    current !== null &&
    current.humanId === taken.humanId &&
    current.status.state === 'active' &&
    current.bot.botUserId === taken.bot.botUserId,
});

export const replaceMessagingCredential = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channel: TelegramChannel;
    readonly checkedBot: Unchanged<'messaging_channel_bot'>;
    readonly credentialHandle: MessagingCredentialHandle;
    readonly replaceRequestId: MessagingReplaceRequestId;
    readonly clearConflict: boolean;
    readonly recordedAt: string;
  },
): TelegramChannel => {
  input.checkedBot.requireIn(context);
  return bumpedChannel(context, {
    access: input.access,
    channel: input.channel,
    assignments: input.clearConflict
      ? `${credentialReplaceAssignments}, conflict_reason = NULL, conflict_detected_at = NULL`
      : credentialReplaceAssignments,
    parameters: [input.credentialHandle, input.replaceRequestId],
    recordedAt: input.recordedAt,
  });
};

const countOfRow = (row: StoredRow) => row.column('count', 'count', z.number().int().nonnegative());

export const countOpenPairedPhones = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly humanId: HumanId },
): number =>
  countOfRow(
    input.access.queryRows(
      context,
      `SELECT COUNT(*) AS count FROM ${channelsTable} WHERE human_id = ? AND kind = 'paired-phone' AND state <> 'disconnected'`,
      [input.humanId],
    ).only,
  );

export const createPairedPhoneChannel = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly name: PairedPhoneName;
    readonly link: PairedPhoneLink;
    readonly recordedAt: string;
  },
): PairedPhoneChannel => {
  input.access.execute(
    context,
    `INSERT INTO ${channelsTable} (channel_id, human_id, kind, state, name, phone_key, device_token_hash, relay_credential_handle, decision_mode, created_at, updated_at, version) VALUES (?, ?, 'paired-phone', 'active', ?, ?, ?, ?, 'notify', ?, ?, 1)`,
    [
      input.channelId,
      input.humanId,
      input.name,
      input.link.phoneKey,
      input.link.deviceTokenHash,
      input.link.relayCredentialHandle,
      input.recordedAt,
      input.recordedAt,
    ],
  );
  const created = readPairedPhoneChannel(context, input);
  if (created === null) throw new TypeError(`paired phone ${input.channelId} was not stored`);
  return created;
};

export const renamePairedPhone = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channel: PairedPhoneChannel;
    readonly name: PairedPhoneName;
    readonly recordedAt: string;
  },
): PairedPhoneChannel =>
  bumpedPairedPhone(context, {
    access: input.access,
    channel: input.channel,
    assignments: 'name = ?',
    parameters: [input.name],
    recordedAt: input.recordedAt,
  });

export const recordPairedPhonePasskey = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channel: PairedPhoneChannel;
    readonly passkey: PairedPhonePasskey;
    readonly recordedAt: string;
  },
): PairedPhoneChannel =>
  bumpedPairedPhone(context, {
    access: input.access,
    channel: input.channel,
    assignments:
      'passkey_credential_id = ?, passkey_public_key = ?, passkey_algorithm = ?, passkey_origin = ?, passkey_sign_count = ?, passkey_registered_at = ?',
    parameters: [
      input.passkey.credentialId,
      input.passkey.publicKey,
      input.passkey.algorithm,
      input.passkey.origin,
      input.passkey.signCount,
      input.recordedAt,
    ],
    recordedAt: input.recordedAt,
  });

export const recordPairedPhonePush = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channel: PairedPhoneChannel;
    readonly push: PhonePushSubscription | null;
    readonly recordedAt: string;
  },
): PairedPhoneChannel =>
  bumpedPairedPhone(context, {
    access: input.access,
    channel: input.channel,
    assignments: 'push_endpoint = ?, push_p256dh = ?, push_auth = ?, push_enabled_at = ?',
    parameters: [
      input.push?.endpoint ?? null,
      input.push?.p256dh ?? null,
      input.push?.auth ?? null,
      input.push === null
        ? null
        : input.channel.status.state === 'active' && input.channel.status.push !== null
          ? input.channel.status.push.enabledAt
          : input.recordedAt,
    ],
    recordedAt: input.recordedAt,
  });

export const recordPairedPhoneContact = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly contactedAt: string;
  },
): void => {
  input.access.execute(
    context,
    `UPDATE ${channelsTable} SET last_contact_at = ? WHERE channel_id = ? AND kind = 'paired-phone' AND state = 'active' AND (last_contact_at IS NULL OR last_contact_at < ?)`,
    [input.contactedAt, input.channelId, input.contactedAt],
  );
};

export type PairedPhonePasskeyUse = 'recorded' | 'counter_not_increasing' | 'not_found';

const signCountOfRow = (row: StoredRow) => row.column('chat', 'passkey_sign_count', z.number());

export const recordPairedPhonePasskeyUse = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly credentialId: string;
    readonly signCount: number;
  },
): PairedPhonePasskeyUse => {
  const row = input.access.queryRows(
    context,
    `SELECT channel_id, passkey_sign_count FROM ${channelsTable} WHERE channel_id = ? AND kind = 'paired-phone' AND state = 'active' AND passkey_credential_id = ?`,
    [input.channelId, input.credentialId],
  ).first;
  if (row === undefined) return 'not_found';
  const stored = signCountOfRow(row);
  if (!signCountAdvances(stored, input.signCount)) return 'counter_not_increasing';
  input.access.execute(
    context,
    `UPDATE ${channelsTable} SET passkey_sign_count = ? WHERE channel_id = ? AND kind = 'paired-phone' AND state = 'active' AND passkey_credential_id = ? AND passkey_sign_count = ?`,
    [input.signCount, input.channelId, input.credentialId, stored],
  );
  return 'recorded';
};

export interface PairedPhoneChallengeBinding {
  readonly actionId: string;
  readonly actionVersion: number;
  readonly planDigest: string;
  readonly materialDigest: string;
  readonly assignmentVersion: number;
  readonly decisionEpoch: number;
  readonly humanAuthorityEpoch: number;
  readonly outcome: MessagingDecisionOutcome;
}

export type PairedPhoneChallengeRecord = {
  readonly challengeId: PairedPhoneChallengeId;
  readonly channelId: MessagingChannelId;
  readonly challenge: string;
  readonly humanId: HumanId;
  readonly state: (typeof PAIRED_PHONE_CHALLENGE_STATES)[number];
  readonly issuedAt: string;
  readonly expiresAt: string;
} & (
  | { readonly purpose: 'registration' }
  | ({ readonly purpose: 'decision' } & PairedPhoneChallengeBinding)
);

const challengeColumns =
  'challenge_id, channel_id, purpose, challenge, human_id, action_id, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_authority_epoch, outcome, state, issued_at, expires_at';

const storedChallengeSchema = z
  .object({
    challenge_id: PairedPhoneChallengeIdSchema,
    channel_id: MessagingChannelIdSchema,
    challenge: z.string(),
    human_id: z.string().min(1).max(128),
    state: z.enum(PAIRED_PHONE_CHALLENGE_STATES),
    issued_at: storedTime,
    expires_at: storedTime,
  })
  .and(
    z.discriminatedUnion('purpose', [
      z.object({
        purpose: z.literal('registration'),
        action_id: z.null(),
        action_version: z.null(),
        plan_digest: z.null(),
        material_digest: z.null(),
        assignment_version: z.null(),
        decision_epoch: z.null(),
        human_authority_epoch: z.null(),
        outcome: z.null(),
      }),
      z.object({
        purpose: z.literal('decision'),
        action_id: z.string().regex(/^act_[0-9a-f]{32}$/u),
        action_version: positiveVersion,
        plan_digest: z.string().regex(/^[0-9a-f]{64}$/u),
        material_digest: z.string().regex(/^[0-9a-f]{64}$/u),
        assignment_version: positiveVersion,
        decision_epoch: positiveVersion,
        human_authority_epoch: positiveVersion,
        outcome: z.enum(MESSAGING_DECISION_OUTCOMES),
      }),
    ]),
  );

const challengeFromRow = (row: StoredRow) =>
  row.decode('chat setup', (row): PairedPhoneChallengeRecord => {
    const stored = parseStored(
      'paired_phone_challenge',
      row.challenge_id,
      storedChallengeSchema,
      row,
    );
    const common = {
      challengeId: stored.challenge_id,
      channelId: stored.channel_id,
      challenge: stored.challenge,
      humanId: humanId(stored.human_id),
      state: stored.state,
      issuedAt: stored.issued_at,
      expiresAt: stored.expires_at,
    };
    return stored.purpose === 'registration'
      ? { ...common, purpose: 'registration' }
      : {
          ...common,
          purpose: 'decision',
          actionId: stored.action_id,
          actionVersion: stored.action_version,
          planDigest: stored.plan_digest,
          materialDigest: stored.material_digest,
          assignmentVersion: stored.assignment_version,
          decisionEpoch: stored.decision_epoch,
          humanAuthorityEpoch: stored.human_authority_epoch,
          outcome: stored.outcome,
        };
  });

export const recordPairedPhoneChallenge = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly challengeId: PairedPhoneChallengeId;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly challenge: string;
    readonly binding: PairedPhoneChallengeBinding | null;
    readonly expiresAt: string;
    readonly recordedAt: string;
  },
): PairedPhoneChallengeRecord => {
  const { binding } = input;
  input.access.execute(
    context,
    `INSERT INTO ${pairedPhoneChallengesTable} (${challengeColumns}, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL)`,
    [
      input.challengeId,
      input.channelId,
      binding === null ? 'registration' : 'decision',
      input.challenge,
      input.humanId,
      binding?.actionId ?? null,
      binding?.actionVersion ?? null,
      binding?.planDigest ?? null,
      binding?.materialDigest ?? null,
      binding?.assignmentVersion ?? null,
      binding?.decisionEpoch ?? null,
      binding?.humanAuthorityEpoch ?? null,
      binding?.outcome ?? null,
      input.recordedAt,
      input.expiresAt,
    ],
  );
  const stored = readPairedPhoneChallenge(context, input);
  if (stored === null) {
    throw damaged(
      context,
      'chat setup',
      new MessagingStoredFactError({ fact: 'paired_phone_challenge', id: input.challengeId }),
    );
  }
  return stored;
};

export const readPairedPhoneChallenge = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly challengeId: string;
  },
): PairedPhoneChallengeRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${challengeColumns} FROM ${pairedPhoneChallengesTable} WHERE challenge_id = ?`,
    [input.challengeId],
  ).first;
  return row === undefined ? null : challengeFromRow(row);
};

export const consumePairedPhoneChallenge = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly challengeId: string;
    readonly recordedAt: string;
  },
): boolean => {
  const stored = readPairedPhoneChallenge(context, input);
  if (
    stored === null ||
    stored.state !== 'open' ||
    Date.parse(stored.expiresAt) <= Date.parse(input.recordedAt)
  ) {
    return false;
  }
  input.access.execute(
    context,
    `UPDATE ${pairedPhoneChallengesTable} SET state = 'used', used_at = ? WHERE challenge_id = ? AND state = 'open'`,
    [input.recordedAt, input.challengeId],
  );
  return true;
};

export const dropPairedPhoneChallenges = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
  },
): void => {
  input.access.execute(context, `DELETE FROM ${pairedPhoneChallengesTable} WHERE channel_id = ?`, [
    input.channelId,
  ]);
};

export const dropStalePairedPhoneChallenges = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly before: string;
  },
): void => {
  input.access.execute(
    context,
    `DELETE FROM ${pairedPhoneChallengesTable} WHERE channel_id = ? AND (state = 'used' OR expires_at <= ?)`,
    [input.channelId, input.before],
  );
};

export const revokePairedPhone = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly humanId: HumanId;
    readonly recordedAt: string;
  },
):
  | {
      readonly kind: 'revoked';
      readonly channel: PairedPhoneChannel;
      readonly relayCredentialHandle: RelayCredentialHandle;
    }
  | { readonly kind: 'not_active' | 'unknown' } => {
  const channel = readPairedPhoneChannel(context, input);
  if (channel === null || channel.humanId !== input.humanId) return { kind: 'unknown' };
  if (channel.status.state !== 'active') return { kind: 'not_active' };
  dropPairedPhoneChallenges(context, { access: input.access, channelId: input.channelId });
  return {
    kind: 'revoked',
    relayCredentialHandle: channel.status.link.relayCredentialHandle,
    channel: bumpedPairedPhone(context, {
      access: input.access,
      channel,
      assignments:
        "state = 'disconnected', phone_key = NULL, device_token_hash = NULL, relay_credential_handle = NULL, passkey_credential_id = NULL, passkey_public_key = NULL, passkey_algorithm = NULL, passkey_origin = NULL, passkey_registered_at = NULL, passkey_sign_count = NULL, push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL, push_enabled_at = NULL, decision_mode = NULL, approve_cap_kind = NULL, approve_cap = NULL, end_kind = 'revoked'",
      parameters: [],
      recordedAt: input.recordedAt,
    }),
  };
};

const relaySettingsRowSchema = z.object({
  state: z.enum(RELAY_SETTINGS_STATES),
  relay_kind: z.enum(RELAY_ENDPOINT_KINDS).nullable(),
  relay_url: RelayUrlSchema.nullable(),
  admission_handle: RelayCredentialHandleSchema.nullable(),
  version: positiveVersion,
});

const relaySettingsFromRow = (row: StoredRow) =>
  row.decode('chat setup', (row): RelaySettings => {
    const parsed = parseStored('relay_settings', relaySettingsRowId, relaySettingsRowSchema, row);
    if (parsed.state === 'disabled') return { state: 'disabled', version: parsed.version };
    if (parsed.relay_kind === null || parsed.relay_url === null) {
      throw new MessagingStoredFactError({ fact: 'relay_settings', id: relaySettingsRowId });
    }
    return {
      state: 'enabled',
      endpoint: { kind: parsed.relay_kind, url: parsed.relay_url },
      admissionHandle: parsed.admission_handle,
      version: parsed.version,
    };
  });

export const readRelaySettings = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): RelaySettings => {
  const row = input.access.queryRows(
    context,
    `SELECT state, relay_kind, relay_url, admission_handle, version FROM ${relaySettingsTable} WHERE settings_id = ?`,
    [relaySettingsRowId],
  ).first;
  return row === undefined ? { state: 'disabled', version: 0 } : relaySettingsFromRow(row);
};

export const writeRelaySettings = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly settings:
      | { readonly state: 'disabled' }
      | {
          readonly state: 'enabled';
          readonly endpoint: RelayEndpoint;
          readonly admissionHandle: RelayCredentialHandle | null;
        };
    readonly recordedAt: string;
  },
): RelaySettings => {
  const version = readRelaySettings(context, input).version + 1;
  const enabled = input.settings.state === 'enabled' ? input.settings : null;
  input.access.execute(
    context,
    `INSERT INTO ${relaySettingsTable} (settings_id, state, relay_kind, relay_url, admission_handle, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (settings_id) DO UPDATE SET state = excluded.state, relay_kind = excluded.relay_kind, relay_url = excluded.relay_url, admission_handle = excluded.admission_handle, updated_at = excluded.updated_at, version = excluded.version`,
    [
      relaySettingsRowId,
      input.settings.state,
      enabled?.endpoint.kind ?? null,
      enabled?.endpoint.url ?? null,
      enabled?.admissionHandle ?? null,
      input.recordedAt,
      version,
    ],
  );
  return readRelaySettings(context, input);
};

const referencedHandleOfRow = (row: StoredRow) =>
  row.decode(
    'chat setup',
    (row) =>
      parseStored(
        'relay_settings',
        row.handle,
        z.object({ handle: RelayCredentialHandleSchema }),
        row,
      ).handle,
  );

export const listReferencedRelayCredentialHandles = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess },
): ReadonlySet<string> =>
  new Set(
    input.access
      .queryRows(
        context,
        `SELECT relay_credential_handle AS handle FROM ${channelsTable} WHERE relay_credential_handle IS NOT NULL UNION ALL SELECT admission_handle AS handle FROM ${relaySettingsTable} WHERE admission_handle IS NOT NULL`,
      )
      .map((row) => referencedHandleOfRow(row)),
  );

const pollPositionSchema = z.object({
  lastUpdateId: TelegramUpdateIdSchema.nullable(),
  lastSuccessfulPollAt: storedTime,
  version: positiveVersion,
});

const pollPositionFromRow = (row: StoredRow) =>
  row.decode('position', (row) =>
    parseStored('poll_position', row.channel_id, pollPositionSchema, {
      lastUpdateId: row.last_update_id,
      lastSuccessfulPollAt: row.last_successful_poll_at,
      version: row.version,
    }),
  );

const storedPollPosition = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
) => {
  const [stored] = input.access
    .queryRows(
      context,
      `SELECT channel_id, last_update_id, last_successful_poll_at, version FROM ${pollPositionsTable} WHERE channel_id = ?`,
      [input.channelId],
    )
    .each((row) => pollPositionFromRow(row));
  return stored?.kind === 'read' ? stored.fact : null;
};

export const readMessagingPollPosition = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): MessagingPollPosition => {
  const stored = storedPollPosition(context, input);
  return stored === null
    ? { lastUpdateId: null, lastSuccessfulPollAt: null }
    : { lastUpdateId: stored.lastUpdateId, lastSuccessfulPollAt: stored.lastSuccessfulPollAt };
};

export const messagingChannelPolledRecently = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly nowMilliseconds: number;
  },
): boolean =>
  messagingPollIsRecent({
    lastSuccessfulPollAt: readMessagingPollPosition(context, input).lastSuccessfulPollAt,
    nowMilliseconds: input.nowMilliseconds,
  });

export const advanceMessagingPollPosition = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly lastUpdateId: TelegramUpdateId | null;
    readonly polledAt: string;
  },
): void => {
  const stored = storedPollPosition(context, input);
  if (
    !messagingPollIsRecent({
      lastSuccessfulPollAt: stored?.lastSuccessfulPollAt ?? null,
      nowMilliseconds: Date.parse(input.polledAt),
    })
  ) {
    retirePendingMessagingReferences(context, { ...input, recordedAt: input.polledAt });
  }
  const previous = stored?.lastUpdateId ?? null;
  const lastUpdateId =
    input.lastUpdateId === null || (previous !== null && previous > input.lastUpdateId)
      ? previous
      : input.lastUpdateId;
  input.access.execute(
    context,
    `INSERT INTO ${pollPositionsTable} (channel_id, last_update_id, last_successful_poll_at, version) VALUES (?, ?, ?, ?) ON CONFLICT (channel_id) DO UPDATE SET last_update_id = excluded.last_update_id, last_successful_poll_at = excluded.last_successful_poll_at, version = excluded.version`,
    [input.channelId, lastUpdateId, input.polledAt, (stored?.version ?? 0) + 1],
  );
};

const deliveryCommon = {
  channelId: MessagingChannelIdSchema,
  actionId: z.string().regex(/^act_[0-9a-f]{32}$/u),
  assignmentVersion: positiveVersion,
  createdAt: storedTime,
  updatedAt: storedTime,
  version: positiveVersion,
};

const retryableDeliveryFailure = z.enum(['rate_limited', 'unavailable', 'uncertain']);

const deliverySchema = z.discriminatedUnion('state', [
  z.object({
    ...deliveryCommon,
    state: z.literal('pending'),
    messageId: z.null(),
    lastFailure: retryableDeliveryFailure,
  }),
  z.object({
    ...deliveryCommon,
    state: z.literal('sent'),
    messageId: TelegramMessageIdSchema,
    lastFailure: retryableDeliveryFailure.nullable(),
    replacedMessageId: TelegramMessageIdSchema.nullable(),
    paused: z.boolean(),
  }),
  z.object({
    ...deliveryCommon,
    state: z.literal('failed'),
    messageId: TelegramMessageIdSchema.nullable(),
    lastFailure: z.literal('refused'),
  }),
]);

const deliveryColumns =
  'channel_id, action_id, assignment_version, state, message_id, last_failure, replaced_message_id, created_at, updated_at, version, paused';

const deliveryFromRow = (row: StoredRow) =>
  row.decode(
    'delivery',
    (row): MessagingDelivery =>
      parseStored('delivery', row.action_id, deliverySchema, {
        channelId: row.channel_id,
        actionId: row.action_id,
        assignmentVersion: row.assignment_version,
        state: row.state,
        messageId: row.message_id,
        lastFailure: row.last_failure,
        ...(row.state === 'sent'
          ? { replacedMessageId: row.replaced_message_id, paused: row.paused === 1 }
          : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        version: row.version,
      }),
  );

interface DeliveryKeyInput {
  readonly access: MessagingPersistenceAccess;
  readonly channelId: MessagingChannelId;
  readonly subject: MessagingDeliverySubject;
}

const deliveryKey = (input: DeliveryKeyInput): readonly unknown[] => [
  input.channelId,
  input.subject.actionId,
  input.subject.assignmentVersion,
];

export const readMessagingDelivery = (
  context: TransactionContext,
  input: DeliveryKeyInput,
): MessagingDelivery | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${deliveryColumns} FROM ${deliveriesTable} WHERE channel_id = ? AND action_id = ? AND assignment_version = ?`,
    deliveryKey(input),
  ).first;
  return row === undefined ? null : deliveryFromRow(row);
};

export const listMessagingDeliveries = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): readonly AttemptedRead<MessagingDelivery>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${deliveryColumns} FROM ${deliveriesTable} WHERE channel_id = ? ORDER BY created_at, action_id, assignment_version`,
      [input.channelId],
    )
    .each((row) => deliveryFromRow(row));

const writeDelivery = (
  context: TransactionContext,
  input: DeliveryKeyInput & {
    readonly current: MessagingDelivery | null;
    readonly state: MessagingDelivery['state'];
    readonly messageId: TelegramMessageId | null;
    readonly lastFailure: MessagingDeliveryFailure | null;
    readonly paused: boolean;
    readonly recordedAt: string;
  },
): void => {
  if (input.current === null) {
    input.access.execute(
      context,
      `INSERT INTO ${deliveriesTable} (${deliveryColumns}) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, ?)`,
      [
        ...deliveryKey(input),
        input.state,
        input.messageId,
        input.lastFailure,
        input.recordedAt,
        input.recordedAt,
        input.paused ? 1 : 0,
      ],
    );
    return;
  }
  input.access.execute(
    context,
    `UPDATE ${deliveriesTable} SET state = ?, message_id = ?, last_failure = ?, paused = ?, updated_at = ?, version = ? WHERE channel_id = ? AND action_id = ? AND assignment_version = ? AND version = ?`,
    [
      input.state,
      input.messageId,
      input.lastFailure,
      input.paused ? 1 : 0,
      input.recordedAt,
      input.current.version + 1,
      ...deliveryKey(input),
      input.current.version,
    ],
  );
};

export const recordMessagingDeliverySent = (
  context: TransactionContext,
  input: DeliveryKeyInput & {
    readonly messageId: TelegramMessageId;
    readonly paused: boolean;
    readonly recordedAt: string;
  },
): void => {
  const current = readMessagingDelivery(context, input);
  if (current !== null && current.state !== 'pending') return;
  writeDelivery(context, {
    ...input,
    current,
    state: 'sent',
    lastFailure: current?.lastFailure ?? null,
  });
};

export const recordMessagingDeliveryFailure = (
  context: TransactionContext,
  input: DeliveryKeyInput & {
    readonly failure: MessagingDeliveryFailure;
    readonly recordedAt: string;
  },
): void => {
  const current = readMessagingDelivery(context, input);
  if (current?.state === 'failed') return;
  const messageId = current?.state === 'sent' ? current.messageId : null;
  const state = input.failure === 'refused' ? 'failed' : messageId === null ? 'pending' : 'sent';
  writeDelivery(context, {
    ...input,
    current,
    state,
    messageId,
    lastFailure: input.failure,
    paused: state === 'sent' && current?.state === 'sent' && current.paused,
  });
};

export const compactMessagingDelivery = (
  context: TransactionContext,
  input: DeliveryKeyInput & { readonly version: number },
): void => {
  input.access.execute(
    context,
    `DELETE FROM ${deliveriesTable} WHERE channel_id = ? AND action_id = ? AND assignment_version = ? AND version = ?`,
    [...deliveryKey(input), input.version],
  );
};

export const recordMessagingDeliveryReplaced = (
  context: TransactionContext,
  input: DeliveryKeyInput & {
    readonly messageId: TelegramMessageId;
    readonly paused: boolean;
    readonly recordedAt: string;
  },
): void => {
  const current = readMessagingDelivery(context, input);
  if (current?.state !== 'sent') {
    recordMessagingDeliverySent(context, input);
    return;
  }
  input.access.execute(
    context,
    `UPDATE ${deliveriesTable} SET message_id = ?, replaced_message_id = ?, last_failure = NULL, paused = ?, updated_at = ?, version = ? WHERE channel_id = ? AND action_id = ? AND assignment_version = ? AND version = ?`,
    [
      input.messageId,
      current.messageId,
      input.paused ? 1 : 0,
      input.recordedAt,
      current.version + 1,
      ...deliveryKey(input),
      current.version,
    ],
  );
};

export const clearMessagingDeliveryReplaced = (
  context: TransactionContext,
  input: DeliveryKeyInput & { readonly recordedAt: string },
): void => {
  input.access.execute(
    context,
    `UPDATE ${deliveriesTable} SET replaced_message_id = NULL, updated_at = ?, version = version + 1 WHERE channel_id = ? AND action_id = ? AND assignment_version = ? AND replaced_message_id IS NOT NULL`,
    [input.recordedAt, ...deliveryKey(input)],
  );
};

const referenceColumns =
  'reference_id, reference_hash, channel_id, action_id, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, human_authority_epoch, runtime_instance_id, discontinuity_count, platform_user_id, chat_id, message_id, outcome, state, issued_at, expires_at';

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/u);

const referenceSchema = z.object({
  referenceId: MessagingReferenceIdSchema,
  referenceHash: sha256Hex,
  channelId: MessagingChannelIdSchema,
  actionId: z.string().regex(/^act_[0-9a-f]{32}$/u),
  actionVersion: positiveVersion,
  planDigest: sha256Hex,
  materialDigest: sha256Hex,
  assignmentVersion: positiveVersion,
  decisionEpoch: positiveVersion,
  humanId: HumanIdSchema,
  humanAuthorityEpoch: positiveVersion,
  runtimeInstanceId: z.string().min(1),
  discontinuityCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  platformUserId: TelegramUserIdSchema,
  chatId: TelegramChatIdSchema,
  messageId: TelegramMessageIdSchema.nullable(),
  outcome: z.enum(MESSAGING_DECISION_OUTCOMES),
  state: z.enum(MESSAGING_REFERENCE_STATES),
  issuedAt: storedTime,
  expiresAt: storedTime,
});

export type MessagingReferenceRecord = Readonly<z.infer<typeof referenceSchema>>;

const referenceFromRow = (row: StoredRow) =>
  row.decode(
    'button',
    (row): MessagingReferenceRecord =>
      parseStored('reference', row.reference_id, referenceSchema, {
        referenceId: row.reference_id,
        referenceHash: row.reference_hash,
        channelId: row.channel_id,
        actionId: row.action_id,
        actionVersion: row.action_version,
        planDigest: row.plan_digest,
        materialDigest: row.material_digest,
        assignmentVersion: row.assignment_version,
        decisionEpoch: row.decision_epoch,
        humanId: row.human_id,
        humanAuthorityEpoch: row.human_authority_epoch,
        runtimeInstanceId: row.runtime_instance_id,
        discontinuityCount: row.discontinuity_count,
        platformUserId: row.platform_user_id,
        chatId: row.chat_id,
        messageId: row.message_id,
        outcome: row.outcome,
        state: row.state,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
      }),
  );

export const issueMessagingReference = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly record: Omit<MessagingReferenceRecord, 'messageId' | 'state'>;
  },
): void => {
  const record = input.record;
  input.access.execute(
    context,
    `INSERT INTO ${referencesTable} (${referenceColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', ?, ?)`,
    [
      record.referenceId,
      record.referenceHash,
      record.channelId,
      record.actionId,
      record.actionVersion,
      record.planDigest,
      record.materialDigest,
      record.assignmentVersion,
      record.decisionEpoch,
      record.humanId,
      record.humanAuthorityEpoch,
      record.runtimeInstanceId,
      record.discontinuityCount,
      record.platformUserId,
      record.chatId,
      record.outcome,
      record.issuedAt,
      record.expiresAt,
    ],
  );
};

export const bindMessagingReferences = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly referenceIds: readonly MessagingReferenceId[];
    readonly messageId: TelegramMessageId;
  },
): void => {
  for (const referenceId of input.referenceIds) {
    input.access.execute(
      context,
      `UPDATE ${referencesTable} SET message_id = ? WHERE reference_id = ? AND state = 'pending' AND message_id IS NULL`,
      [input.messageId, referenceId],
    );
  }
};

export const readMessagingReferenceByHash = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly referenceHash: string },
): MessagingReferenceRecord | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${referenceColumns} FROM ${referencesTable} WHERE reference_hash = ?`,
    [input.referenceHash],
  ).first;
  return row === undefined ? null : referenceFromRow(row);
};

export const listPendingMessagingReferences = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly channelId: MessagingChannelId },
): readonly AttemptedRead<MessagingReferenceRecord>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${referenceColumns} FROM ${referencesTable} WHERE channel_id = ? AND state = 'pending' ORDER BY issued_at, reference_id`,
      [input.channelId],
    )
    .each((row) => referenceFromRow(row));

export const listMessagingReferencesOnMessage = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly messageId: TelegramMessageId;
  },
): readonly AttemptedRead<MessagingReferenceRecord>[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${referenceColumns} FROM ${referencesTable} WHERE channel_id = ? AND message_id = ? ORDER BY issued_at, reference_id`,
      [input.channelId, input.messageId],
    )
    .each((row) => referenceFromRow(row));

export const consumeMessagingReference = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly referenceId: MessagingReferenceId;
    readonly recordedAt: string;
  },
): void => {
  input.access.execute(
    context,
    `UPDATE ${referencesTable} SET state = 'consumed', resolved_at = ? WHERE reference_id = ? AND state = 'pending'`,
    [input.recordedAt, input.referenceId],
  );
};

export const retirePendingMessagingReferences = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly messageId?: TelegramMessageId;
    readonly recordedAt: string;
  },
): void => {
  const { messageId = null } = input;
  input.access.execute(
    context,
    `UPDATE ${referencesTable} SET state = 'retired', resolved_at = ? WHERE channel_id = ? AND state = 'pending' AND (? IS NULL OR message_id = ?)`,
    [input.recordedAt, input.channelId, messageId, messageId],
  );
};

export const retireMessagingReferencesUnless = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly recordedAt: string;
    readonly keeps: (reference: MessagingReferenceRecord) => boolean;
  },
): void => {
  const kept = listPendingMessagingReferences(context, input).flatMap((reference) =>
    reference.kind === 'read' && input.keeps(reference.fact) ? [reference.fact.referenceId] : [],
  );
  input.access.execute(
    context,
    `UPDATE ${referencesTable} SET state = 'retired', resolved_at = ? WHERE channel_id = ? AND state = 'pending' AND reference_id NOT IN (SELECT value FROM json_each(?))`,
    [input.recordedAt, input.channelId, JSON.stringify(kept)],
  );
};

export const retireMessagingReferences = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly referenceIds: readonly MessagingReferenceId[];
    readonly recordedAt: string;
  },
): void => {
  for (const referenceId of input.referenceIds) {
    input.access.execute(
      context,
      `UPDATE ${referencesTable} SET state = 'retired', resolved_at = ? WHERE reference_id = ? AND state = 'pending'`,
      [input.recordedAt, referenceId],
    );
  }
};

export const hasExpiredMessagingReferences = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly expiredBy: string },
): boolean =>
  input.access.queryRows(
    context,
    `SELECT 1 AS expired FROM ${referencesTable} WHERE expires_at <= ? LIMIT 1`,
    [input.expiredBy],
  ).length > 0;

export const compactMessagingReferences = (
  context: TransactionContext,
  input: { readonly access: MessagingPersistenceAccess; readonly expiredBy: string },
): void => {
  input.access.execute(context, `DELETE FROM ${referencesTable} WHERE expires_at <= ?`, [
    input.expiredBy,
  ]);
};

export const incrementMessagingRefusedTaps = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly reason: MessagingRefusedTapReason;
    readonly minuteStartedAt: string;
  },
): void => {
  input.access.execute(
    context,
    `INSERT INTO ${refusedTapsTable} (channel_id, reason, minute_started_at, count) VALUES (?, ?, ?, 1) ON CONFLICT (channel_id, reason, minute_started_at) DO UPDATE SET count = count + 1`,
    [input.channelId, input.reason, input.minuteStartedAt],
  );
};

const refusedTapCountSchema = z.object({
  reason: z.enum(MESSAGING_REFUSED_TAP_REASONS),
  minuteStartedAt: storedTime,
  count: positiveVersion,
});

export type MessagingRefusedTapCount = Readonly<z.infer<typeof refusedTapCountSchema>>;

const refusedTapsFromRow = (row: StoredRow) =>
  row.decode('count', (row) =>
    parseStored('refused_tap', row.channel_id, refusedTapCountSchema, {
      reason: row.reason,
      minuteStartedAt: row.minute_started_at,
      count: row.count,
    }),
  );

export const takeClosedMessagingRefusedTaps = (
  context: TransactionContext,
  input: {
    readonly access: MessagingPersistenceAccess;
    readonly channelId: MessagingChannelId;
    readonly openMinuteStartedAt: string;
  },
): readonly MessagingRefusedTapCount[] => {
  const closed = input.access
    .queryRows(
      context,
      `SELECT channel_id, reason, minute_started_at, count FROM ${refusedTapsTable} WHERE channel_id = ? AND minute_started_at < ? ORDER BY minute_started_at, reason`,
      [input.channelId, input.openMinuteStartedAt],
    )
    .each((row) => refusedTapsFromRow(row))
    .flatMap((count) => (count.kind === 'read' ? [count.fact] : []));
  input.access.execute(
    context,
    `DELETE FROM ${refusedTapsTable} WHERE channel_id = ? AND minute_started_at < ?`,
    [input.channelId, input.openMinuteStartedAt],
  );
  return closed;
};
