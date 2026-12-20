import { Buffer } from 'node:buffer';
import { Effect } from 'effect';
import { z } from 'zod';
import { TERMINAL_CODE_ATTEMPTS, TerminalCodeSchema } from '../../contracts/paired-phone.js';
import { PAIRING_LINK_MAXIMUM_LENGTH } from '../../contracts/relay-wire.js';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
  type OperationRegistry,
  type RecordVersionWaitResult,
  requireGrantEvidence,
  NO_DISPATCHED_GRANT,
} from '../../contracts/assembly.js';
import {
  DurableRecordReferenceSchema,
  OperationIdSchema,
  RecordVersionSchema,
  VerifiedPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '../../contracts/domain-envelopes.js';
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  grantsReversedBy,
  reversedBy,
} from '../../contracts/operation-contract.js';
import { humanId, type HumanId } from '../../identity/index.js';
import {
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNEL_RECORD_TYPE,
  MESSAGING_CONFLICT_NEXT_STEP,
  MESSAGING_CONFLICT_REASONS,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_READ_SCOPE,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MessagingChannelIdSchema,
  MessagingReplaceRequestIdSchema,
  MessagingDecisionSettingsSchema,
  type MessagingDecisionSettingsOperation,
  MessagingDisplayNameSchema,
  MessagingStartCodeSchema,
  TelegramBotUsernameSchema,
  TelegramUserIdSchema,
  MAXIMUM_OPEN_PAIRED_PHONES,
  PairedPhoneNameSchema,
  RELAY_DEVICE_RENAME_OPERATION,
  RELAY_DEVICE_REVOKE_OPERATION,
  RELAY_DISABLE_OPERATION,
  RELAY_ENABLE_OPERATION,
  RELAY_ENDPOINT_KINDS,
  RELAY_PAIRING_CANCEL_OPERATION,
  RELAY_PAIRING_END_REASONS,
  RELAY_PAIRING_READ_OPERATION,
  RELAY_PAIRING_START_OPERATION,
  RELAY_STATUS_READ_OPERATION,
  RelayAdmissionSchema,
  RelayPairingIdSchema,
  RelayStatusViewSchema,
  RelayUrlSchema,
  RelayUrlTextSchema,
  type MessagingOperationPrograms,
  type RelayOperationPrograms,
} from './index.js';

export interface MessagingOperationComposition {
  readonly registry: OperationRegistry;
  readonly wait: (
    principal: unknown,
    record: { readonly recordType: string; readonly recordId: string },
    lastObservedVersion: { readonly value: number },
    durationMs: number,
  ) => Effect.Effect<{ readonly kind: 'unknown' } | RecordVersionWaitResult, Error>;
}

const waitMaximumDurationMs = 30_000;
const maximumChannels = 1 + MAXIMUM_OPEN_PAIRED_PHONES;
const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().min(1).max(64);
const channelId = MessagingChannelIdSchema;

const bareKinds = <const Kinds extends readonly [string, ...string[]]>(kinds: Kinds) =>
  z.object({ kind: z.enum(kinds) }).strict();

const accessFor = (
  operationId: string,
  options: {
    readonly secretInputFields?: readonly [string];
    readonly presence?: 'none' | 'fresh-human-presence';
  } = {},
) => ({
  audience: 'human' as const,
  principalClass: 'human-session' as const,
  requiredScopes: [] as string[],
  presence: options.presence ?? ('none' as const),
  disclosureProfile: `${operationId}.result`,
  sizeBounds: { inputBytes: 4_096, outputBytes: 16_384 },
  ...(options.secretInputFields === undefined
    ? {}
    : { secretInputFields: [...options.secretInputFields] }),
});

const statusReadAccess = (operationId: string) => ({
  ...accessFor(operationId),
  audience: 'any' as const,
  principalClass: 'verified' as const,
  requiredScopes: [MESSAGING_READ_SCOPE] as string[],
});

const immediateLifecycle = {
  recovery: { kind: 'not-applicable' as const },
  wait: { kind: 'not-applicable' as const },
  pagination: { kind: 'not-applicable' as const },
  freshness: { kind: 'not-applicable' as const },
  cancellationRequest: { kind: 'not-applicable' as const },
  stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
};

