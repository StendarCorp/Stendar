import { describe, expect, it } from 'vitest';
import { ROUTE_REPLACE_OPERATION, routeMutationMaterial } from '@stendar/control/authority';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import { decisionChallengeMaterial } from '@stendar/control/authority/decisions';
import {
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MessagingChannelIdSchema,
  MessagingDecisionSettingsSchema,
  messagingDecisionSettingsMaterial,
} from '@stendar/control/authority/messaging';
import { proposalDecisionChallengeMaterial } from '@stendar/control/authority/proposals';
import { recoveryCodeSetInvalidationMaterial } from '@stendar/control/identity/recovery/assembly';
import { DECISION_CHALLENGE_MATERIAL_ENTRY_LIMIT } from '@stendar/control/identity/sessions/assembly';

const digest = 'ab'.repeat(32);

const producers: Readonly<Record<string, () => unknown>> = {
  'control-change decision': () =>
    decisionChallengeMaterial({
      id: controlChangeRequestId(`ccr_${'cd'.repeat(16)}`),
      revisionDigest: digest,
      recordVersion: 3,
      decisionEpoch: 2,
      assignment: { version: 1, humanAuthorityEpoch: 1 },
    }),
  'proposal decision': () =>
    proposalDecisionChallengeMaterial({
      actionId: `act_${'ef'.repeat(16)}`,
      actionVersion: 2,
      planDigest: digest,
      materialDigest: digest,
      assignmentVersion: 1,
      decisionEpoch: 1,
      humanAuthorityEpoch: 1,
    }),
  'route change': () =>
    routeMutationMaterial({
      operation: ROUTE_REPLACE_OPERATION,
      selector: { kind: 'global' },
      expectedRevision: null,
      primaryHumanId: 'human-1',
      fallback: { kind: 'none' },
    }),
  'messaging settings change': () =>
    messagingDecisionSettingsMaterial({
      operation: MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
      channelId: MessagingChannelIdSchema.parse(`mch_${'12'.repeat(16)}`),
      channelVersion: 1,
      settings: MessagingDecisionSettingsSchema.parse({ kind: 'notify' }),
      weaknessRevision: 1,
    }),
  'recovery-code set invalidation': () =>
    recoveryCodeSetInvalidationMaterial({ setId: `rcs_${'34'.repeat(16)}`, version: 1 }),
};

describe('decision challenge material', () => {
  it.each(Object.entries(producers))(
    'keeps the %s material within the entry count a decision challenge accepts',
    (_name, produce) => {
      const material = produce();

      expect(material).toBeTypeOf('object');
      const entries = Object.keys(material ?? {});
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.length).toBeLessThanOrEqual(DECISION_CHALLENGE_MATERIAL_ENTRY_LIMIT);
    },
  );
});
