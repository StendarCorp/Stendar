import { Effect } from 'effect';
import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import {
  readActionRow,
  readStoredPlan,
  type ActionsPersistenceAccess,
} from '../actions/assembly.js';
import type { ActionTerminalCause } from '../actions/index.js';
import {
  EmergencyStoredFactError,
  stopHolding,
  stopQuestion,
} from '../authority/emergency/assembly.js';
import {
  bindMessagingReferences,
  clearMessagingDeliveryReplaced,
  compactMessagingDelivery,
  readMessagingDelivery,
  compactMessagingReferences,
  hasExpiredMessagingReferences,
  issueMessagingReference,
  listMessagingDeliveries,
  listMessagingReferencesOnMessage,
  listOpenTelegramChannels,
  listPendingMessagingReferences,
  messagingChannelPolledRecently,
  readTelegramChannel,
  recordMessagingDeliveryFailure,
  recordMessagingDeliveryReplaced,
  recordMessagingDeliverySent,
  retireMessagingReferences,
  type MessagingPersistenceAccess,
  type MessagingReferenceRecord,
} from '../authority/messaging/assembly.js';
import {
  MessagingReferenceIdSchema,
  messagingChannelPaused,
  messagingDecisionOffer,
  messagingOfferOutcomes,
  mintMessagingDecisionReference,
  type MessagingDecisionSettings,
} from '../authority/messaging/index.js';
import type {
  MessagingChannelId,
  MessagingCredentialHandle,
  MessagingDecisionOffer,
  MessagingDecisionOutcome,
  MessagingDecisionReference,
  MessagingReferenceId,
  MessagingDeliveryFailure,
  MessagingDeliverySubject,
  MessagingProposalResult,
  TelegramChatId,
  TelegramMessageId,
} from '../authority/messaging/index.js';
import {
  PROPOSAL_ASSIGNMENT_LIST_MAXIMUM_LIMIT,
  listActiveProposalAssignmentsForHuman,
  readActiveProposalAssignment,
  readLatestProposalAssignment,
  readProposalDecision,
  type ListedProposalAssignment,
  type ProposalPersistenceAccess,
} from '../authority/proposals/assembly.js';
import {
  DecisionMaterialSchema,
  type DecisionMaterial,
  type ProposalDecisionOutcome,
} from '../authority/proposals/index.js';
import type { HumanId } from '../identity/index.js';
import { readTrustedClockDiscontinuityCount } from '../lifecycle/assembly.js';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
  TrustedClockResource,
} from '../resources/index.js';
import { asStorageError } from './execution-start.js';
import { financialNow } from './financial-support.js';
import { makeSingleOwnerWrite } from './owner-programs.js';

export type MessagingDeliveryAccess = MessagingPersistenceAccess &
  ProposalPersistenceAccess &
  ActionsPersistenceAccess;

export interface MessagingDeliveryDependencies {
  readonly resource: ProductDatabaseResource;
  readonly access: MessagingDeliveryAccess;
  readonly clock: TrustedClockResource;
  readonly runtimeInstanceId: string;
  readonly showsEveryTermsLine: (material: DecisionMaterial) => boolean;
  readonly randomBytes?: (size: number) => Uint8Array;
}

export interface MessagingDeliveryTarget {
  readonly channelId: MessagingChannelId;
  readonly chatId: TelegramChatId;
  readonly credentialHandle: MessagingCredentialHandle;
}

export type MessagingDeliveryWork =
  | {
      readonly kind: 'send';
      readonly target: MessagingDeliveryTarget;
      readonly subject: MessagingDeliverySubject;
      readonly material: DecisionMaterial;
      readonly offer: MessagingDecisionOffer;
      readonly replaces: TelegramMessageId | null;
    }
  | {
      readonly kind: 'replaced';
      readonly target: MessagingDeliveryTarget;
      readonly subject: MessagingDeliverySubject;
      readonly messageId: TelegramMessageId;
      readonly title: string;
    }
  | {
      readonly kind: 'edit';
      readonly target: MessagingDeliveryTarget;
      readonly subject: MessagingDeliverySubject;
      readonly messageId: TelegramMessageId;
      readonly title: string;
      readonly result: MessagingProposalResult;
    };

export type MessagingReferenceIssue =
  | {
      readonly kind: 'issued';
      readonly references: readonly {
        readonly outcome: MessagingDecisionOutcome;
        readonly referenceId: MessagingReferenceId;
        readonly reference: MessagingDecisionReference;
      }[];
    }
  | { readonly kind: 'stale' | 'clock_uncertain' };

