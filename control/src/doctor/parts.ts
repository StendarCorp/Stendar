import { ACTIONS_READ_SCOPE } from '../actions/operations.js';
import type { AgentCardApprovalsState } from '../authority/approval-settings/index.js';
import type { EmergencyPrincipal } from '../authority/emergency/index.js';
import {
  MESSAGING_CONFLICT_NEXT_STEP,
  MESSAGING_CONFLICT_REASONS,
  type MessagingConflictReason,
} from '../authority/messaging/index.js';
import { NO_OFF_HOST_APPROVAL_ROUTE_NOTICE } from '../authority/proposals/index.js';
import type { DoctorCauseRow, DoctorPartSource, DoctorStep } from './index.js';

const clockRow = (
  fields: Pick<DoctorCauseRow, 'cause' | 'needsAction' | 'step'>,
): DoctorCauseRow => ({
  partKind: 'clock',
  agent: { kind: 'any' },
  ...fields,
});

const clockRows = [
  clockRow({ cause: 'clock_trusted', needsAction: false, step: null }),
  clockRow({
    cause: 'clock_stabilizing',
    needsAction: false,
    step: { text: 'Wait about one minute.', secret: false, reverses: false },
  }),
  clockRow({
    cause: 'clock_behind',
    needsAction: true,
    step: { text: 'Correct the host clock.', secret: false, reverses: false },
  }),
];

const enrollmentRow = (
  fields: Pick<DoctorCauseRow, 'cause' | 'needsAction' | 'step'>,
): DoctorCauseRow => ({
  partKind: 'enrollment',
  agent: { kind: 'any' },
  ...fields,
});

const enrollmentRows = [
  enrollmentRow({ cause: 'enrolled', needsAction: false, step: null }),
  enrollmentRow({
    cause: 'enrollment_uninitialized',
    needsAction: true,
    step: {
      text: 'Run `stendar daemon stop`, then `stendar setup`.',
      secret: true,
      reverses: false,
    },
  }),
  enrollmentRow({
    cause: 'enrollment_pending',
    needsAction: true,
    step: { text: 'Finish `stendar setup`.', secret: true, reverses: false },
  }),
  enrollmentRow({
    cause: 'enrollment_recovery_required',
    needsAction: true,
    step: { text: 'Run `stendar recover`.', secret: true, reverses: false },
  }),
];

const ownerRows: readonly DoctorCauseRow[] = [
  {
    partKind: 'owner',
    cause: 'owner_confirmed',
    needsAction: false,
    step: null,
    agent: { kind: 'none' },
  },
  {
    partKind: 'owner',
    cause: 'owner_unresolved',
    needsAction: true,
    step: {
      text: 'Run `stendar owner select --code-fd <fd>` with one of your recovery codes, or `--state-proof` with none.',
      secret: true,
      reverses: false,
    },
    agent: { kind: 'none' },
  },
  {
    partKind: 'owner',
    cause: 'owner_unreachable',
    needsAction: true,
    step: {
      text: 'Run `stendar support-bundle <file>` and ask for support.',
      secret: false,
      reverses: false,
    },
    agent: { kind: 'none' },
  },
];

const familyRow = (cause: string): DoctorCauseRow => ({
  partKind: 'capability_family',
  cause,
  needsAction: false,
  step: null,
  agent: { kind: 'any' },
});

const capabilityRows = [familyRow('family_active'), familyRow('family_unavailable')];

const stepNeedingLogin = (text: string): DoctorCauseRow['step'] => ({
  text,
  secret: true,
  reverses: false,
});

const CONNECTIONS_READ_SCOPE = 'connections:read';

export const transferOverrideCause = 'key_connected_with_transfer_override';

