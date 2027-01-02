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
import { isOneOf, sameInstant, sameItems, sameValue } from './comparisons.js';
import { page, signedInSession } from './reasons.js';

interface NamedAction {
  readonly actionId: string;
}

const sameAction = (actionId: string, output: NamedAction): boolean => output.actionId === actionId;

const sameCardAction = (actionId: string, { action }: { readonly action: NamedAction }): boolean =>
  action.actionId === actionId;

const begins = { sessionId: 'proves-the-caller', proof: 'proves-the-caller' } as const;

const decides = {
  ...signedInSession,
  expectedActionVersion: 'guards-the-change',
  expectedPlanDigest: 'guards-the-change',
  expectedAssignmentVersion: 'guards-the-change',
} as const;

const approves = {
  ...decides,
  pinPolicyRevision: 'not-repeated',
  approvalValidity: 'not-repeated',
} as const;

const undecided = {
  unknown: 'names-no-subject',
  forbidden: 'names-no-subject',
  assignment_stale: 'names-no-subject',
  challenge_expired: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

const approval = { asked: { ...approves, actionId: sameAction } } as const;
const unnamedApproval = { asked: { ...approves, actionId: 'not-repeated' } } as const;
const unnamedDecline = {
  asked: { ...decides, actionId: 'not-repeated', outcome: 'not-repeated' },
} as const;

const routes = {
  asked: { actionId: sameAction, expectedActionVersion: 'guards-the-change' },
} as const;

const showsCard = { asked: { actionId: sameCardAction } };

const answersCard = {
  actionId: sameCardAction,
  planDigest: 'guards-the-change',
  materialDigest: 'guards-the-change',
  assignmentVersion: 'guards-the-change',
  host: 'not-repeated',
} as const;

const cardUndecided = { asked: { ...answersCard, answer: 'not-repeated' } } as const;

export const proposalOperations = {
  listAssignments: clientOperation(proposalAssignmentsListContract, {
    listed: { asked: page },
    'invalid-request': 'names-no-subject',
  }),
  begin: clientOperation(proposalDecisionBeginContract, {
    begun: {
      asked: { ...begins, actionId: (actionId, { prompt }) => prompt.requestId === actionId },
    },
    action_stale: { asked: { ...begins, actionId: sameAction } },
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
  approve: clientOperation(proposalDecisionApproveContract, {
    ...undecided,
    decided: approval,
    action_stale: approval,
    policy_denied: unnamedApproval,
    emergency_stop: unnamedApproval,
  }),
  decline: clientOperation(proposalDecisionDeclineContract, {
    ...undecided,
    decided: {
      asked: {
        ...decides,
        actionId: sameAction,
        outcome: (outcome, decided) => decided.outcome === outcome,
      },
    },
    action_stale: { asked: { ...decides, actionId: sameAction, outcome: 'not-repeated' } },
    policy_denied: unnamedDecline,
    emergency_stop: unnamedDecline,
  }),
  retryRouting: clientOperation(proposalRoutingRetryContract, {
    assigned: routes,
    'assignment-exists': routes,
    pending: routes,
    action_stale: routes,
    unknown: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
    emergency_stop: 'names-no-subject',
  }),
  readCard: clientOperation(proposalCardReadContract, {
    asking: showsCard,
    not_asking: showsCard,
    unknown: 'names-no-subject',
  }),
  answerCard: clientOperation(proposalCardAnswerContract, {
    decided: {
      asked: {
        ...answersCard,
        answer: (answer, { outcome }) =>
          outcome === (answer === 'approve' ? 'approved_once' : 'rejected'),
      },
    },
    above_cap: cardUndecided,
    not_asking: cardUndecided,
    stale: cardUndecided,
    emergency_stop: cardUndecided,
    policy_denied: cardUndecided,
    clock_uncertain: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
} as const;

const sameSetting = (
  settingKey: string,
  { setting }: { readonly setting: { readonly settingKey: string } },
): boolean => setting.settingKey === settingKey;

const sameCredential = (credentialId: string, output: { readonly credentialId: string }): boolean =>
  output.credentialId === credentialId;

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

const revokesGrant = {
  asked: {
    id: (id: string, output: { readonly id: string }) => output.id === id,
    expectedVersion: 'guards-the-change',
  },
} as const;

interface Parity {
  readonly setting: { readonly enabled: boolean };
}

const currentParity = { asked: { expectedVersion: 'guards-the-change' } } as const;

const parityIsOff = { ...currentParity, itself: ({ setting }: Parity) => !setting.enabled };

const currentControls = {
  asked: {
    bindingId: 'not-repeated',
    document: 'answered-with-the-current-value',
    expectedVersion: 'guards-the-change',
  },
} as const;

export const settingsOperations = {
  readApprovals: clientOperation(approvalSettingsReadContract, {
    settings: 'asks-about-no-subject',
  }),
  setApproval: clientOperation(approvalSettingsSetContract, {
    set: {
      asked: {
        settingKey: sameSetting,
        value: (value, { setting }) => sameValue(setting.value, value),
        expectedVersion: 'guards-the-change',
      },
    },
    version_conflict: {
      asked: {
        settingKey: sameSetting,
        value: 'answered-with-the-current-value',
        expectedVersion: 'guards-the-change',
      },
    },
    invalid_key: 'names-no-subject',
  }),
  readCardCap: clientOperation(cardApprovalCapReadContract, { cap: 'asks-about-no-subject' }),
  setCardCap: clientOperation(cardApprovalCapSetContract, {
    set: {
      asked: {
        cap: (cap, { setting }) => setting.kind === 'set' && sameValue(setting.cap, cap),
        expectedVersion: 'guards-the-change',
      },
    },
    version_conflict: {
      asked: { cap: 'answered-with-the-current-value', expectedVersion: 'guards-the-change' },
    },
  }),
  listAgentCards: clientOperation(agentCardApprovalsListContract, {
    listed: {
      asked: {
        credentialIds: (credentialIds, { agents, expired }) =>
          isOneOf(
            credentialIds,
            [...agents, ...expired].map(({ credentialId }) => credentialId),
          ),
      },
    },
  }),
  setAgentCard: clientOperation(agentCardApprovalsSetContract, {
    set: {
      asked: {
        credentialId: sameCredential,
        approvals: (approvals, { setting }) => setsApprovals(approvals, setting.approvals),
        expectedVersion: 'guards-the-change',
        carriedFrom: 'guards-the-change',
      },
    },
    version_conflict: {
      asked: {
        credentialId: sameCredential,
        approvals: 'answered-with-the-current-value',
        expectedVersion: 'guards-the-change',
        carriedFrom: 'guards-the-change',
      },
    },
    unknown_credential: 'names-no-subject',
    not_eligible: 'names-no-subject',
    end_time_out_of_range: 'names-no-subject',
    replaced_changed: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  readPolicy: clientOperation(policyReadContract, {
    policy: {
      asked: {
        revision: (asked, { revision }) => asked === undefined || revision === asked,
      },
    },
    unknown: 'names-no-subject',
  }),
  listStandingAuthorizations: clientOperation(standingAuthorizationListContract, {
    listed: { asked: page },
    clock_uncertain: 'names-no-subject',
    'invalid-request': 'names-no-subject',
  }),
  revokeStandingAuthorization: clientOperation(standingAuthorizationRevokeContract, {
    revoked: revokesGrant,
    already_revoked: revokesGrant,
    version_conflict: revokesGrant,
    unknown: 'names-no-subject',
  }),
  readValuation: clientOperation(valuationSettingsReadContract, {
    setting: 'asks-about-no-subject',
  }),
  disableParity: clientOperation(valuationParityDisableContract, {
    disabled: parityIsOff,
    already_disabled: parityIsOff,
    version_conflict: currentParity,
  }),
  readControls: clientOperation(capabilityControlsReadContract, {
    controls: {
      asked: {
        bindingIds: (bindingIds, { controls }) =>
          sameItems(
            bindingIds,
            controls.map(({ bindingId }) => bindingId),
          ),
      },
    },
  }),
  narrowControls: clientOperation(capabilityControlsNarrowContract, {
    narrowed: {
      asked: {
        bindingId: 'not-repeated',
        document: (asked, { document }) =>
          sameValue(
            document,
            withWorstPriceMargin(CapabilityControlsChangeDocumentSchema.parse(asked), document),
          ),
        expectedVersion: (expected, { version }) => version === expected + 1,
      },
    },
    version_conflict: currentControls,
    not_narrower: currentControls,
  }),
} as const;
