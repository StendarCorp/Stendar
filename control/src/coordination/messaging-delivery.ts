import { Effect } from 'effect';
import { Buffer } from 'node:buffer';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { readActionRow } from '../actions/assembly.js';
import type { ActionTerminalCause } from '../actions/index.js';
import { readStandings } from '../authority/emergency/assembly.js';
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
  retireMessagingReferencesUnless,
  retirePendingMessagingReferences,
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
  readLatestProposalAssignment,
  readProposalDecision,
  type ListedProposalAssignment,
  type ProposalPersistenceAccess,
  shownTitle,
} from '../authority/proposals/assembly.js';
import type { DecisionMaterial, ProposalDecisionOutcome } from '../authority/proposals/index.js';
import type { HumanId } from '../identity/index.js';
import { readTrustedClockDiscontinuityCount } from '../lifecycle/assembly.js';
import {
  attemptRead,
  damaged,
  readableAmong,
  StoredFactError,
  type ProductDatabaseResource,
  type StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';
import { asStorageError } from './execution-start.js';
import { financialNow } from './financial-support.js';
import { openProposal, type ProposalReadDependencies } from './proposal-decision.js';
import { makeSingleOwnerWrite } from './owner-programs.js';

export type MessagingDeliveryAccess = MessagingPersistenceAccess &
  ProposalPersistenceAccess &
  ProposalReadDependencies['access'];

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
    reading: ProposalReadDependencies,
  ): { readonly title: string; readonly result: MessagingProposalResult } => {
    const latest = readLatestProposalAssignment(context, { access, actionId: subject.actionId });
    if (latest === null) {
      throw damaged(
        context,
        'delivery',
        new StoredFactError({ message: 'a delivery names an action without an assignment' }),
        subject,
      );
    }
    const title = shownTitle(latest);
    const decision = readProposalDecision(context, { access, actionId: subject.actionId });
    if (decision !== null && decision.assignmentVersion === subject.assignmentVersion) {
      return { title, result: decidedResults[decision.outcome] };
    }
    const action = readActionRow(context, access, subject.actionId);
    const cause = action?.record.terminalCause ?? null;
    if (cause !== null) return { title, result: endedActionResults[cause] };
    const opened = viewed(context, { ...subject, humanId: latest.assignedHumanId }, reading);
    return { title, result: opened.kind === 'stopped' ? 'stopped' : 'no_longer_waiting' };
  };

  const viewed = (
    context: TransactionContext,
    { actionId, humanId }: { readonly actionId: string; readonly humanId: HumanId },
    reading: ProposalReadDependencies = dependencies,
  ) =>
    openProposal(context, {
      dependencies: reading,
      actionId,
      intent: 'view',
      assignee: humanId,
      whenStopped: () => ({ kind: 'emergency_stop' as const }),
    });

  const offerFor = (
    opened: ReturnType<typeof viewed>,
    input: {
      readonly settings: MessagingDecisionSettings;
      readonly material: DecisionMaterial;
      readonly nowMilliseconds: number | null;
    },
  ): MessagingDecisionOffer | { readonly kind: 'plan_ended' } => {
    if (opened.kind !== 'awaiting') return { kind: 'none' };
    const { plan: read } = opened.proposal;
    if (read.kind === 'unreadable') return { kind: 'none' };
    const plan = read.fact;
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

  const isBound = (context: TransactionContext, reference: MessagingReferenceRecord): boolean => {
    const bound = attemptRead(() => boundToCurrentAction(context, reference), reference);
    return bound.kind === 'read' && bound.fact;
  };

  const plan = (context: TransactionContext, nowMilliseconds: number | null): DeliveryPlan => {
    const work: MessagingDeliveryWork[] = [];
    const reading = { access, standings: readStandings(context, access) };
    const compactable: (MessagingDeliveryRecordInput & { readonly version: number })[] = [];
    const retirable: MessagingReferenceId[] = [];
    for (const channel of readableAmong(listOpenTelegramChannels(context, { access }))) {
      if (channel.status.state !== 'active') continue;
      const { settings } = channel.status;
      const paused = messagingChannelPaused(channel);
      const target: MessagingDeliveryTarget = {
        channelId: channel.channelId,
        chatId: channel.status.account.chatId,
        credentialHandle: channel.credentialHandle,
      };
      const listed = activeAssignmentsOldestFirst(context, channel.humanId).map((assignment) => ({
        assignment,
        opened: viewed(context, { ...assignment, humanId: channel.humanId }, reading),
      }));
      const waiting = listed.filter(({ opened }) => opened.kind !== 'stopped');
      const stored = listMessagingDeliveries(context, { access, channelId: channel.channelId });
      const deliveries = readableAmong(stored);
      const unreadable = new Set(
        stored.flatMap((read) => (read.kind === 'unreadable' ? [read.subject.actionId] : [])),
      );
      const deliveryOf = new Map(deliveries.map((delivery) => [subjectKey(delivery), delivery]));
      const active = new Set(waiting.map(({ assignment }) => subjectKey(assignment)));
      const pending = readableAmong(
        listPendingMessagingReferences(context, { access, channelId: channel.channelId }),
      );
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
          !isBound(context, reference)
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
          const read = attemptRead(() => endedProposal(context, subject, reading), subject);
          if (read.kind === 'unreadable') continue;
          const ended = read.fact;
          const { messageId, replacedMessageId: older } = delivery;
          if (older === null) work.push({ kind: 'edit', target, subject, messageId, ...ended });
          else
            work.push({ kind: 'replaced', target, subject, messageId: older, title: ended.title });
        } else {
          compactable.push({ channelId: channel.channelId, subject, version: delivery.version });
        }
      }
      for (const { assignment, opened } of waiting) {
        const subject = {
          actionId: assignment.actionId,
          assignmentVersion: assignment.assignmentVersion,
        };
        const delivery = deliveryOf.get(subjectKey(assignment));
        const { material } = assignment;
        if (
          material === null ||
          delivery?.state === 'failed' ||
          (delivery === undefined && unreadable.has(assignment.actionId))
        ) {
          continue;
        }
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
        const settled = offerFor(opened, {
          settings,
          material,
          nowMilliseconds,
        });
        if (settled.kind === 'plan_ended') continue;
        const offer: MessagingDecisionOffer = paused
          ? { kind: 'paused' }
          : pollStale
            ? { kind: 'none' }
            : settled;
        const send = (replaces: TelegramMessageId | null) => {
          work.push({ kind: 'send', target, subject, material, offer, replaces });
        };
        if (delivery?.state === 'sent') {
          if (nowMilliseconds === null) continue;
          const onMessage = listMessagingReferencesOnMessage(context, {
            access,
            channelId: channel.channelId,
            messageId: delivery.messageId,
          });
          const displayed = readableAmong(onMessage);
          const allLive =
            displayed.length === onMessage.length &&
            displayed.every(
              (reference) =>
                reference.state === 'pending' &&
                isBound(context, reference) &&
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
          send(delivery.messageId);
          continue;
        }
        send(null);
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

  const issueReferences: MessagingDeliveryPrograms['issueReferences'] = (input) =>
    Effect.map(
      runSingleOwnerWrite({
        requireTrustedTime: true,
        write: (context, { recordedAt, now }): MessagingReferenceIssue => {
          const channel = readTelegramChannel(context, { access, channelId: input.channelId });
          if (channel?.status.state !== 'active') return { kind: 'stale' };
          const opened = viewed(context, {
            actionId: input.subject.actionId,
            humanId: channel.humanId,
          });
          if (opened.kind !== 'awaiting') return { kind: 'stale' };
          const { action, assignment, plan: planRead } = opened.proposal;
          if (planRead.kind === 'unreadable') return { kind: 'stale' };
          const storedPlan = planRead.fact;
          if (
            messagingChannelPaused(channel) ||
            assignment.assignmentVersion !== input.subject.assignmentVersion ||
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
          const { account } = channel.status;
          return {
            kind: 'issued',
            references: input.outcomes.map((outcome) => {
              const minted = mintMessagingDecisionReference(randomBytes);
              const referenceId = MessagingReferenceIdSchema.parse(
                `mrf_${Buffer.from(randomBytes(16)).toString('hex')}`,
              );
              issueMessagingReference(context, {
                access,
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
          retirePendingMessagingReferences(context, {
            access,
            channelId: input.channelId,
            messageId: input.replaces,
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
          for (const { channelId } of readableAmong(
            listOpenTelegramChannels(context, { access }),
          )) {
            retireMessagingReferencesUnless(context, {
              access,
              channelId,
              recordedAt,
              keeps: (reference) => reference.discontinuityCount === discontinuityCount,
            });
          }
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
