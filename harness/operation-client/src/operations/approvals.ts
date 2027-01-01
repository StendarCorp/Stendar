import {
  agentCardApprovalsListContract,
  agentCardApprovalsSetContract,
  approvalSettingsReadContract,
  approvalSettingsSetContract,
  cardApprovalCapReadContract,
  cardApprovalCapSetContract,
  policyReadContract,
  proposalAssignmentsListContract,
  proposalCardAnswerContract,
  proposalCardReadContract,
  proposalDecisionApproveContract,
  proposalDecisionBeginContract,
  proposalDecisionDeclineContract,
  proposalRoutingRetryContract,
  standingAuthorizationListContract,
  standingAuthorizationRevokeContract,
} from '@stendar/control/authority/financial-operations';
import {
  capabilityControlsNarrowContract,
  capabilityControlsReadContract,
  valuationParityDisableContract,
  valuationSettingsReadContract,
} from '@stendar/control/authority/provider-operations';
import {
  CapabilityControlsChangeDocumentSchema,
  withWorstPriceMargin,
} from '@stendar/control/authority/capability-controls';
import type { AgentCardApprovals } from '@stendar/control/authority/approval-settings';
import { type Asked, clientOperation } from '../operation.js';
import { sameInstant, sameValue } from './comparisons.js';

interface AskedAction {
  readonly actionId: string;
}

const aboutAction = (asked: AskedAction, output: AskedAction): boolean =>
  output.actionId === asked.actionId;

const aboutCardAction = (asked: AskedAction, { action }: { readonly action: AskedAction }) =>
  aboutAction(asked, action);