export interface MessagingDeliveryRecordInput {
  readonly channelId: MessagingChannelId;
  readonly subject: MessagingDeliverySubject;
}

export interface MessagingDeliveryPrograms {
  readonly deliveryWork: () => Effect.Effect<
    readonly MessagingDeliveryWork[],
    StorageTransactionError
  >;
  readonly isStillAsked: (
    input: MessagingDeliveryRecordInput,
  ) => Effect.Effect<boolean, StorageTransactionError>;
  readonly issueReferences: (
    input: MessagingDeliveryRecordInput & {
      readonly outcomes: readonly MessagingDecisionOutcome[];
    },
  ) => Effect.Effect<MessagingReferenceIssue, StorageTransactionError>;
  readonly recordSent: (
    input: MessagingDeliveryRecordInput & {
      readonly messageId: TelegramMessageId;
      readonly referenceIds: readonly MessagingReferenceId[];
      readonly replaces: TelegramMessageId | null;
      readonly paused: boolean;
    },
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly recordReplacedEdited: (
    input: MessagingDeliveryRecordInput,
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly recordFailure: (
    input: MessagingDeliveryRecordInput & {
      readonly failure: MessagingDeliveryFailure;
      readonly credentialHandle?: MessagingCredentialHandle;
    },
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly recordEdited: (
    input: MessagingDeliveryRecordInput & { readonly messageId: TelegramMessageId },
  ) => Effect.Effect<void, StorageTransactionError>;
  readonly retireAfterDiscontinuity: () => Effect.Effect<void, StorageTransactionError>;
}

const decidedResults = {
  approved_once: 'approved',
  rejected: 'rejected',
  changes_requested: 'changes_requested',
} as const satisfies Record<ProposalDecisionOutcome, MessagingProposalResult>;

const cardDecidedResults = {
  ...decidedResults,
  approved_once: 'approved_in_agent_app',
  rejected: 'rejected_in_agent_app',
} as const satisfies Record<ProposalDecisionOutcome, MessagingProposalResult>;

const endedActionResults = {
  policy_denied: 'no_longer_waiting',
  emergency_stop: 'stopped',
  rejected: 'rejected',
  changes_requested: 'changes_requested',
  approval_expired: 'expired',
  requester_withdrawn: 'cancelled',
  cancellation_requested: 'cancelled',
  plan_expired: 'expired',
  plan_out_of_envelope: 'no_longer_waiting',
  provider_rejected: 'no_longer_waiting',
} as const satisfies Record<ActionTerminalCause, MessagingProposalResult>;

const subjectKey = (subject: MessagingDeliverySubject): string =>
  `${subject.actionId}#${String(subject.assignmentVersion)}`;

interface DeliveryPlan {
  readonly work: readonly MessagingDeliveryWork[];
  readonly compactable: readonly (MessagingDeliveryRecordInput & { readonly version: number })[];
  readonly retirable: readonly MessagingReferenceId[];
  readonly compactReferencesBy: string | null;
}

const planEndedBy = (plan: { readonly validUntil: string }, nowMilliseconds: number): boolean =>
  Date.parse(plan.validUntil) <= nowMilliseconds;

const sameOutcomes = (
  left: readonly MessagingDecisionOutcome[],
  right: readonly MessagingDecisionOutcome[],
): boolean => left.length === right.length && left.every((outcome) => right.includes(outcome));

export const makeMessagingDeliveryPrograms = (
  dependencies: MessagingDeliveryDependencies,
): MessagingDeliveryPrograms => {
  const { resource, access, clock, runtimeInstanceId, showsEveryTermsLine } = dependencies;
  const randomBytes = dependencies.randomBytes ?? nodeRandomBytes;
  const runSingleOwnerWrite = makeSingleOwnerWrite(dependencies);

  const activeAssignmentsOldestFirst = (
    context: TransactionContext,
    humanId: HumanId,
  ): readonly ListedProposalAssignment[] => {
    const newestFirst: ListedProposalAssignment[] = [];
    let cursor: string | null = null;
    do {
      const page = listActiveProposalAssignmentsForHuman(context, {
        access,
        humanId,
        cursor,
        limit: PROPOSAL_ASSIGNMENT_LIST_MAXIMUM_LIMIT,
      });
      if (page.kind !== 'listed') {
        throw new TypeError('the active proposal assignment listing refused its own cursor');
      }
      newestFirst.push(...page.proposals);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return newestFirst.reverse();
  };

  const endedProposal = (
    context: TransactionContext,
    subject: MessagingDeliverySubject,
  ): { readonly title: string; readonly result: MessagingProposalResult } => {
    const latest = readLatestProposalAssignment(context, { access, actionId: subject.actionId });
    if (latest === null) {
      throw new TypeError(
        `messaging delivery names action ${subject.actionId} without an assignment`,
      );
    }
    const { title } = DecisionMaterialSchema.parse(latest.material);
    const decision = readProposalDecision(context, { access, actionId: subject.actionId });
    if (decision !== null && decision.assignmentVersion === subject.assignmentVersion) {
      const results =
        decision.proof.kind === 'agent_app_card' ? cardDecidedResults : decidedResults;
      return { title, result: results[decision.outcome] };
    }
    const record = readActionRow(context, access, subject.actionId)?.record;
    if (record === undefined) return { title, result: 'no_longer_waiting' };
    if (record.terminalCause !== null) {
      return { title, result: endedActionResults[record.terminalCause] };
    }
    const stop = stopQuestion(context, access)(record.id);
    const isHeld = stop !== undefined && !(stop instanceof EmergencyStoredFactError);
    return { title, result: isHeld ? 'held' : 'no_longer_waiting' };
  };

  const offerFor = (
    context: TransactionContext,
    input: {
      readonly settings: MessagingDecisionSettings;
      readonly actionId: string;
      readonly material: DecisionMaterial;
      readonly nowMilliseconds: number | null;
    },
  ): MessagingDecisionOffer | { readonly kind: 'plan_ended' } => {
    const action = readActionRow(context, access, input.actionId);
    const plan = action === null ? null : readStoredPlan(context, access, action.record.planId);
    if (action === null || plan === null) return { kind: 'none' };
    if (input.nowMilliseconds !== null && planEndedBy(plan, input.nowMilliseconds)) {
      return { kind: 'plan_ended' };
    }
    return messagingDecisionOffer({
      settings: input.settings,
      worstCaseNotional: plan.effectFacts.worstCaseNotional,
      showsEveryTermsLine: showsEveryTermsLine(input.material),
    });
  };

  const boundToCurrentAction = (
    context: TransactionContext,
    reference: MessagingReferenceRecord,
  ): boolean => {
    const action = readActionRow(context, access, reference.actionId);
    return (
      action !== null &&
      reference.runtimeInstanceId === runtimeInstanceId &&
      reference.actionVersion === action.record.version &&
      reference.planDigest === action.record.planDigest
    );
  };

  const plan = (context: TransactionContext, nowMilliseconds: number | null): DeliveryPlan => {
    const work: MessagingDeliveryWork[] = [];
    const compactable: (MessagingDeliveryRecordInput & { readonly version: number })[] = [];
    const retirable: MessagingReferenceId[] = [];
    for (const channel of listOpenTelegramChannels(context, { access })) {
      if (channel.status.state !== 'active') continue;
      const { settings } = channel.status;
      const paused = messagingChannelPaused(channel);
      const target: MessagingDeliveryTarget = {
        channelId: channel.channelId,
        chatId: channel.status.account.chatId,
        credentialHandle: channel.credentialHandle,
      };
      const assignments = activeAssignmentsOldestFirst(context, channel.humanId);
      const deliveries = listMessagingDeliveries(context, { access, channelId: channel.channelId });
      const deliveryOf = new Map(deliveries.map((delivery) => [subjectKey(delivery), delivery]));
      const active = new Set(assignments.map(subjectKey));
      const pending = listPendingMessagingReferences(context, {
        access,
        channelId: channel.channelId,
      });
      const pollStale =
        nowMilliseconds !== null &&
        !messagingChannelPolledRecently(context, {
          access,
          channelId: channel.channelId,
          nowMilliseconds,
        });
      for (const reference of pending) {
        if (
          nowMilliseconds === null ||
          pollStale ||
          paused ||
          reference.messageId === null ||
          !active.has(subjectKey(reference)) ||
          !boundToCurrentAction(context, reference)
        ) {
          retirable.push(reference.referenceId);
        }
      }
      for (const delivery of deliveries) {
        if (active.has(subjectKey(delivery))) continue;
        const subject = {
          actionId: delivery.actionId,
          assignmentVersion: delivery.assignmentVersion,
        };
        if (delivery.state === 'sent') {
          work.push({
            kind: 'edit',
            target,
            subject,
            messageId: delivery.messageId,
            ...endedProposal(context, subject),
          });
        } else {
          compactable.push({ channelId: channel.channelId, subject, version: delivery.version });
        }
      }
      for (const assignment of assignments) {
        const subject = {
          actionId: assignment.actionId,
          assignmentVersion: assignment.assignmentVersion,
        };
        const delivery = deliveryOf.get(subjectKey(assignment));
        const material = DecisionMaterialSchema.parse(assignment.material);
        if (delivery?.state === 'failed') continue;
        if (delivery?.state === 'sent' && delivery.replacedMessageId !== null) {
          work.push({
            kind: 'replaced',
            target,
            subject,
            messageId: delivery.replacedMessageId,
            title: material.title,
          });
          continue;
        }
        const settled = offerFor(context, {
          settings,
          actionId: assignment.actionId,
          material,
          nowMilliseconds,
        });
        if (settled.kind === 'plan_ended') continue;
        const offer: MessagingDecisionOffer = paused
          ? { kind: 'paused' }
          : pollStale
            ? { kind: 'none' }
            : settled;
        if (delivery?.state === 'sent') {
          if (nowMilliseconds === null) continue;
          const displayed = listMessagingReferencesOnMessage(context, {
            access,
            channelId: channel.channelId,
            messageId: delivery.messageId,
          });
          const allLive = displayed.every(
            (reference) =>
              reference.state === 'pending' &&
              boundToCurrentAction(context, reference) &&
              Date.parse(reference.expiresAt) > nowMilliseconds,
          );
          if (
            allLive &&
            delivery.paused === (offer.kind === 'paused') &&
            sameOutcomes(
              displayed.map((reference) => reference.outcome),
              messagingOfferOutcomes(offer),
            )
          ) {
            continue;
          }
          work.push({
            kind: 'send',
            target,
            subject,
            material,
            offer,
            replaces: delivery.messageId,
          });
          continue;
        }
        work.push({ kind: 'send', target, subject, material, offer, replaces: null });
      }
    }
    const expiredBy = nowMilliseconds === null ? null : new Date(nowMilliseconds).toISOString();
    return {
      work,
      compactable,
      retirable,
      compactReferencesBy:
        expiredBy !== null && hasExpiredMessagingReferences(context, { access, expiredBy })
          ? expiredBy
          : null,
    };
  };

  const deliveryWork: MessagingDeliveryPrograms['deliveryWork'] = () =>
    Effect.flatMap(
      resource.read((context) =>
        Effect.flatMap(financialNow(context, { clock, access }), (now) =>
          Effect.try({
            try: () => plan(context, now.kind === 'trusted' ? now.nowMilliseconds : null),
            catch: asStorageError,
          }),
        ),
      ),
      ({ work, compactable, retirable, compactReferencesBy }) =>
        compactable.length === 0 && retirable.length === 0 && compactReferencesBy === null
          ? Effect.succeed(work)
          : Effect.as(
              runSingleOwnerWrite({
                requireTrustedTime: false,
                write: (context, { recordedAt }) => {
                  for (const delivery of compactable) {
                    compactMessagingDelivery(context, { access, ...delivery });
                  }
                  retireMessagingReferences(context, {
                    access,
                    referenceIds: retirable,
                    recordedAt,
                  });
                  if (compactReferencesBy !== null) {
                    compactMessagingReferences(context, { access, expiredBy: compactReferencesBy });
                  }
                },
              }),
              work,
            ),
    );

  const askedProposal = (
    context: TransactionContext,
    { channelId, subject }: MessagingDeliveryRecordInput,
  ) => {
    const { actionId, assignmentVersion } = subject;
    const channel = readTelegramChannel(context, { access, channelId });
    const assignment = readActiveProposalAssignment(context, { access, actionId });
    const action = readActionRow(context, access, actionId);
    if (
      channel?.status.state !== 'active' ||
      assignment?.assignmentVersion !== assignmentVersion ||
      assignment.assignedHumanId !== channel.humanId ||
      action === null
    ) {
      return null;
    }
    const hold = stopHolding(context, { access, actionId: action.record.id });
    if (hold.kind === 'held') return null;
    const { account } = channel.status;
    return { channel, account, assignment, action, notStopped: hold.notStopped };
  };

  const isStillAsked: MessagingDeliveryPrograms['isStillAsked'] = (input) =>
    resource.read((context) =>
      Effect.try({ try: () => askedProposal(context, input) !== null, catch: asStorageError }),
    );

  const issueReferences: MessagingDeliveryPrograms['issueReferences'] = (input) =>
    Effect.map(
      runSingleOwnerWrite({
        requireTrustedTime: true,
        write: (context, { recordedAt, now }): MessagingReferenceIssue => {
          const asked = askedProposal(context, input);
          if (asked === null) return { kind: 'stale' };
          const { channel, account, assignment, action, notStopped } = asked;
          const storedPlan = readStoredPlan(context, access, action.record.planId);
          if (
            messagingChannelPaused(channel) ||
            storedPlan === null ||
            planEndedBy(storedPlan, Date.parse(recordedAt)) ||
            !messagingChannelPolledRecently(context, {
              access,
              channelId: channel.channelId,
              nowMilliseconds: Date.parse(recordedAt),
            })
          ) {
            return { kind: 'stale' };
          }
          const discontinuityCount = readTrustedClockDiscontinuityCount(context, { access });
          if (discontinuityCount === null || (now.kind === 'trusted' && now.hostResumed)) {
            return { kind: 'clock_uncertain' };
          }
          return {
            kind: 'issued',
            references: input.outcomes.map((outcome) => {
              const minted = mintMessagingDecisionReference(randomBytes);
              const referenceId = MessagingReferenceIdSchema.parse(
                `mrf_${Buffer.from(randomBytes(16)).toString('hex')}`,
              );
              issueMessagingReference(context, {
                access,
                notStopped,
                record: {
                  referenceId,
                  referenceHash: minted.referenceHash,
                  channelId: channel.channelId,
                  actionId: action.record.id,
                  actionVersion: action.record.version,
                  planDigest: action.record.planDigest,
                  materialDigest: assignment.materialDigest,
                  assignmentVersion: assignment.assignmentVersion,
                  decisionEpoch: assignment.decisionEpoch,
                  humanId: assignment.assignedHumanId,
                  humanAuthorityEpoch: assignment.humanAuthorityEpoch,
                  runtimeInstanceId,
                  discontinuityCount,
                  platformUserId: account.platformUserId,
                  chatId: account.chatId,
                  outcome,
                  issuedAt: recordedAt,
                  expiresAt: storedPlan.validUntil,
                },
              });
              return { outcome, referenceId, reference: minted.reference };
            }),
          };
        },
      }),
      (issued): MessagingReferenceIssue =>
        issued.kind === 'clock_uncertain' ? { kind: 'clock_uncertain' } : issued,
    );

  return {
    deliveryWork,
    isStillAsked,
    issueReferences,
    recordSent: (input) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt }) => {
          if (
            readTelegramChannel(context, { access, channelId: input.channelId })?.status.state ===
            'disconnected'
          ) {
            return;
          }
          bindMessagingReferences(context, {
            access,
            referenceIds: input.referenceIds,
            messageId: input.messageId,
          });
          const record = {
            access,
            channelId: input.channelId,
            subject: input.subject,
            messageId: input.messageId,
            paused: input.paused,
            recordedAt,
          };
          if (input.replaces === null) {
            recordMessagingDeliverySent(context, record);
            return;
          }
          recordMessagingDeliveryReplaced(context, record);
          retireMessagingReferences(context, {
            access,
            referenceIds: listMessagingReferencesOnMessage(context, {
              access,
              channelId: input.channelId,
              messageId: input.replaces,
            }).map((reference) => reference.referenceId),
            recordedAt,
          });
        },
      }),
    recordFailure: (input) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt }) => {
          const { credentialHandle, ...record } = input;
          const channel = readTelegramChannel(context, { access, channelId: input.channelId });
          if (
            channel?.status.state === 'disconnected' ||
            (channel !== null &&
              credentialHandle !== undefined &&
              channel.credentialHandle !== credentialHandle)
          ) {
            return;
          }
          recordMessagingDeliveryFailure(context, { access, ...record, recordedAt });
        },
      }),
    recordEdited: (input) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context) => {
          const current = readMessagingDelivery(context, { access, ...input });
          if (current?.state !== 'sent' || current.messageId !== input.messageId) return;
          compactMessagingDelivery(context, { access, ...input, version: current.version });
        },
      }),
    retireAfterDiscontinuity: () =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt }) => {
          const discontinuityCount = readTrustedClockDiscontinuityCount(context, { access });
          retireMessagingReferences(context, {
            access,
            referenceIds: listOpenTelegramChannels(context, { access }).flatMap((channel) =>
              listPendingMessagingReferences(context, {
                access,
                channelId: channel.channelId,
              })
                .filter((reference) => reference.discontinuityCount !== discontinuityCount)
                .map((reference) => reference.referenceId),
            ),
            recordedAt,
          });
        },
      }),
    recordReplacedEdited: (input) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt }) => {
          clearMessagingDeliveryReplaced(context, { access, ...input, recordedAt });
        },
      }),
  };
};