const connectionRow = (
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({
  partKind: 'connection',
  cause,
  needsAction,
  step,
  agent: { kind: 'scope', scope: CONNECTIONS_READ_SCOPE },
});

const refreshStep = (lead: string): DoctorCauseRow['step'] => ({
  text: `${lead}\`stendar connections refresh <connection ID>\`, then run \`stendar doctor\` again.`,
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
});

const reconnectStep: DoctorCauseRow['step'] = {
  text: 'Run `stendar connections disconnect <connection ID>`, then `stendar connections add coinbase` with a new key.',
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
};

const replaceTransferKeyText =
  'create a key with only view and trade permission, on a dedicated portfolio. Then run `stendar connections disconnect <connection ID>` and `stendar connections add coinbase` with the new key.';

const replaceTransferKeyStep = (lead: string): DoctorCauseRow['step'] => ({
  text: `${lead}${replaceTransferKeyText}`,
  secret: true,
  reverses: false,
  placeholders: { '<connection ID>': 'subjectId' },
});

export const keyPermissionCauses = {
  withoutTransfer: 'key_without_transfer',
  withTransfer: 'key_with_transfer',
  transferUnreported: 'key_transfer_unreported',
} as const;

const keyPermissionsRow = (cause: string, step: DoctorCauseRow['step']): DoctorCauseRow => ({
  partKind: 'key_permissions',
  cause,
  needsAction: false,
  step,
  agent: { kind: 'none' },
});

const connectionRows = [
  connectionRow('connection_healthy', false, null),
  connectionRow('connection_unobserved', false, refreshStep('Run ')),
  connectionRow(
    'provider_unreachable',
    true,
    refreshStep("Check this machine's network, then run "),
  ),
  connectionRow('snapshot_too_large', true, {
    text: 'Send this report to support.',
    secret: false,
    reverses: false,
  }),
  connectionRow('observation_clock_uncertain', false, {
    text: 'The clock part gives the step.',
    secret: false,
    reverses: false,
  }),
  connectionRow('credential_rejected', true, reconnectStep),
  connectionRow('account_binding_mismatch', true, reconnectStep),
  connectionRow(
    'provider_permission_missing',
    false,
    stepNeedingLogin(
      'Create a key with trade permission, then disconnect and run `stendar connections add coinbase` with it.',
    ),
  ),
  {
    partKind: 'transfer_override',
    cause: transferOverrideCause,
    needsAction: false,
    step: replaceTransferKeyStep('Replace the key: '),
    agent: { kind: 'none' },
  } satisfies DoctorCauseRow,
  keyPermissionsRow(keyPermissionCauses.withoutTransfer, null),
  keyPermissionsRow(keyPermissionCauses.withTransfer, replaceTransferKeyStep('Replace the key: ')),
  keyPermissionsRow(
    keyPermissionCauses.transferUnreported,
    replaceTransferKeyStep("Check the key's permissions at the venue. If it can transfer, "),
  ),
  {
    partKind: 'pending_requests',
    cause: 'connection_requests_waiting',
    needsAction: false,
    step: { text: 'Run `stendar connections requests`.', secret: false, reverses: false },
    agent: { kind: 'none' },
  } satisfies DoctorCauseRow,
];

const connectionsListStep: DoctorStep = {
  text: 'Run `stendar connections list` to see every connection.',
  secret: false,
  reverses: false,
};

const connectionNotShown = {
  connection: connectionsListStep,
  key_permissions: connectionsListStep,
  transfer_override: connectionsListStep,
  pending_requests: { text: 'Run `stendar connections requests`.', secret: false, reverses: false },
} as const satisfies DoctorPartSource['notShown'];

const messagingRow = (
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({
  partKind: 'messaging_channel',
  cause,
  needsAction,
  step,
  agent: { kind: 'none' },
});

const messagingConflictStep = stepNeedingLogin(MESSAGING_CONFLICT_NEXT_STEP);

export const messagingConflictCause = (reason: MessagingConflictReason): string =>
  `messaging_conflict_${reason}`;

const messagingRows = [
  messagingRow(
    'messaging_awaiting_start',
    false,
    stepNeedingLogin(
      'Open the link that `stendar messaging telegram connect` printed and tap Start, or run that command again.',
    ),
  ),
  messagingRow(
    'messaging_awaiting_confirmation',
    false,
    stepNeedingLogin(
      'Run `stendar messaging telegram connect` again to confirm the Telegram account.',
    ),
  ),
  messagingRow(
    'messaging_active',
    false,
    stepNeedingLogin('Run `stendar messaging status` to see the decision mode.'),
  ),
  messagingRow(
    'messaging_poll_stale',
    true,
    stepNeedingLogin("Check this machine's network, then run `stendar doctor` again."),
  ),
  messagingRow('messaging_clock_uncertain', false, {
    text: 'The clock part gives the step.',
    secret: false,
    reverses: false,
  }),
  ...MESSAGING_CONFLICT_REASONS.map((reason) =>
    messagingRow(messagingConflictCause(reason), true, messagingConflictStep),
  ),
];

const relayRow = (
  partKind: 'relay' | 'paired_phone',
  cause: string,
  needsAction: boolean,
  step: DoctorCauseRow['step'],
): DoctorCauseRow => ({ partKind, cause, needsAction, step, agent: { kind: 'none' } });

const relayRows: readonly DoctorCauseRow[] = [
  relayRow('relay', 'relay_off', false, null),
  relayRow('relay', 'relay_idle', false, null),
  relayRow('relay', 'relay_connected', false, null),
  relayRow(
    'relay',
    'relay_connecting',
    true,
    stepNeedingLogin(
      "Check this machine's network and the relay address that `stendar relay status` shows, then run `stendar doctor` again.",
    ),
  ),
  relayRow(
    'relay',
    'relay_refused',
    true,
    stepNeedingLogin(
      'Run `stendar relay status` to see why the relay refused the daemon. For an admission refusal, run `stendar relay enable` again with the relay shared secret or admission token.',
    ),
  ),
  relayRow('paired_phone', 'phone_contacted', false, null),
  relayRow(
    'paired_phone',
    'phone_never_contacted',
    false,
    stepNeedingLogin(
      'Open the phone page on the phone while the relay is on. If it was paired on a browser whose storage was cleared, revoke it with `stendar relay devices revoke <channelId>` and pair it again with `stendar relay pair`.',
    ),
  ),
];

const offHostRouteRows: readonly DoctorCauseRow[] = [
  {
    partKind: 'approval_route',
    cause: 'no_off_host_approval_route',
    needsAction: true,
    step: {
      text: NO_OFF_HOST_APPROVAL_ROUTE_NOTICE,
      secret: true,
      reverses: false,
    },
    agent: { kind: 'none' },
  },
];

export const agentCardApprovalCauses = {
  on: 'agent_card_approvals_on',
  off: 'agent_card_approvals_off',
  ended: 'agent_card_approvals_ended',
  unknown: 'agent_card_approvals_unknown',
} as const satisfies Readonly<Record<AgentCardApprovalsState, string>>;

const agentCardApprovalRows: readonly DoctorCauseRow[] = Object.values(agentCardApprovalCauses).map(
  (cause) => ({
    partKind: 'agent_card_approvals',
    cause,
    needsAction: false,
    step: null,
    agent: { kind: 'none' },
  }),
);

type StopPlacedBy = EmergencyPrincipal['principalKind'];

export const emergencyStopCauses = {
  human: 'stop_by_human',
  agent: 'stop_by_agent',
  automation: 'stop_by_automation',
} as const satisfies Readonly<Record<StopPlacedBy, string>>;

const resumeWork: DoctorStep = {
  text: 'Run `stendar emergency resume --scope <scope>` when you want work to continue.',
  secret: false,
  reverses: true,
  placeholders: { '<scope>': 'subjectId' },
};

const emergencyStopRow = (placedBy: StopPlacedBy): DoctorCauseRow => ({
  partKind: 'emergency_stop',
  cause: emergencyStopCauses[placedBy],
  needsAction: placedBy !== 'human',
  step: resumeWork,
  agent: { kind: 'any' },
});

const emergencyStopRows: readonly DoctorCauseRow[] = [
  emergencyStopRow('human'),
  emergencyStopRow('agent'),
  emergencyStopRow('automation'),
];

const restartHoldRows: readonly DoctorCauseRow[] = [
  {
    partKind: 'restart_hold',
    cause: 'restart_hold_on',
    needsAction: false,
    step: {
      text: 'Run `stendar restart-hold set --off` when you want work to resume.',
      secret: false,
      reverses: true,
    },
    agent: { kind: 'none' },
  },
];

const listActions: DoctorStep = {
  text: 'Run `stendar actions list`.',
  secret: false,
  reverses: false,
};

const actionRows: readonly DoctorCauseRow[] = [
  {
    partKind: 'actions',
    cause: 'actions_awaiting_reconciliation',
    needsAction: true,
    step: listActions,
    agent: { kind: 'scope', scope: ACTIONS_READ_SCOPE },
  },
];

const listRequests: DoctorStep = {
  text: 'Run `stendar requests list`.',
  secret: false,
  reverses: false,
};

const authorityRows: readonly DoctorCauseRow[] = [
  {
    partKind: 'approval_route',
    cause: 'route_set',
    needsAction: false,
    step: null,
    agent: { kind: 'none' },
  },
  {
    partKind: 'approval_route',
    cause: 'route_missing',
    needsAction: true,
    step: {
      text: 'Run `stendar routes set global --primary self`.',
      secret: true,
      reverses: false,
    },
    agent: { kind: 'none' },
  },
  {
    partKind: 'pending_requests',
    cause: 'control_changes_waiting',
    needsAction: false,
    step: listRequests,
    agent: { kind: 'none' },
  },
];

export const doctorParts = {
  clock: { rows: clockRows, notShown: { clock: null } },
  enrollment: { rows: enrollmentRows, notShown: { enrollment: null } },
  owner: { rows: ownerRows, notShown: { owner: null } },
  capabilities: { rows: capabilityRows, notShown: { capability_family: null } },
  connections: { rows: connectionRows, notShown: connectionNotShown },
  messaging: {
    rows: messagingRows,
    notShown: {
      messaging_channel: {
        text: 'Run `stendar messaging status` to see every messaging channel.',
        secret: false,
        reverses: false,
      },
    },
  },
  relay: {
    rows: relayRows,
    notShown: {
      relay: {
        text: 'Run `stendar relay status` to see the relay.',
        secret: false,
        reverses: false,
      },
      paired_phone: {
        text: 'Run `stendar relay devices list` to see every paired phone.',
        secret: false,
        reverses: false,
      },
    },
  },
  approvalRoute: { rows: offHostRouteRows, notShown: { approval_route: null } },
  agentCardApprovals: {
    rows: agentCardApprovalRows,
    notShown: {
      agent_card_approvals: {
        text: 'Run `stendar credential list` to see card approvals for every agent.',
        secret: false,
        reverses: false,
      },
    },
  },
  emergencyStop: {
    rows: emergencyStopRows,
    notShown: {
      emergency_stop: {
        text: 'Run `stendar emergency list` to see every emergency stop.',
        secret: false,
        reverses: false,
      },
    },
  },
  restartHold: { rows: restartHoldRows, notShown: { restart_hold: null } },
  actions: { rows: actionRows, notShown: { actions: listActions } },
  authority: {
    rows: authorityRows,
    notShown: { approval_route: null, pending_requests: listRequests },
  },
} as const satisfies Readonly<Record<string, Omit<DoctorPartSource, 'read'>>>;
