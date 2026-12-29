import { readActionRow, readStoredPlan, showingStop } from '../actions/assembly.js';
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
import {
  readActiveProposalAssignment,
  readProposalDecision,
} from '../authority/proposals/assembly.js';
import { DecisionMaterialSchema } from '../authority/proposals/index.js';
import {
  readTrustedClockCheckpoint,
  readTrustedClockDiscontinuityCount,
} from '../lifecycle/assembly.js';
import { TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS } from '../lifecycle/index.js';
import type { TransactionContext } from '../resources/index.js';
import { hasBlockerCode, type AppendAudit } from './execution-start.js';
import { expireActionWhenDue } from './expiry.js';
import type {
  FinancialCoordinationAccess,
  FinancialCoordinationDependencies,
  TrustedFinancialNow,
} from './financial-support.js';
import { commitProposalDecision, deviceDecisionPreconditions } from './proposal-decision.js';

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
  | { readonly kind: MessagingTapEnd | 'refused' };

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
      readonly result: Exclude<MessagingDecisionResult, { readonly kind: 'refused' }>;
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
  const reference = readMessagingReferenceByHash(context, {
    access,
    referenceHash: messagingReferenceHash(tap.reference),
  });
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
  if (reference.state === 'consumed') return decidedNothing('already_decided');
  const action = readActionRow(context, access, reference.actionId);
  if (
    reference.state === 'retired' ||
    reference.runtimeInstanceId !== input.runtimeInstanceId ||
    reference.discontinuityCount !== discontinuityCount
  ) {
    const stopped =
      action?.record.terminalCause === 'emergency_stop' ||
      (action !== null &&
        hasBlockerCode(showingStop(context, access)(action).blocker, ['EMERGENCY_STOP']));
    return decidedNothing(stopped ? 'emergency_stop' : 'reference_retired');
  }
  if (messagingChannelPaused(channel)) return decidedNothing('not_allowed');
  if (Date.parse(reference.expiresAt) <= nowMilliseconds) return decidedNothing('approval_expired');
  if (action === null) return decidedNothing('action_stale');
  if (action.record.state !== 'awaiting_approval') {
    const decision = readProposalDecision(context, { access, actionId: reference.actionId });
    if (decision?.assignmentVersion === reference.assignmentVersion) {
      return decidedNothing('already_decided');
    }
    const cause = action.record.terminalCause;
    if (cause === 'emergency_stop') return decidedNothing('emergency_stop');
    return decidedNothing(
      cause === 'plan_expired' || cause === 'approval_expired'
        ? 'approval_expired'
        : 'action_stale',
    );
  }
  const assignment = readActiveProposalAssignment(context, {
    access,
    actionId: reference.actionId,
  });
  if (
    assignment === null ||
    action.record.version !== reference.actionVersion ||
    action.record.planDigest !== reference.planDigest ||
    assignment.assignedHumanId !== reference.humanId ||
    assignment.assignmentVersion !== reference.assignmentVersion ||
    assignment.materialDigest !== reference.materialDigest ||
    assignment.decisionEpoch !== reference.decisionEpoch ||
    assignment.humanAuthorityEpoch !== reference.humanAuthorityEpoch
  ) {
    return refused('binding_mismatch');
  }
  const plan = readStoredPlan(context, access, action.record.planId);
  if (
    plan === null ||
    !messagingSettingsAllowOutcome({
      settings,
      worstCaseNotional: plan.effectFacts.worstCaseNotional,
      outcome: reference.outcome,
    })
  ) {
    return decidedNothing('not_allowed');
  }
  const outcome = reference.outcome === 'approve' ? 'approved_once' : 'rejected';
  const proposal = { action, assignment };
  const precondition = deviceDecisionPreconditions(context, {
    dependencies,
    proposal,
    humanId: reference.humanId,
    outcome,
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
    case 'stop_unreadable':
    case 'policy_denied':
      return decidedNothing('not_allowed');
  }
  commitProposalDecision(context, {
    dependencies,
    appendAudit: input.appendAudit,
    proposal,
    plan: precondition.plan,
    verdict: precondition.verdict,
    approvalValidity: null,
    humanId: reference.humanId,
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
    referenceIds: listMessagingReferencesOnMessage(context, {
      access,
      channelId: channel.channelId,
      messageId: tap.messageId,
    }).map((other) => other.referenceId),
    recordedAt,
  });
  return {
    result: {
      kind: 'decided',
      outcome,
      actionId: reference.actionId,
      assignmentVersion: reference.assignmentVersion,
      title: DecisionMaterialSchema.parse(assignment.material).title,
    },
    refusedReason: null,
  };
};