const decisionAnswers = {
  decided: aboutAction,
  action_stale: aboutAction,
  policy_denied: 'names-no-subject',
  emergency_stop: 'names-another-subject',
  unknown: 'names-no-subject',
  forbidden: 'names-no-subject',
  assignment_stale: 'names-no-subject',
  challenge_expired: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

export const proposalOperations = {
  listAssignments: clientOperation(proposalAssignmentsListContract, {
    listed: 'asks-about-no-subject',
    'invalid-request': 'asks-about-no-subject',
  }),
  begin: clientOperation(proposalDecisionBeginContract, {
    begun: (asked, { prompt }) => prompt.requestId === asked.actionId,
    action_stale: aboutAction,
    unknown: 'names-no-subject',
    forbidden: 'names-no-subject',
    authentication_required: 'names-no-subject',
    challenge_limit: 'names-no-subject',
    challenge_capacity: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
    emergency_stop: 'names-no-subject',
    material_changed: 'names-no-subject',
    assignment_stale: 'names-no-subject',
  }),
  approve: clientOperation(proposalDecisionApproveContract, decisionAnswers),
  decline: clientOperation(proposalDecisionDeclineContract, {
    ...decisionAnswers,
    decided: (asked, output) => aboutAction(asked, output) && output.outcome === asked.outcome,
  }),
  retryRouting: clientOperation(proposalRoutingRetryContract, {
    assigned: aboutAction,
    'assignment-exists': aboutAction,
    pending: aboutAction,
    action_stale: aboutAction,
    unknown: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
    emergency_stop: 'names-no-subject',
  }),
  readCard: clientOperation(proposalCardReadContract, {
    asking: aboutCardAction,
    not_asking: aboutCardAction,
    unknown: 'names-no-subject',
  }),
  answerCard: clientOperation(proposalCardAnswerContract, {
    decided: (asked, output) =>
      aboutCardAction(asked, output) &&
      output.outcome === (asked.answer === 'approve' ? 'approved_once' : 'rejected'),
    above_cap: aboutCardAction,
    not_asking: aboutCardAction,
    stale: aboutCardAction,
    emergency_stop: aboutCardAction,
    policy_denied: aboutCardAction,
    clock_uncertain: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
} as const;

const aboutSetting = (
  asked: { readonly settingKey: string },
  { setting }: { readonly setting: { readonly settingKey: string } },
): boolean => setting.settingKey === asked.settingKey;

const aboutCredential = (
  asked: { readonly credentialId: string },
  output: { readonly credentialId: string },
): boolean => output.credentialId === asked.credentialId;

const setsApprovals = (
  asked: Asked<typeof agentCardApprovalsSetContract>['approvals'],
  set: AgentCardApprovals,
): boolean => {
  if (asked.kind === 'off' || set.kind === 'off') return asked.kind === set.kind;
  const { cap, duration } = asked;
  if (!sameValue(cap, set.cap)) return false;
  if (duration.kind === 'until') return sameInstant(set.endsAt, duration.endsAt);
  return (duration.kind === 'no_end') === (set.endsAt === null);
};

const aboutGrant = (asked: { readonly id: string }, output: { readonly id: string }): boolean =>
  output.id === asked.id;

export const settingsOperations = {
  readApprovals: clientOperation(approvalSettingsReadContract, {
    settings: 'asks-about-no-subject',
  }),
  setApproval: clientOperation(approvalSettingsSetContract, {
    set: (asked, output) =>
      aboutSetting(asked, output) && sameValue(output.setting.value, asked.value),
    version_conflict: aboutSetting,
    invalid_key: 'names-no-subject',
  }),
  readCardCap: clientOperation(cardApprovalCapReadContract, { cap: 'asks-about-no-subject' }),
  setCardCap: clientOperation(cardApprovalCapSetContract, {
    set: ({ cap }, { setting }) => setting.kind === 'set' && sameValue(setting.cap, cap),
    version_conflict: 'asks-about-no-subject',
  }),
  listAgentCards: clientOperation(agentCardApprovalsListContract, {
    listed: (asked, { agents, expired }) =>
      [...agents, ...expired].every(
        ({ credentialId }) =>
          asked.credentialIds === undefined || asked.credentialIds.includes(credentialId),
      ),
  }),
  setAgentCard: clientOperation(agentCardApprovalsSetContract, {
    set: (asked, output) =>
      aboutCredential(asked, output) && setsApprovals(asked.approvals, output.setting.approvals),
    version_conflict: aboutCredential,
    unknown_credential: 'names-no-subject',
    not_eligible: 'names-no-subject',
    end_time_out_of_range: 'names-no-subject',
    replaced_changed: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  readPolicy: clientOperation(policyReadContract, {
    policy: (asked, { revision }) => asked.revision === undefined || revision === asked.revision,
    unknown: 'names-no-subject',
  }),
  listStandingAuthorizations: clientOperation(standingAuthorizationListContract, {
    listed: 'asks-about-no-subject',
    clock_uncertain: 'asks-about-no-subject',
    'invalid-request': 'asks-about-no-subject',
  }),
  revokeStandingAuthorization: clientOperation(standingAuthorizationRevokeContract, {
    revoked: aboutGrant,
    already_revoked: aboutGrant,
    version_conflict: aboutGrant,
    unknown: 'names-no-subject',
  }),
  readValuation: clientOperation(valuationSettingsReadContract, {
    setting: 'asks-about-no-subject',
  }),
  disableParity: clientOperation(valuationParityDisableContract, {
    disabled: (_asked, { setting }) => !setting.enabled,
    already_disabled: (_asked, { setting }) => !setting.enabled,
    version_conflict: 'asks-about-no-subject',
  }),
  readControls: clientOperation(capabilityControlsReadContract, {
    controls: (asked, { controls }) =>
      controls.length === asked.bindingIds.length &&
      controls.every(({ bindingId }) => asked.bindingIds.includes(bindingId)),
  }),
  narrowControls: clientOperation(capabilityControlsNarrowContract, {
    narrowed: (asked, { document, version }) =>
      version === asked.expectedVersion + 1 &&
      sameValue(
        document,
        withWorstPriceMargin(
          CapabilityControlsChangeDocumentSchema.parse(asked.document),
          document,
        ),
      ),
    version_conflict: 'names-no-subject',
    not_narrower: 'names-no-subject',
  }),
} as const;
