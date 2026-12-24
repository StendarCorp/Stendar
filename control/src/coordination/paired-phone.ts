import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { Effect } from 'effect';
import {
  listActiveProposalAssignmentsForHuman,
  listRecentProposalDecisionsForHuman,
  readLatestProposalAssignment,
} from '../authority/proposals/assembly.js';
import { DecisionMaterialSchema, type DecisionMaterial } from '../authority/proposals/index.js';
import type { AuditRecordInput } from '../audit/index.js';
import {
  PAIRED_PHONE_LIST_LIMIT,
  type OpenedProposal,
  type PhoneDecisionOutcomes,
  type PhonePushSubscription,
  type RecentDecision,
  type WaitingProposalSummary,
} from '../contracts/paired-phone.js';
import {
  MESSAGING_AUDIT_EVENTS,
  countOpenPairedPhones,
  createPairedPhoneChannel,
  listOpenPairedPhones,
  listReferencedRelayCredentialHandles,
  listUnfinishedRelaySecretEffects,
  markRelaySecretEffectAbandoned,
  markRelaySecretEffectApplied,
  markRelaySecretEffectRemoved,
  readPairedPhoneChannel,
  readRelaySecretEffect,
  readRelaySettings,
  recordPairedPhoneContact,
  recordPairedPhonePush,
  recordRelaySecretEffectIntent,
  renamePairedPhone,
  revokePairedPhone,
  writeRelaySettings,
  type RelaySecretEffectRecord,
} from '../authority/messaging/assembly.js';
import {
  MAXIMUM_OPEN_PAIRED_PHONES,
  MessagingChannelIdSchema,
  messagingDecisionOffer,
  messagingOfferOutcomes,
  MessagingSecretEffectIdSchema,
  RelayCredentialHandleSchema,
  type MessagingChannelId,
  type MessagingSecretEffectId,
  type PairedPhoneChannel,
  type PairedPhoneDeviceTokenHash,
  type PairedPhoneKey,
  type PairedPhoneName,
  type RelayAdmission,
  type RelayCredentialHandle,
  type RelayEndpoint,
  type RelaySettings,
  type StoredPhonePush,
} from '../authority/messaging/index.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../identity/index.js';
import {
  leaveSecretEffectForRecovery,
  secretEffectRecoveryStep,
  type ProductDatabaseResource,
  type RelayCredentialCustody,
  type ResourceUnavailable,
  type SecretEffectKind,
  type SecretEffectRecoveryStep,
  storageTransactionError,
  type StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';
import type { MessagingCoordinationAccess } from './messaging-channel.js';
import {
  openProposal,
  type AwaitingProposal,
  type ProposalReadDependencies,
} from './proposal-decision.js';
import {
  makeSingleOwnerGrantWrite,
  makeSingleOwnerWrite,
  type SingleOwnerWrite,
} from './owner-programs.js';

export interface PairedPhoneDependencies {
  readonly resource: ProductDatabaseResource;
  readonly access: MessagingCoordinationAccess & ProposalReadDependencies['access'];
  readonly clock: TrustedClockResource;
  readonly custody: RelayCredentialCustody;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export interface ActivePairedPhoneLink {
  readonly channelId: MessagingChannelId;
  readonly humanId: HumanId;
  readonly phoneKey: PairedPhoneKey;
  readonly deviceTokenHash: PairedPhoneDeviceTokenHash;
  readonly relayCredentialHandle: RelayCredentialHandle;
  readonly push: StoredPhonePush | null;
}

export interface PhoneNotifications {
  readonly enabled: boolean;
}

export type RelayEnableResult =
  | { readonly kind: 'enabled'; readonly endpoint: RelayEndpoint; readonly version: number }
  | { readonly kind: 'custody_unavailable' };

export type RelayDisableResult =
  | { readonly kind: 'disabled'; readonly version: number }
  | { readonly kind: 'already_disabled' };

export type PairedPhoneStoreResult =
  | { readonly kind: 'paired'; readonly channel: PairedPhoneChannel }
  | { readonly kind: 'too_many_phones' | 'custody_unavailable' };

export type PairedPhoneChangeResult =
  | { readonly kind: 'changed'; readonly channel: PairedPhoneChannel }
  | { readonly kind: 'not_active' | 'unknown' };

export type PhoneRead<A> =
  | { readonly kind: 'read'; readonly value: A }
  | { readonly kind: 'not-found' | 'relay-disabled' | 'unavailable' | 'emergency_stop' };

export interface ProposalsToNotify {
  readonly waiting: readonly Pick<WaitingProposalSummary, 'actionId' | 'assignedAt'>[];
  readonly unread: readonly { readonly actionId: string; readonly cause: unknown }[];
}

export interface PairedPhoneReadPort {
  readonly listWaitingProposals: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PhoneRead<readonly WaitingProposalSummary[]>, StorageTransactionError>;
  readonly readDecisionMaterial: (input: {
    readonly channelId: MessagingChannelId;
    readonly actionId: string;
  }) => Effect.Effect<PhoneRead<OpenedProposal>, StorageTransactionError>;
  readonly listRecentDecisions: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PhoneRead<readonly RecentDecision[]>, StorageTransactionError>;
  readonly readNotifications: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PhoneRead<PhoneNotifications>, StorageTransactionError>;
  readonly setNotifications: (input: {
    readonly channelId: MessagingChannelId;
    readonly push: PhonePushSubscription | null;
  }) => Effect.Effect<PhoneRead<PhoneNotifications>, StorageTransactionError>;
  readonly dropRefusedPush: (input: {
    readonly channelId: MessagingChannelId;
    readonly endpoint: string;
  }) => Effect.Effect<void, StorageTransactionError>;
}

export interface PairedPhonePrograms extends PairedPhoneReadPort {
  readonly listProposalsToNotify: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PhoneRead<ProposalsToNotify>, StorageTransactionError>;
  readonly readRelaySettings: () => Effect.Effect<RelaySettings, StorageTransactionError>;
  readonly readRelayAdmission: (
    settings: RelaySettings,
  ) => Effect.Effect<RelayAdmission, ResourceUnavailable>;
  readonly enableRelay: (input: {
    readonly humanId: HumanId;
    readonly endpoint: RelayEndpoint;
    readonly admission: string | null;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<RelayEnableResult, StorageTransactionError>;
  readonly disableRelay: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<RelayDisableResult, StorageTransactionError>;
  readonly recordPairingAudit: (
    input: {
      readonly humanId: HumanId;
      readonly pairingId: string;
      readonly expiresAt: string;
    } & (
      | { readonly event: 'started'; readonly grant: OperationGrantEvidence }
      | { readonly event: 'cancelled' | 'wrong_code' }
    ),
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly listOpenPhones: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<readonly PairedPhoneChannel[], StorageTransactionError>;
  readonly countOpenPhones: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<number, StorageTransactionError>;
  readonly storePairedPhone: (input: {
    readonly humanId: HumanId;
    readonly grant: OperationGrantEvidence;
    readonly name: PairedPhoneName;
    readonly phoneKey: PairedPhoneKey;
    readonly deviceTokenHash: PairedPhoneDeviceTokenHash;
    readonly runtimeToken: string;
  }) => Effect.Effect<PairedPhoneStoreResult, StorageTransactionError>;
  readonly renamePhone: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
    readonly name: PairedPhoneName;
  }) => Effect.Effect<PairedPhoneChangeResult, StorageTransactionError>;
  readonly revokePhone: (input: {
    readonly humanId: HumanId;
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<PairedPhoneChangeResult, StorageTransactionError>;
  readonly recordContact: (input: {
    readonly channelId: MessagingChannelId;
    readonly contactedAt: string;
  }) => Effect.Effect<void, StorageTransactionError>;
  readonly listActiveLinks: () => Effect.Effect<
    readonly ActivePairedPhoneLink[],
    StorageTransactionError
  >;
  readonly readActiveLink: (input: {
    readonly channelId: MessagingChannelId;
  }) => Effect.Effect<ActivePairedPhoneLink | null, StorageTransactionError>;
  readonly readRuntimeToken: (input: {
    readonly handle: RelayCredentialHandle;
  }) => Effect.Effect<string, ResourceUnavailable | StorageTransactionError>;
  readonly recoverAtStartup: () => Effect.Effect<
    RelayCredentialRecoveryReport,
    StorageTransactionError
  >;
}

export interface RelayCredentialRecoveryReport {
  readonly applied: number;
  readonly removed: number;
  readonly failed: number;
}

type RecoveryOutcome = 'applied' | 'removed' | 'failed' | 'skipped';

type AuditEvent = (typeof MESSAGING_AUDIT_EVENTS)[keyof typeof MESSAGING_AUDIT_EVENTS];

const removalFailureMessage = 'relay credential removal failed; startup recovery will retry it';

const pairingAuditEvents = {
  started: MESSAGING_AUDIT_EVENTS.pairingStarted,
  cancelled: MESSAGING_AUDIT_EVENTS.pairingCancelled,
  wrong_code: MESSAGING_AUDIT_EVENTS.pairingWrongCode,
} as const;

const removableBeforeDeletion = (record: RelaySecretEffectRecord): boolean =>
  (record.kind === 'import' && record.state === 'abandoned') ||
  (record.kind === 'delete' && record.state === 'intended');

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

const activeLink = (channel: PairedPhoneChannel): ActivePairedPhoneLink | null =>
  channel.status.state === 'active'
    ? {
        channelId: channel.channelId,
        humanId: channel.humanId,
        ...channel.status.link,
        push: channel.status.push,
      }
    : null;

export const makePairedPhonePrograms = (
  dependencies: PairedPhoneDependencies,
): PairedPhonePrograms => {
  const { resource, access, clock, custody } = dependencies;
  const randomBytes = dependencies.randomBytes ?? nodeRandomBytes;
  const runSingleOwnerWrite = makeSingleOwnerWrite({ resource, access, clock });
  const runSingleOwnerGrantWrite = makeSingleOwnerGrantWrite({ resource, access, clock });
  const hex = (): string => Buffer.from(randomBytes(16)).toString('hex');

  const audit = (
    appendAudit: (context: TransactionContext, record: AuditRecordInput) => void,
    context: TransactionContext,
    input: {
      readonly eventType: AuditEvent;
      readonly actorId: HumanId | null;
      readonly evidence: Readonly<Record<string, unknown>>;
      readonly recordedAt: string;
    },
  ): void => {
    appendAudit(context, {
      id: `aud_${hex()}`,
      recordedAt: input.recordedAt,
      scope: DEFAULT_WORKSPACE_ID,
      eventType: input.eventType,
      actorId: input.actorId,
      evidence: input.evidence,
    });
  };

  const phoneAudit = (
    appendAudit: (context: TransactionContext, record: AuditRecordInput) => void,
    context: TransactionContext,
    input: {
      readonly eventType: AuditEvent;
      readonly channel: PairedPhoneChannel;
      readonly recordedAt: string;
    },
  ): void => {
    audit(appendAudit, context, {
      eventType: input.eventType,
      actorId: input.channel.humanId,
      evidence: { channelId: input.channel.channelId, channelKind: input.channel.kind },
      recordedAt: input.recordedAt,
    });
  };

  const effectAudit = (
    appendAudit: AppendAudit,
    context: TransactionContext,
    input: {
      readonly eventType: AuditEvent;
      readonly record: RelaySecretEffectRecord;
      readonly actorId: HumanId | null;
      readonly recordedAt: string;
      readonly step?: SecretEffectRecoveryStep;
    },
  ): void => {
    audit(appendAudit, context, {
      eventType: input.eventType,
      actorId: input.actorId,
      evidence: {
        secretEffectId: input.record.secretEffectId,
        kind: input.record.kind,
        state: input.record.state,
        ...(input.step === undefined ? {} : { step: input.step }),
      },
      recordedAt: input.recordedAt,
    });
  };

  const recordIntent = (
    context: TransactionContext,
    support: { readonly recordedAt: string; readonly appendAudit: AppendAudit },
    input: {
      readonly kind: SecretEffectKind;
      readonly handle: RelayCredentialHandle;
      readonly channelId: MessagingChannelId | null;
      readonly actorId: HumanId;
    },
  ): RelaySecretEffectRecord => {
    const record = recordRelaySecretEffectIntent(context, {
      access,
      secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${hex()}`),
      kind: input.kind,
      credentialHandle: input.handle,
      channelId: input.channelId,
      recordedAt: support.recordedAt,
    });
    effectAudit(support.appendAudit, context, {
      eventType: MESSAGING_AUDIT_EVENTS.secretEffectIntended,
      record,
      actorId: input.actorId,
      recordedAt: support.recordedAt,
    });
    return record;
  };

  const markApplied = (
    context: TransactionContext,
    support: { readonly recordedAt: string; readonly appendAudit: AppendAudit },
    intent: RelaySecretEffectRecord,
  ): void => {
    markRelaySecretEffectApplied(context, {
      access,
      secretEffectId: intent.secretEffectId,
      recordedAt: support.recordedAt,
    });
  };

  const removeHandle = (
    secretEffectId: MessagingSecretEffectId,
  ): Effect.Effect<void, ResourceUnavailable | StorageTransactionError> =>
    Effect.gen(function* () {
      const record = yield* resource.read((context) =>
        Effect.sync(() => readRelaySecretEffect(context, { access, secretEffectId })),
      );
      if (record === null || !removableBeforeDeletion(record)) return;
      yield* custody.deleteHandle({ handle: record.credentialHandle });
      yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt, appendAudit }) => {
          const current = readRelaySecretEffect(context, { access, secretEffectId });
          if (current === null || current.state === 'removed') return;
          const removed = markRelaySecretEffectRemoved(context, {
            access,
            secretEffectId,
            recordedAt,
          });
          effectAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
            record: removed,
            actorId: null,
            recordedAt,
          });
        },
      });
    });

  const removeLater = (intent: RelaySecretEffectRecord): Effect.Effect<void> =>
    leaveSecretEffectForRecovery(removeHandle(intent.secretEffectId), {
      message: removalFailureMessage,
      annotations: { secretEffectId: intent.secretEffectId },
    });

  const abandonImport = (intent: RelaySecretEffectRecord, actorId: HumanId): Effect.Effect<void> =>
    leaveSecretEffectForRecovery(
      Effect.andThen(
        runSingleOwnerWrite({
          requireTrustedTime: false,
          write: (context, { recordedAt, appendAudit }) => {
            const current = readRelaySecretEffect(context, {
              access,
              secretEffectId: intent.secretEffectId,
            });
            if (current?.state !== 'intended') return;
            const abandoned = markRelaySecretEffectAbandoned(context, {
              access,
              secretEffectId: intent.secretEffectId,
              recordedAt,
            });
            effectAudit(appendAudit, context, {
              eventType: MESSAGING_AUDIT_EVENTS.secretEffectAbandoned,
              record: abandoned,
              actorId,
              recordedAt,
            });
          },
        }),
        removeHandle(intent.secretEffectId),
      ),
      {
        message: removalFailureMessage,
        annotations: { secretEffectId: intent.secretEffectId },
      },
    );

  const importCredential = (
    value: string,
    input: { readonly channelId: MessagingChannelId | null; readonly actorId: HumanId },
  ): Effect.Effect<RelaySecretEffectRecord | null, StorageTransactionError> =>
    Effect.gen(function* () {
      const handle = RelayCredentialHandleSchema.parse(`rcr_${hex()}`);
      const intent = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) =>
          recordIntent(context, support, { kind: 'import', handle, ...input }),
      });
      const imported = yield* custody
        .importBearer({ handle, value, destination: { kind: 'relay' } })
        .pipe(
          Effect.as(true),
          Effect.catchTags({
            ProtectedSecretAlreadyExists: () => Effect.succeed(false),
            ResourceUnavailable: () => Effect.succeed(false),
          }),
        );
      if (imported) return intent;
      yield* abandonImport(intent, input.actorId);
      return null;
    });

  const activePhone = (
    context: TransactionContext,
    channelId: MessagingChannelId,
  ): PairedPhoneChannel | null => {
    const channel = readPairedPhoneChannel(context, { access, channelId });
    return channel?.status.state === 'active' ? channel : null;
  };

  const readForPhone = <A>(
    channelId: MessagingChannelId,
    read: (context: TransactionContext, phone: PairedPhoneChannel) => PhoneRead<A>,
  ): Effect.Effect<PhoneRead<A>, StorageTransactionError> =>
    resource.read((context) =>
      Effect.sync((): PhoneRead<A> => {
        if (readRelaySettings(context, { access }).state !== 'enabled') {
          return { kind: 'relay-disabled' };
        }
        const phone = activePhone(context, channelId);
        return phone === null ? { kind: 'not-found' } : read(context, phone);
      }),
    );

  const materialOf = (
    material: unknown,
  ):
    | { readonly kind: 'material'; readonly material: DecisionMaterial }
    | { readonly kind: 'malformed' } => {
    const parsed = DecisionMaterialSchema.safeParse(material);
    return parsed.success ? { kind: 'material', material: parsed.data } : { kind: 'malformed' };
  };

  const waitingPage = (context: TransactionContext, phone: PairedPhoneChannel) =>
    listActiveProposalAssignmentsForHuman(context, {
      access,
      humanId: phone.humanId,
      cursor: null,
      limit: PAIRED_PHONE_LIST_LIMIT,
    });

  const viewed = (context: TransactionContext, phone: PairedPhoneChannel, actionId: string) =>
    openProposal(context, {
      dependencies,
      actionId,
      intent: 'view',
      assignee: phone.humanId,
      whenStopped: () => ({ kind: 'emergency_stop' as const }),
    });

  const offeredOutcomes = (
    phone: PairedPhoneChannel,
    { plan }: AwaitingProposal<'view'>,
  ): PhoneDecisionOutcomes =>
    phone.status.state === 'active'
      ? [
          ...messagingOfferOutcomes(
            messagingDecisionOffer({
              settings: phone.status.settings,
              worstCaseNotional: plan.effectFacts.worstCaseNotional,
              showsEveryTermsLine: true,
            }),
          ),
        ]
      : [];

  const pushServiceOf = (push: PhonePushSubscription): string => new URL(push.endpoint).hostname;

  const setNotifications: PairedPhonePrograms['setNotifications'] = ({ channelId, push }) =>
    runSingleOwnerWrite({
      requireTrustedTime: false,
      write: (context, { recordedAt, appendAudit }): PhoneRead<PhoneNotifications> => {
        if (readRelaySettings(context, { access }).state !== 'enabled') {
          return { kind: 'relay-disabled' };
        }
        const phone = activePhone(context, channelId);
        if (phone?.status.state !== 'active') return { kind: 'not-found' };
        const held = phone.status.push;
        if (
          held?.endpoint === push?.endpoint &&
          held?.p256dh === push?.p256dh &&
          held?.auth === push?.auth
        ) {
          return { kind: 'read', value: { enabled: push !== null } };
        }
        const changed = recordPairedPhonePush(context, {
          access,
          channel: phone,
          push,
          recordedAt,
        });
        audit(appendAudit, context, {
          eventType:
            push === null
              ? MESSAGING_AUDIT_EVENTS.phoneNotificationsOff
              : MESSAGING_AUDIT_EVENTS.phoneNotificationsOn,
          actorId: changed.humanId,
          evidence: {
            channelId: changed.channelId,
            channelKind: changed.kind,
            ...(push === null ? { reason: 'phone' } : { pushService: pushServiceOf(push) }),
          },
          recordedAt,
        });
        return { kind: 'read', value: { enabled: push !== null } };
      },
    });

  const dropRefusedPush: PairedPhonePrograms['dropRefusedPush'] = ({ channelId, endpoint }) =>
    runSingleOwnerWrite({
      requireTrustedTime: false,
      write: (context, { recordedAt, appendAudit }): void => {
        const phone = activePhone(context, channelId);
        if (phone?.status.state !== 'active' || phone.status.push?.endpoint !== endpoint) return;
        const changed = recordPairedPhonePush(context, {
          access,
          channel: phone,
          push: null,
          recordedAt,
        });
        audit(appendAudit, context, {
          eventType: MESSAGING_AUDIT_EVENTS.phoneNotificationsOff,
          actorId: null,
          evidence: {
            channelId: changed.channelId,
            channelKind: changed.kind,
            reason: 'push_service_refused',
          },
          recordedAt,
        });
      },
    });

  const enableRelay: PairedPhonePrograms['enableRelay'] = ({
    humanId,
    endpoint,
    admission,
    grant,
  }) =>
    Effect.gen(function* () {
      const intent =
        admission === null
          ? null
          : yield* importCredential(admission, { channelId: null, actorId: humanId });
      if (admission !== null && intent === null) {
        return { kind: 'custody_unavailable' as const };
      }
      const admissionHandle = intent?.credentialHandle ?? null;
      const committed = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: false,
        grant,
        write: (context, support) => {
          const { recordedAt, appendAudit } = support;
          const previous = readRelaySettings(context, { access });
          const settings = writeRelaySettings(context, {
            access,
            settings: { state: 'enabled', endpoint, admissionHandle },
            recordedAt,
          });
          if (intent !== null) markApplied(context, support, intent);
          audit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.relayEnabled,
            actorId: humanId,
            evidence: {
              relayKind: endpoint.kind,
              relayUrl: endpoint.url,
              admission: admissionHandle === null ? 'none' : 'held',
            },
            recordedAt,
          });
          const superseded = previous.state === 'enabled' ? previous.admissionHandle : null;
          return {
            version: settings.version,
            removal:
              superseded === null
                ? null
                : recordIntent(context, support, {
                    kind: 'delete',
                    handle: superseded,
                    channelId: null,
                    actorId: humanId,
                  }),
          };
        },
      }).pipe(
        Effect.tapError(() => (intent === null ? Effect.void : abandonImport(intent, humanId))),
      );
      if (committed.removal !== null) yield* removeLater(committed.removal);
      return { kind: 'enabled' as const, endpoint, version: committed.version };
    });

  const disableRelay: PairedPhonePrograms['disableRelay'] = ({ humanId }) =>
    Effect.gen(function* () {
      const committed = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const { recordedAt, appendAudit } = support;
          const previous = readRelaySettings(context, { access });
          if (previous.state === 'disabled') return null;
          const settings = writeRelaySettings(context, {
            access,
            settings: { state: 'disabled' },
            recordedAt,
          });
          audit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.relayDisabled,
            actorId: humanId,
            evidence: { relayKind: previous.endpoint.kind, relayUrl: previous.endpoint.url },
            recordedAt,
          });
          return {
            version: settings.version,
            removal:
              previous.admissionHandle === null
                ? null
                : recordIntent(context, support, {
                    kind: 'delete',
                    handle: previous.admissionHandle,
                    channelId: null,
                    actorId: humanId,
                  }),
          };
        },
      });
      if (committed === null) return { kind: 'already_disabled' as const };
      if (committed.removal !== null) yield* removeLater(committed.removal);
      return { kind: 'disabled' as const, version: committed.version };
    });

  const storePairedPhone: PairedPhonePrograms['storePairedPhone'] = (input) =>
    Effect.gen(function* () {
      const channelId = MessagingChannelIdSchema.parse(`mch_${hex()}`);
      const intent = yield* importCredential(input.runtimeToken, {
        channelId,
        actorId: input.humanId,
      });
      if (intent === null) return { kind: 'custody_unavailable' as const };
      const committed = yield* runSingleOwnerGrantWrite({
        requireTrustedTime: false,
        grant: input.grant,
        write: (context, support): PairedPhoneStoreResult => {
          const { recordedAt, appendAudit } = support;
          if (
            countOpenPairedPhones(context, { access, humanId: input.humanId }) >=
            MAXIMUM_OPEN_PAIRED_PHONES
          ) {
            return { kind: 'too_many_phones' };
          }
          const channel = createPairedPhoneChannel(context, {
            access,
            channelId,
            humanId: input.humanId,
            name: input.name,
            link: {
              phoneKey: input.phoneKey,
              deviceTokenHash: input.deviceTokenHash,
              relayCredentialHandle: intent.credentialHandle,
            },
            recordedAt,
          });
          markApplied(context, support, intent);
          phoneAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.phonePaired,
            channel,
            recordedAt,
          });
          return { kind: 'paired', channel };
        },
      }).pipe(Effect.tapError(() => abandonImport(intent, input.humanId)));
      if (committed.kind !== 'paired') yield* abandonImport(intent, input.humanId);
      return committed;
    });

  const changePhone = (
    channelId: MessagingChannelId,
    humanId: HumanId | null,
    change: (
      context: TransactionContext,
      channel: PairedPhoneChannel,
      recordedAt: string,
    ) => PairedPhoneChannel,
    eventType: AuditEvent,
  ) =>
    runSingleOwnerWrite({
      requireTrustedTime: false,
      write: (context, { recordedAt, appendAudit }): PairedPhoneChangeResult => {
        const channel = readPairedPhoneChannel(context, { access, channelId });
        if (channel === null || (humanId !== null && channel.humanId !== humanId)) {
          return { kind: 'unknown' };
        }
        if (channel.status.state !== 'active') return { kind: 'not_active' };
        const changed = change(context, channel, recordedAt);
        phoneAudit(appendAudit, context, { eventType, channel: changed, recordedAt });
        return { kind: 'changed', channel: changed };
      },
    });

  const revokePhone: PairedPhonePrograms['revokePhone'] = ({ humanId, channelId }) =>
    Effect.gen(function* () {
      const revoked = yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) => {
          const { recordedAt, appendAudit } = support;
          const result = revokePairedPhone(context, { access, channelId, humanId, recordedAt });
          if (result.kind !== 'revoked') return result;
          phoneAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.phoneRevoked,
            channel: result.channel,
            recordedAt,
          });
          return {
            ...result,
            removal: recordIntent(context, support, {
              kind: 'delete',
              handle: result.relayCredentialHandle,
              channelId,
              actorId: result.channel.humanId,
            }),
          };
        },
      });
      if (revoked.kind !== 'revoked') return { kind: revoked.kind };
      yield* removeLater(revoked.removal);
      return { kind: 'changed' as const, channel: revoked.channel };
    });

  const recoverRecord = (
    record: RelaySecretEffectRecord,
    handles: ReadonlyArray<string>,
  ): Effect.Effect<RecoveryOutcome, StorageTransactionError> =>
    Effect.gen(function* () {
      const step = yield* resource.read((context) =>
        Effect.sync(() =>
          secretEffectRecoveryStep({
            kind: record.kind,
            state: record.state,
            referencedByCommittedState: listReferencedRelayCredentialHandles(context, {
              access,
            }).has(record.credentialHandle),
            listedInCustody: handles.includes(record.credentialHandle),
          }),
        ),
      );
      if (step === 'none') return 'skipped' as const;
      if (step === 'delete_then_mark_removed') {
        yield* custody.deleteHandle({ handle: record.credentialHandle });
      }
      yield* runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt, appendAudit }) => {
          const input = { access, secretEffectId: record.secretEffectId, recordedAt };
          const moved =
            step === 'mark_applied'
              ? markRelaySecretEffectApplied(context, input)
              : markRelaySecretEffectRemoved(context, input);
          effectAudit(appendAudit, context, {
            eventType: MESSAGING_AUDIT_EVENTS.secretEffectRecovered,
            record: moved,
            actorId: null,
            recordedAt,
            step,
          });
        },
      });
      return step === 'mark_applied' ? ('applied' as const) : ('removed' as const);
    }).pipe(
      Effect.catchTag('ResourceUnavailable', () => Effect.succeed<RecoveryOutcome>('failed')),
    );

  const recoverAtStartup: PairedPhonePrograms['recoverAtStartup'] = () =>
    Effect.gen(function* () {
      const records = yield* resource.read((context) =>
        Effect.sync(() => listUnfinishedRelaySecretEffects(context, { access })),
      );
      if (records.length === 0) return { applied: 0, removed: 0, failed: 0 };
      const handles = yield* custody
        .listHandles()
        .pipe(Effect.catchTag('ResourceUnavailable', () => Effect.succeed(null)));
      if (handles === null) return { applied: 0, removed: 0, failed: records.length };
      return yield* Effect.reduce(
        records,
        (): RelayCredentialRecoveryReport => ({ applied: 0, removed: 0, failed: 0 }),
        (report, record) =>
          Effect.map(recoverRecord(record, handles), (outcome) =>
            outcome === 'skipped' ? report : { ...report, [outcome]: report[outcome] + 1 },
          ),
      );
    });

  return {
    readRelaySettings: () =>
      resource.read((context) => Effect.sync(() => readRelaySettings(context, { access }))),
    readRelayAdmission: (settings) =>
      settings.state === 'disabled' || settings.admissionHandle === null
        ? Effect.succeed({ kind: 'none' as const })
        : Effect.map(
            custody.readBearer({ handle: settings.admissionHandle }),
            (entry): RelayAdmission => ({ kind: 'held', value: entry.value }),
          ).pipe(
            Effect.catchTag('ProtectedSecretMissing', () =>
              Effect.succeed({ kind: 'missing' as const }),
            ),
          ),
    enableRelay,
    disableRelay,
    recordPairingAudit: (input) => {
      const write: SingleOwnerWrite<void> = (context, { recordedAt, appendAudit }) => {
        audit(appendAudit, context, {
          eventType: pairingAuditEvents[input.event],
          actorId: input.humanId,
          evidence: { pairingId: input.pairingId, expiresAt: input.expiresAt },
          recordedAt,
        });
      };
      return input.event === 'started'
        ? runSingleOwnerGrantWrite({ requireTrustedTime: false, grant: input.grant, write })
        : runSingleOwnerWrite({ requireTrustedTime: false, write });
    },
    listOpenPhones: ({ humanId }) =>
      resource.read((context) =>
        Effect.sync(() => listOpenPairedPhones(context, { access, humanId })),
      ),
    countOpenPhones: ({ humanId }) =>
      resource.read((context) =>
        Effect.sync(() => countOpenPairedPhones(context, { access, humanId })),
      ),
    storePairedPhone,
    renamePhone: ({ humanId, channelId, name }) =>
      changePhone(
        channelId,
        humanId,
        (context, channel, recordedAt) =>
          renamePairedPhone(context, { access, channel, name, recordedAt }),
        MESSAGING_AUDIT_EVENTS.phoneRenamed,
      ),
    revokePhone,
    recordContact: ({ channelId, contactedAt }) =>
      resource.write((context) =>
        Effect.sync(() => recordPairedPhoneContact(context, { access, channelId, contactedAt })),
      ),
    listActiveLinks: () =>
      resource.read((context) =>
        Effect.sync(() =>
          listOpenPairedPhones(context, { access }).flatMap((channel) => {
            const link = activeLink(channel);
            return link === null ? [] : [link];
          }),
        ),
      ),
    readActiveLink: ({ channelId }) =>
      resource.read((context) =>
        Effect.sync(() => {
          const channel = readPairedPhoneChannel(context, { access, channelId });
          return channel === null ? null : activeLink(channel);
        }),
      ),
    readRuntimeToken: ({ handle }) =>
      Effect.map(custody.readBearer({ handle }), (entry) => entry.value).pipe(
        Effect.catchTag('ProtectedSecretMissing', (missing) => Effect.die(missing)),
      ),
    recoverAtStartup,
    listProposalsToNotify: ({ channelId }) =>
      readForPhone(channelId, (context, phone) => {
        const page = waitingPage(context, phone);
        if (page.kind !== 'listed') return { kind: 'unavailable' };
        const proposals = page.proposals.map(({ actionId, assignedAt }) => ({
          actionId,
          assignedAt,
          opened: viewed(context, phone, actionId),
        }));
        return {
          kind: 'read',
          value: {
            waiting: proposals.filter(({ opened }) => opened.kind === 'awaiting'),
            unread: proposals.flatMap(({ actionId, opened }) =>
              opened.kind === 'unreadable' ? [{ actionId, cause: opened.cause }] : [],
            ),
          },
        };
      }),
    listWaitingProposals: ({ channelId }) =>
      readForPhone(channelId, (context, phone) => {
        const page = waitingPage(context, phone);
        if (page.kind !== 'listed') return { kind: 'unavailable' };
        const summaries: WaitingProposalSummary[] = [];
        for (const proposal of page.proposals) {
          const read = materialOf(proposal.material);
          if (read.kind === 'malformed') return { kind: 'unavailable' };
          const { material } = read;
          summaries.push({
            actionId: proposal.actionId,
            title: material.title,
            effectType: material.effectType,
            assignedAt: proposal.assignedAt,
            expiresAt: material.expiresAt,
          });
        }
        return { kind: 'read', value: summaries };
      }),
    readDecisionMaterial: ({ channelId, actionId }) =>
      readForPhone(channelId, (context, phone) => {
        const opened = viewed(context, phone, actionId);
        if (opened.kind === 'stopped') return opened.answer;
        if (opened.kind === 'unreadable') throw storageTransactionError(opened.cause);
        if (opened.kind !== 'awaiting') return { kind: 'not-found' };
        const read = materialOf(opened.proposal.assignment.material);
        return read.kind === 'material'
          ? {
              kind: 'read',
              value: {
                material: read.material,
                outcomes: offeredOutcomes(phone, opened.proposal),
              },
            }
          : { kind: 'unavailable' };
      }),
    readNotifications: ({ channelId }) =>
      readForPhone(
        channelId,
        (_context, phone): PhoneRead<PhoneNotifications> =>
          phone.status.state === 'active'
            ? { kind: 'read', value: { enabled: phone.status.push !== null } }
            : { kind: 'not-found' },
      ),
    setNotifications,
    dropRefusedPush,
    listRecentDecisions: ({ channelId }) =>
      readForPhone(channelId, (context, phone): PhoneRead<readonly RecentDecision[]> => {
        const decisions: RecentDecision[] = [];
        for (const decision of listRecentProposalDecisionsForHuman(context, {
          access,
          humanId: phone.humanId,
          limit: PAIRED_PHONE_LIST_LIMIT,
        })) {
          const latest = readLatestProposalAssignment(context, {
            access,
            actionId: decision.actionId,
          });
          const latestMaterial = latest === null ? null : materialOf(latest.material);
          if (latestMaterial?.kind === 'malformed') return { kind: 'unavailable' };
          decisions.push({
            actionId: decision.actionId,
            outcome: decision.outcome,
            decidedAt: decision.recordedAt,
            title: latestMaterial === null ? null : latestMaterial.material.title,
          });
        }
        return { kind: 'read', value: decisions };
      }),
  };
};
