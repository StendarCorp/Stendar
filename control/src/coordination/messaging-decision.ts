import {
  consumeMessagingReference,
  listMessagingReferencesOnMessage,
  listPendingMessagingReferences,
  messagingChannelPolledRecently,
  readMessagingReferenceByHash,
  retireMessagingReferences,
  type MessagingPersistenceAccess,
} from '../authority/messaging/assembly.js';
import {
  messagingChannelPaused,
  messagingReferenceHash,
  messagingSettingsAllowOutcome,
  type TelegramChannel,
  type MessagingDecisionReference,
  type MessagingRefusedTapReason,
  type TelegramCallbackQueryId,
  type TelegramChatId,
  type TelegramMessageId,
  type TelegramUserId,
} from '../authority/messaging/index.js';
import { readProposalDecision } from '../authority/proposals/assembly.js';
import { DecisionMaterialSchema } from '../authority/proposals/index.js';
import {
  readTrustedClockCheckpoint,
  readTrustedClockDiscontinuityCount,
} from '../lifecycle/assembly.js';
import { TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS } from '../lifecycle/index.js';
import type { TransactionContext } from '../resources/index.js';
import type { AppendAudit } from './execution-start.js';
import { expireActionWhenDue } from './expiry.js';
import type {
  FinancialCoordinationAccess,
  FinancialCoordinationDependencies,
  TrustedFinancialNow,
} from './financial-support.js';
import {
  answerIntents,
  commitProposalDecision,
  openProposal,
  proposalDecisionPreconditions,
} from './proposal-decision.js';

export type MessagingTap =
  | {
      readonly kind: 'decision';
      readonly callbackQueryId: TelegramCallbackQueryId;
      readonly platformUserId: TelegramUserId;
      readonly chatId: TelegramChatId;
      readonly messageId: TelegramMessageId;
      readonly reference: MessagingDecisionReference;
    }
  | {
      readonly kind: 'unusable';
      readonly callbackQueryId: TelegramCallbackQueryId;
      readonly platformUserId: TelegramUserId;
    };

type MessagingTapEnd =
  | 'already_decided'
  | 'reference_retired'
  | 'action_stale'
  | 'approval_expired'
  | 'not_allowed'
  | 'emergency_stop'
  | 'clock_uncertain';

export type MessagingDecisionResult =
  | {
      readonly kind: 'decided';
      readonly outcome: 'approved_once' | 'rejected';
      readonly actionId: string;
      readonly assignmentVersion: number;
      readonly title: string;
    }
  | { readonly kind: MessagingTapEnd | 'unreadable' | 'refused' };

export type MessagingDecisionAccess = FinancialCoordinationAccess & MessagingPersistenceAccess;

export interface MessagingDecisionDependencies extends FinancialCoordinationDependencies {
  readonly access: MessagingDecisionAccess;
}

export type MessagingTapDecision =
  | {
      readonly result: { readonly kind: 'refused' };
      readonly refusedReason: MessagingRefusedTapReason;
    }
  | {
      readonly result: { readonly kind: 'unreadable' };
      readonly refusedReason: null;
      readonly unreadable: { readonly actionId: string | null; readonly cause: unknown };
    }
  | {
      readonly result: Exclude<
        MessagingDecisionResult,
        { readonly kind: 'refused' } | { readonly kind: 'unreadable' }
      >;
      readonly refusedReason: null;
    };

const refused = (reason: MessagingRefusedTapReason): MessagingTapDecision => ({
  result: { kind: 'refused' },
  refusedReason: reason,
});

const decidedNothing = (kind: MessagingTapEnd): MessagingTapDecision => ({
  result: { kind },
  refusedReason: null,
});

const unreadable = (actionId: string | null, cause: unknown): MessagingTapDecision => ({
  result: { kind: 'unreadable' },
  refusedReason: null,
  unreadable: { actionId, cause },
});

type Read<Fact> =
  | { readonly kind: 'read'; readonly fact: Fact }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

const attemptRead = <Fact>(read: () => Fact): Read<Fact> => {
  try {
    return { kind: 'read', fact: read() };
  } catch (cause) {
    return { kind: 'unreadable', cause };
  }
};