const contractBase = <Input, Output>(
  operationId: string,
  description: string,
  input: z.ZodType<Input>,
  output: z.ZodType<Output>,
) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.authority',
  contractVersion: 1,
  description,
  input,
  output,
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  lifecycle: immediateLifecycle,
});

export const messagingChannelConnectContract = {
  ...contractBase(
    MESSAGING_CHANNEL_CONNECT_OPERATION,
    'Check a Telegram bot token with Telegram, hold it in protected custody, and start a messaging channel that waits for its single-use start code',
    z.object({ botToken: z.string().min(1).max(512) }).strict(),
    z.union([
      z
        .object({
          kind: z.literal('started'),
          channelId,
          version: positiveInteger,
          botUsername: TelegramBotUsernameSchema,
          startCode: MessagingStartCodeSchema,
          startCodeExpiresAt: timestamp,
        })
        .strict(),
      bareKinds([
        'channel_exists',
        'token_rejected',
        'webhook_set',
        'telegram_unavailable',
        'custody_unavailable',
        'start_code_unavailable',
        'clock_uncertain',
      ]),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    started: 'succeeded' as const,
    channel_exists: 'refused' as const,
    token_rejected: 'refused' as const,
    webhook_set: 'refused' as const,
    telegram_unavailable: 'refused' as const,
    custody_unavailable: 'refused' as const,
    start_code_unavailable: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(
    reversedBy(MESSAGING_CHANNEL_CANCEL_OPERATION),
    reversedBy(MESSAGING_CHANNEL_DISCONNECT_OPERATION),
  ),
  access: accessFor(MESSAGING_CHANNEL_CONNECT_OPERATION, { secretInputFields: ['botToken'] }),
};

export const messagingChannelConfirmContract = {
  ...contractBase(
    MESSAGING_CHANNEL_CONFIRM_OPERATION,
    'Confirm the Telegram account that sent the start code and activate the messaging channel in mode notify',
    z.object({ channelId, platformUserId: TelegramUserIdSchema }).strict(),
    z.union([
      z.object({ kind: z.literal('confirmed'), channelId, version: positiveInteger }).strict(),
      bareKinds(['account_mismatch', 'not_awaiting_confirmation', 'unknown']),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    confirmed: 'succeeded' as const,
    account_mismatch: 'refused' as const,
    not_awaiting_confirmation: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(MESSAGING_CHANNEL_DISCONNECT_OPERATION)),
  access: accessFor(MESSAGING_CHANNEL_CONFIRM_OPERATION),
};

export const messagingChannelCancelContract = {
  ...contractBase(
    MESSAGING_CHANNEL_CANCEL_OPERATION,
    'End a pending messaging channel connect and delete its bot token from custody',
    z.object({ channelId }).strict(),
    z.union([
      z.object({ kind: z.literal('cancelled'), channelId, version: positiveInteger }).strict(),
      bareKinds(['not_pending', 'unknown']),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    cancelled: 'succeeded' as const,
    not_pending: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(MESSAGING_CHANNEL_CANCEL_OPERATION),
};

export const messagingChannelCredentialReplaceContract = {
  ...contractBase(
    MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
    "Replace an active messaging channel's bot token with a token for the same bot, hold it in protected custody, delete the previous token, and clear any conflict",
    z
      .object({
        channelId,
        botToken: z.string().min(1).max(512),
        replaceRequestId: MessagingReplaceRequestIdSchema,
      })
      .strict(),
    z.union([
      z
        .object({
          kind: z.literal('replaced'),
          channelId,
          version: positiveInteger,
          previousTokenRevoked: z.boolean(),
        })
        .strict(),
      bareKinds([
        'unknown',
        'not_active',
        'bot_mismatch',
        'token_rejected',
        'webhook_set',
        'telegram_unavailable',
        'custody_unavailable',
      ]),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    replaced: 'succeeded' as const,
    unknown: 'refused' as const,
    not_active: 'refused' as const,
    bot_mismatch: 'refused' as const,
    token_rejected: 'refused' as const,
    webhook_set: 'refused' as const,
    telegram_unavailable: 'refused' as const,
    custody_unavailable: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(MESSAGING_CHANNEL_DISCONNECT_OPERATION)),
  access: accessFor(MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION, {
    secretInputFields: ['botToken'],
  }),
};

export const messagingChannelDisconnectContract = {
  ...contractBase(
    MESSAGING_CHANNEL_DISCONNECT_OPERATION,
    'End an active messaging channel: retire its decision references, remove the buttons from its open messages, and delete its bot token from custody',
    z.object({ channelId }).strict(),
    z.union([
      z.object({ kind: z.literal('disconnected'), channelId, version: positiveInteger }).strict(),
      bareKinds(['not_active', 'unknown']),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    disconnected: 'succeeded' as const,
    not_active: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(MESSAGING_CHANNEL_DISCONNECT_OPERATION),
};

const conflictReason = z.enum(MESSAGING_CONFLICT_REASONS);

const telegramViewFields = {
  channelId,
  channelKind: z.literal('telegram'),
  version: positiveInteger,
  lastSuccessfulPollAt: timestamp.nullable(),
  decisionSettings: MessagingDecisionSettingsSchema.nullable(),
  pendingAccount: z
    .object({
      platformUserId: TelegramUserIdSchema,
      displayName: MessagingDisplayNameSchema,
    })
    .strict()
    .nullable(),
};

const pairedPhoneViewFields = {
  channelId,
  channelKind: z.literal('paired-phone'),
  version: positiveInteger,
  name: PairedPhoneNameSchema,
  createdAt: timestamp,
  lastContactAt: timestamp.nullable(),
  passkeyRegistered: z.boolean(),
  passkeyRegisteredAt: timestamp.nullable(),
};

export const messagingChannelsReadContract = {
  ...contractBase(
    MESSAGING_CHANNELS_READ_OPERATION,
    "Read the state, decision mode and approval cap of the human's open messaging channels: the Telegram channel with its last successful poll and conflict, and each paired phone with its name and last contact; or read the one channel that channelId names in any state with how it ended",
    z.object({ channelId: channelId.optional() }).strict(),
    z
      .object({
        kind: z.literal('channels'),
        channels: z
          .array(
            z.union([
              z.discriminatedUnion('state', [
                z
                  .object({
                    ...telegramViewFields,
                    state: z.enum(['awaiting_start', 'awaiting_confirmation']),
                  })
                  .strict(),
                z
                  .object({
                    ...telegramViewFields,
                    state: z.literal('active'),
                    credentialReplaceRequestId: MessagingReplaceRequestIdSchema.nullable(),
                    conflict: z.discriminatedUnion('kind', [
                      z.object({ kind: z.literal('none') }).strict(),
                      z
                        .object({
                          kind: z.literal('detected'),
                          reason: conflictReason,
                          detectedAt: timestamp,
                          nextStep: z.literal(MESSAGING_CONFLICT_NEXT_STEP),
                        })
                        .strict(),
                    ]),
                  })
                  .strict(),
                z
                  .object({
                    ...telegramViewFields,
                    state: z.literal('disconnected'),
                    end: z.discriminatedUnion('kind', [
                      z.object({ kind: z.literal('cancelled') }).strict(),
                      z.object({ kind: z.literal('disconnected') }).strict(),
                      z.object({ kind: z.literal('conflict'), reason: conflictReason }).strict(),
                    ]),
                  })
                  .strict(),
              ]),
              z.discriminatedUnion('state', [
                z
                  .object({
                    ...pairedPhoneViewFields,
                    state: z.literal('active'),
                    decisionSettings: MessagingDecisionSettingsSchema,
                  })
                  .strict(),
                z
                  .object({
                    ...pairedPhoneViewFields,
                    state: z.literal('disconnected'),
                    decisionSettings: z.null(),
                    end: z.object({ kind: z.literal('revoked') }).strict(),
                  })
                  .strict(),
              ]),
            ]),
          )
          .max(maximumChannels),
      })
      .strict(),
  ),
  resultOutcomes: outcomesByKind({ channels: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: statusReadAccess(MESSAGING_CHANNELS_READ_OPERATION),
};

const encodedSignature = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/u);

const decisionSettingsInput = z
  .object({
    channelId,
    expectedVersion: positiveInteger,
    settings: MessagingDecisionSettingsSchema,
    weaknessRevision: positiveInteger,
    challengeId: z.string().min(1).max(256),
    signature: encodedSignature,
  })
  .strict();

const decisionSettingsOutput = z.union([
  z.object({ kind: z.literal('changed'), channelId, version: positiveInteger }).strict(),
  bareKinds([
    'unknown',
    'not_active',
    'channel_changed',
    'weakness_revision_stale',
    'not_a_reduction',
    'authentication_required',
    'clock_uncertain',
  ]),
]);

export const messagingDecisionSettingsChangeContract = {
  ...contractBase(
    MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
    "Replace a messaging channel's decision mode and approval cap with a fresh signed challenge bound to the exact settings and the weakness statement revision",
    decisionSettingsInput,
    decisionSettingsOutput,
  ),
  resultOutcomes: outcomesByKind({
    changed: 'succeeded' as const,
    unknown: 'refused' as const,
    not_active: 'refused' as const,
    channel_changed: 'refused' as const,
    weakness_revision_stale: 'refused' as const,
    not_a_reduction: 'refused' as const,
    authentication_required: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'authority-change' as const },
  authorityEffect: grantsReversedBy(reversedBy(MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION)),
  access: accessFor(MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION, {
    presence: 'fresh-human-presence',
  }),
};

export const messagingDecisionSettingsReduceContract = {
  ...contractBase(
    MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
    "Lower a messaging channel's decision mode or approval cap with a fresh signed challenge bound to the exact settings and the weakness statement revision, refusing any settings that allow a decision the current settings do not",
    decisionSettingsInput,
    decisionSettingsOutput,
  ),
  resultOutcomes: outcomesByKind({
    changed: 'succeeded' as const,
    unknown: 'refused' as const,
    not_active: 'refused' as const,
    channel_changed: 'refused' as const,
    weakness_revision_stale: 'refused' as const,
    not_a_reduction: 'refused' as const,
    authentication_required: 'refused' as const,
    clock_uncertain: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION, {
    presence: 'fresh-human-presence',
  }),
};

const relayEndpoint = z
  .object({ kind: z.enum(RELAY_ENDPOINT_KINDS), url: RelayUrlTextSchema })
  .strict();
const pairingId = RelayPairingIdSchema;

export const relayEnableContract = {
  ...contractBase(
    RELAY_ENABLE_OPERATION,
    'Turn the relay on at the wss: address of a user-operated relay or at the Stendar-operated relay, holding an optional shared secret or admission token in protected custody, so that the daemon may open outbound connections to that relay for paired phones',
    z
      .object({
        relay: z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('user-operated'), url: RelayUrlTextSchema }).strict(),
          z.object({ kind: z.literal('stendar-operated') }).strict(),
        ]),
        admission: RelayAdmissionSchema.optional(),
      })
      .strict(),
    z.union([
      z.object({ kind: z.literal('enabled'), relay: relayEndpoint }).strict(),
      bareKinds(['custody_unavailable', 'relay_url_invalid']),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    enabled: 'succeeded' as const,
    custody_unavailable: 'refused' as const,
    relay_url_invalid: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(reversedBy(RELAY_DISABLE_OPERATION)),
  access: accessFor(RELAY_ENABLE_OPERATION, { secretInputFields: ['admission'] }),
};

export const relayDisableContract = {
  ...contractBase(
    RELAY_DISABLE_OPERATION,
    'Turn the relay off: close every relay connection, end any open pairing, and delete the relay admission secret from custody, keeping the paired phone records',
    z.object({}).strict(),
    bareKinds(['disabled', 'already_disabled']),
  ),
  resultOutcomes: outcomesByKind({
    disabled: 'succeeded' as const,
    already_disabled: 'succeeded' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(RELAY_DISABLE_OPERATION),
};

export const relayStatusReadContract = {
  ...contractBase(
    RELAY_STATUS_READ_OPERATION,
    "Read whether the relay is on, its address, whether the daemon's relay connections are up, and each of the human's paired phones with its last contact",
    z.object({}).strict(),
    RelayStatusViewSchema,
  ),
  resultOutcomes: outcomesByKind({ status: 'succeeded' as const }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: statusReadAccess(RELAY_STATUS_READ_OPERATION),
};

export const messagingStatusScopeSources = [
  messagingChannelsReadContract,
  relayStatusReadContract,
] as const;

export const relayPairingStartContract = {
  ...contractBase(
    RELAY_PAIRING_START_OPERATION,
    'Open a single-use pairing for one named phone that ends after ten minutes, and return the link that carries the relay address, the one-time pairing mailbox tokens, the daemon public key, and the one-time pairing secret. Once the phone completes the pairing handshake, the pairing shows a six-digit terminal code. Stendar stores the phone as a paired-phone messaging channel in mode notify only after the phone sends that code over the encrypted channel, and ends the pairing after three wrong codes',
    z.object({ name: PairedPhoneNameSchema }).strict(),
    z.union([
      z
        .object({
          kind: z.literal('started'),
          pairingId,
          link: z.url().max(PAIRING_LINK_MAXIMUM_LENGTH),
          expiresAt: timestamp,
        })
        .strict(),
      bareKinds(['relay_disabled', 'too_many_phones', 'custody_unavailable']),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    started: 'succeeded' as const,
    relay_disabled: 'refused' as const,
    too_many_phones: 'refused' as const,
    custody_unavailable: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: grantsReversedBy(
    reversedBy(RELAY_PAIRING_CANCEL_OPERATION),
    reversedBy(RELAY_DEVICE_REVOKE_OPERATION),
  ),
  access: accessFor(RELAY_PAIRING_START_OPERATION),
};

export const relayPairingReadContract = {
  ...contractBase(
    RELAY_PAIRING_READ_OPERATION,
    'Read an open pairing: waiting for the phone, awaiting the six-digit terminal code that the person types on the phone, paired, or ended',
    z.object({ pairingId }).strict(),
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('waiting'), pairingId, expiresAt: timestamp }).strict(),
      z.object({ kind: z.literal('finishing'), pairingId, expiresAt: timestamp }).strict(),
      z
        .object({
          kind: z.literal('awaiting_code'),
          pairingId,
          expiresAt: timestamp,
          code: TerminalCodeSchema,
          attemptsLeft: z.number().int().min(1).max(TERMINAL_CODE_ATTEMPTS),
        })
        .strict(),
      z.object({ kind: z.literal('paired'), pairingId, channelId }).strict(),
      z
        .object({ kind: z.literal('ended'), pairingId, reason: z.enum(RELAY_PAIRING_END_REASONS) })
        .strict(),
      z.object({ kind: z.literal('unknown') }).strict(),
    ]),
  ),
  resultOutcomes: outcomesByKind({
    waiting: 'succeeded' as const,
    finishing: 'succeeded' as const,
    awaiting_code: 'succeeded' as const,
    paired: 'succeeded' as const,
    ended: 'succeeded' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'read' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(RELAY_PAIRING_READ_OPERATION),
};

export const relayPairingCancelContract = {
  ...contractBase(
    RELAY_PAIRING_CANCEL_OPERATION,
    'End an open pairing and close its pairing mailbox, so that its code no longer works',
    z.object({ pairingId }).strict(),
    bareKinds(['cancelled', 'not_open', 'unknown']),
  ),
  resultOutcomes: outcomesByKind({
    cancelled: 'succeeded' as const,
    not_open: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(RELAY_PAIRING_CANCEL_OPERATION),
};

const deviceChangeOutput = z.union([
  z.object({ kind: z.literal('changed'), channelId, version: positiveInteger }).strict(),
  bareKinds(['not_active', 'unknown']),
]);

export const relayDeviceRenameContract = {
  ...contractBase(
    RELAY_DEVICE_RENAME_OPERATION,
    "Rename one of the human's paired phones",
    z.object({ channelId, name: PairedPhoneNameSchema }).strict(),
    deviceChangeOutput,
  ),
  resultOutcomes: outcomesByKind({
    changed: 'succeeded' as const,
    not_active: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: accessFor(RELAY_DEVICE_RENAME_OPERATION),
};

export const relayDeviceRevokeContract = {
  ...contractBase(
    RELAY_DEVICE_REVOKE_OPERATION,
    "Revoke one of the human's paired phones at once: close its relay connection and delete its relay token from custody, keeping the record of the phone",
    z.object({ channelId }).strict(),
    deviceChangeOutput,
  ),
  resultOutcomes: outcomesByKind({
    changed: 'succeeded' as const,
    not_active: 'refused' as const,
    unknown: 'refused' as const,
  }),
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'reduces' as const },
  access: accessFor(RELAY_DEVICE_REVOKE_OPERATION),
};

const humanSessionCaller = (
  context: unknown,
): { readonly humanId: HumanId; readonly sessionId: string } => {
  const caller = VerifiedPrincipalContextSchema.parse(context);
  if (caller.kind !== 'human-session') {
    throw new TypeError('a messaging channel operation requires a human session');
  }
  return { humanId: humanId(caller.humanId), sessionId: caller.sessionId };
};

const humanCaller = (context: unknown): HumanId => humanSessionCaller(context).humanId;

export interface StatusReaders {
  readonly decidingHumanOf: (principal: NonHumanCredentialPrincipalContext) => Promise<HumanId>;
}

const statusReader = async (context: unknown, readers: StatusReaders): Promise<HumanId> => {
  const caller = VerifiedPrincipalContextSchema.parse(context);
  return caller.kind === 'human-session'
    ? humanId(caller.humanId)
    : readers.decidingHumanOf(caller);
};

const createMessagingOperations = (
  programs: MessagingOperationPrograms,
  readers: StatusReaders,
) => [
  defineOperation({
    contract: messagingChannelConnectContract,
    handler: async (input, context, grant) =>
      Effect.runPromise(
        programs.connect({
          grant: requireGrantEvidence(grant),
          humanId: humanCaller(context),
          botToken: input.botToken,
        }),
      ),
  }),
  defineOperation({
    contract: messagingChannelConfirmContract,
    handler: async (input, context, grant) =>
      Effect.runPromise(
        programs.confirm({
          grant: requireGrantEvidence(grant),
          humanId: humanCaller(context),
          channelId: input.channelId,
          platformUserId: input.platformUserId,
        }),
      ),
  }),
  defineOperation({
    contract: messagingChannelCancelContract,
    handler: async (input, context) =>
      Effect.runPromise(
        programs.cancel({
          humanId: humanCaller(context),
          channelId: input.channelId,
        }),
      ),
  }),
  defineOperation({
    contract: messagingChannelCredentialReplaceContract,
    handler: async (input, context, grant) =>
      Effect.runPromise(
        programs.replaceCredential({
          grant: requireGrantEvidence(grant),
          humanId: humanCaller(context),
          channelId: input.channelId,
          botToken: input.botToken,
          replaceRequestId: input.replaceRequestId,
        }),
      ),
  }),
  defineOperation({
    contract: messagingChannelDisconnectContract,
    handler: async (input, context) =>
      Effect.runPromise(
        programs.disconnect({ humanId: humanCaller(context), channelId: input.channelId }),
      ),
  }),
  ...(
    [
      [messagingDecisionSettingsChangeContract, MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION],
      [messagingDecisionSettingsReduceContract, MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION],
    ] as const
  ).map(
    ([contract, operation]: readonly [
      (
        | typeof messagingDecisionSettingsChangeContract
        | typeof messagingDecisionSettingsReduceContract
      ),
      MessagingDecisionSettingsOperation,
    ]) =>
      defineOperation({
        contract,
        handler: async (input, context, grant) =>
          Effect.runPromise(
            programs.changeDecisionSettings({
              grant:
                operation === MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION
                  ? requireGrantEvidence(grant)
                  : NO_DISPATCHED_GRANT,
              ...humanSessionCaller(context),
              operation,
              channelId: input.channelId,
              expectedVersion: input.expectedVersion,
              settings: input.settings,
              weaknessRevision: input.weaknessRevision,
              challengeId: input.challengeId,
              signature: new Uint8Array(Buffer.from(input.signature, 'base64url')),
            }),
          ),
      }),
  ),
  defineOperation({
    contract: messagingChannelsReadContract,
    handler: async (input, context) => ({
      kind: 'channels' as const,
      channels: [
        ...(await Effect.runPromise(
          programs.read({
            humanId: await statusReader(context, readers),
            ...(input.channelId === undefined ? {} : { channelId: input.channelId }),
          }),
        )),
      ],
    }),
  }),
];

export const makeMessagingOperationComposition = (
  programs: MessagingOperationPrograms,
  readers: StatusReaders,
): MessagingOperationComposition => {
  const operations = createMessagingOperations(programs, readers);
  const registry = makeOperationRegistry(operations, {
    mintCatalogRevision: () => 'catalog_messaging-operations',
  });
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles: Object.fromEntries(
      operations.map((operation) => [
        operation.contract.access.disclosureProfile,
        (output: unknown) => output,
      ]),
    ),
    waitPollIntervalMs: 50,
  });
  const wait: MessagingOperationComposition['wait'] = (
    principal,
    record,
    lastObservedVersion,
    durationMs,
  ) =>
    Effect.gen(function* () {
      const caller = VerifiedPrincipalContextSchema.safeParse(principal);
      const recordId = MessagingChannelIdSchema.safeParse(record.recordId);
      if (
        !caller.success ||
        caller.data.kind !== 'human-session' ||
        record.recordType !== MESSAGING_CHANNEL_RECORD_TYPE ||
        !recordId.success ||
        !Number.isSafeInteger(durationMs) ||
        durationMs < 1
      ) {
        return { kind: 'unknown' as const };
      }
      const observed = yield* programs.observeChannelVersion({ channelId: recordId.data });
      if (observed === null || observed.humanId !== humanId(caller.data.humanId)) {
        return { kind: 'unknown' as const };
      }
      const parsedRecord = DurableRecordReferenceSchema.safeParse({
        revision: 'durable-record-reference.v1',
        kind: 'durable-record-reference',
        recordType: record.recordType,
        recordId: record.recordId,
      });
      const parsedVersion = RecordVersionSchema.safeParse({
        revision: 'record-version.v1',
        kind: 'record-version',
        value: lastObservedVersion.value,
      });
      if (!parsedRecord.success || !parsedVersion.success) return { kind: 'unknown' as const };
      return yield* dispatcher.waitForRecordVersion({
        record: parsedRecord.data,
        lastObservedVersion: parsedVersion.data,
        durationMs: Math.min(durationMs, waitMaximumDurationMs),
        observe: Effect.map(
          programs.observeChannelVersion({ channelId: recordId.data }),
          (current) => current?.version ?? 0,
        ),
      });
    });
  return { registry, wait };
};

const run = <A, E>(program: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(program);

const createRelayOperations = (programs: RelayOperationPrograms, readers: StatusReaders) => [
  defineOperation({
    contract: relayEnableContract,
    handler: async (input, context, grant) => {
      const humanId = humanCaller(context);
      const evidence = requireGrantEvidence(grant);
      if (input.relay.kind === 'stendar-operated') {
        return run(
          programs.enable({
            grant: evidence,
            humanId,
            relay: input.relay,
            admission: input.admission ?? null,
          }),
        );
      }
      const url = RelayUrlSchema.safeParse(input.relay.url);
      return url.success
        ? run(
            programs.enable({
              grant: evidence,
              humanId,
              relay: { kind: 'user-operated', url: url.data },
              admission: input.admission ?? null,
            }),
          )
        : { kind: 'relay_url_invalid' as const };
    },
  }),
  defineOperation({
    contract: relayDisableContract,
    handler: async (_input, context) => run(programs.disable({ humanId: humanCaller(context) })),
  }),
  defineOperation({
    contract: relayStatusReadContract,
    handler: async (_input, context) => {
      const status = await run(programs.status({ humanId: await statusReader(context, readers) }));
      return { ...status, phones: [...status.phones] };
    },
  }),
  defineOperation({
    contract: relayPairingStartContract,
    handler: async (input, context, grant) =>
      run(
        programs.startPairing({
          grant: requireGrantEvidence(grant),
          humanId: humanCaller(context),
          name: input.name,
        }),
      ),
  }),
  defineOperation({
    contract: relayPairingReadContract,
    handler: async (input, context) =>
      run(programs.readPairing({ humanId: humanCaller(context), pairingId: input.pairingId })),
  }),
  defineOperation({
    contract: relayPairingCancelContract,
    handler: async (input, context) =>
      run(programs.cancelPairing({ humanId: humanCaller(context), pairingId: input.pairingId })),
  }),
  defineOperation({
    contract: relayDeviceRenameContract,
    handler: async (input, context) =>
      run(
        programs.renameDevice({
          humanId: humanCaller(context),
          channelId: input.channelId,
          name: input.name,
        }),
      ),
  }),
  defineOperation({
    contract: relayDeviceRevokeContract,
    handler: async (input, context) =>
      run(programs.revokeDevice({ humanId: humanCaller(context), channelId: input.channelId })),
  }),
];

export const makeRelayOperationRegistry = (
  programs: RelayOperationPrograms,
  readers: StatusReaders,
): OperationRegistry =>
  makeOperationRegistry(createRelayOperations(programs, readers), {
    mintCatalogRevision: () => 'catalog_relay-operations',
  });