export const decideMessagingTap = (
  context: TransactionContext,
  input: {
    readonly dependencies: MessagingDecisionDependencies;
    readonly appendAudit: AppendAudit;
    readonly runtimeInstanceId: string;
    readonly channel: TelegramChannel;
    readonly tap: MessagingTap;
    readonly now: TrustedFinancialNow;
  },
): MessagingTapDecision => {
  const { dependencies, channel, tap, now } = input;
  const { nowMilliseconds, recordedAt } = now;
  const { access } = dependencies;
  if (channel.status.state !== 'active') return refused('not_enrolled_user');
  const { account, settings } = channel.status;
  if (tap.platformUserId !== account.platformUserId) return refused('not_enrolled_user');
  if (tap.kind === 'unusable') return refused('unknown_reference');
  if (tap.chatId !== account.chatId) return refused('not_enrolled_user');
  const checkpoint = readTrustedClockCheckpoint(context, { access });
  const discontinuityCount = readTrustedClockDiscontinuityCount(context, { access });
  if (
    checkpoint === null ||
    nowMilliseconds - checkpoint.wallClockMilliseconds >
      TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS ||
    now.hostResumed ||
    !messagingChannelPolledRecently(context, {
      access,
      channelId: channel.channelId,
      nowMilliseconds,
    })
  ) {
    retireMessagingReferences(context, {
      access,
      referenceIds: listPendingMessagingReferences(context, {
        access,
        channelId: channel.channelId,
      }).map((pending) => pending.referenceId),
      recordedAt,
    });
  }
  const stored = attemptRead(() =>
    readMessagingReferenceByHash(context, {
      access,
      referenceHash: messagingReferenceHash(tap.reference),
    }),
  );
  if (stored.kind === 'unreadable') return unreadable(null, stored.cause);
  const reference = stored.fact;
  if (reference === null || reference.channelId !== channel.channelId) {
    return refused('unknown_reference');
  }
  if (
    reference.platformUserId !== tap.platformUserId ||
    reference.chatId !== tap.chatId ||
    reference.messageId === null ||
    reference.messageId !== tap.messageId ||
    reference.humanId !== channel.humanId
  ) {
    return refused('binding_mismatch');
  }
  expireActionWhenDue(context, {
    dependencies,
    appendAudit: input.appendAudit,
    actionId: reference.actionId,
    now,
  });
  const opened = openProposal(context, {
    dependencies,
    actionId: reference.actionId,
    intent: answerIntents[reference.outcome],
    assignee: reference.humanId,
    whenStopped: () => decidedNothing('emergency_stop'),
  });
  if (opened.kind === 'stopped') return opened.answer;
  if (reference.state === 'consumed') return decidedNothing('already_decided');
  if (
    reference.state === 'retired' ||
    reference.runtimeInstanceId !== input.runtimeInstanceId ||
    reference.discontinuityCount !== discontinuityCount
  ) {
    return decidedNothing('reference_retired');
  }
  if (messagingChannelPaused(channel)) return decidedNothing('not_allowed');
  if (Date.parse(reference.expiresAt) <= nowMilliseconds) return decidedNothing('approval_expired');
  switch (opened.kind) {
    case 'awaiting':
      break;
    case 'ended': {
      const decision = attemptRead(() =>
        readProposalDecision(context, { access, actionId: reference.actionId }),
      );
      if (decision.kind === 'unreadable') return unreadable(reference.actionId, decision.cause);
      if (decision.fact?.assignmentVersion === reference.assignmentVersion) {
        return decidedNothing('already_decided');
      }
      const cause = opened.action.record.terminalCause;
      return decidedNothing(
        cause === 'plan_expired' || cause === 'approval_expired'
          ? 'approval_expired'
          : 'action_stale',
      );
    }
    case 'unassigned':
    case 'not_asked':
      return refused('binding_mismatch');
    case 'missing':
      return decidedNothing('action_stale');
    case 'unreadable':
      return unreadable(reference.actionId, opened.cause);
  }
  const { proposal } = opened;
  const { action, assignment } = proposal;
  if (
    action.record.version !== reference.actionVersion ||
    action.record.planDigest !== reference.planDigest ||
    assignment.assignmentVersion !== reference.assignmentVersion ||
    assignment.materialDigest !== reference.materialDigest ||
    assignment.decisionEpoch !== reference.decisionEpoch ||
    assignment.humanAuthorityEpoch !== reference.humanAuthorityEpoch
  ) {
    return refused('binding_mismatch');
  }
  if (
    !messagingSettingsAllowOutcome({
      settings,
      worstCaseNotional: proposal.plan.effectFacts.worstCaseNotional,
      outcome: reference.outcome,
    })
  ) {
    return decidedNothing('not_allowed');
  }
  const precondition = proposalDecisionPreconditions(context, {
    dependencies,
    proposal,
    approvalValidity: null,
    pinPolicyRevision: false,
    expected: {
      actionVersion: reference.actionVersion,
      planDigest: reference.planDigest,
      assignmentVersion: reference.assignmentVersion,
    },
    nowMilliseconds,
  });
  switch (precondition.kind) {
    case 'ready':
      break;
    case 'action_stale':
      return decidedNothing('action_stale');
    case 'assignment_stale':
      return refused('binding_mismatch');
    case 'emergency_stop':
      return decidedNothing('emergency_stop');
    case 'policy_denied':
      return decidedNothing('not_allowed');
    case 'unreadable':
      return unreadable(reference.actionId, precondition.cause);
  }
  const shown = attemptRead(() => ({
    title: DecisionMaterialSchema.parse(assignment.material).title,
    references: listMessagingReferencesOnMessage(context, {
      access,
      channelId: channel.channelId,
      messageId: tap.messageId,
    }).map((other) => other.referenceId),
  }));
  if (shown.kind === 'unreadable') return unreadable(reference.actionId, shown.cause);
  commitProposalDecision(context, {
    dependencies,
    appendAudit: input.appendAudit,
    ready: precondition.decision,
    proof: {
      kind: 'messaging',
      messagingChannelId: channel.channelId,
      channelKind: channel.kind,
      referenceId: reference.referenceId,
      methodClass: 'messaging-activation',
    },
    recordedAt,
  });
  consumeMessagingReference(context, { access, referenceId: reference.referenceId, recordedAt });
  retireMessagingReferences(context, {
    access,
    referenceIds: shown.fact.references,
    recordedAt,
  });
  return {
    result: {
      kind: 'decided',
      outcome: proposal.intent,
      actionId: reference.actionId,
      assignmentVersion: reference.assignmentVersion,
      title: shown.fact.title,
    },
    refusedReason: null,
  };
};
