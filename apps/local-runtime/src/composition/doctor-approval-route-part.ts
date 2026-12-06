import {
  NO_OFF_HOST_APPROVAL_ROUTE_NOTICE,
  offHostApprovalRouteExists,
  type ApprovalRouteChannel,
} from '@stendar/control/authority/proposals';
import type { RelayOperationPrograms } from '@stendar/control/authority/messaging';
import type { DoctorCauseRow, DoctorPartSource } from '@stendar/control/doctor';
import { humanId, type HumanId } from '@stendar/control/identity';
import { Effect } from 'effect';
import type { AgentCardApprovalsReader } from './doctor-agent-card-approvals-part.js';

const rows: readonly DoctorCauseRow[] = [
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

export const makeDoctorApprovalRoutePart = (input: {
  readonly systemInstall: boolean;
  readonly readMessagingChannels: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<readonly ApprovalRouteChannel[], unknown>;
  readonly readAgentCardApprovals: AgentCardApprovalsReader;
  readonly readRelayStatus: RelayOperationPrograms['status'];
}): DoctorPartSource => ({
  rows,
  read: async (principal) => {
    if (!input.systemInstall || principal.kind !== 'human-session') return [];
    const channels = await Effect.runPromise(
      input.readMessagingChannels({ humanId: humanId(principal.humanId) }),
    );
    const agentCards = await Effect.runPromise(input.readAgentCardApprovals());
    if (agentCards.kind === 'clock_uncertain') return [];
    const relay = await Effect.runPromise(
      input.readRelayStatus({ humanId: humanId(principal.humanId) }),
    );
    return offHostApprovalRouteExists({
      agentCards: agentCards.agents.map((agent) => agent.state),
      channels,
      relayEnabled: relay.relay.state === 'enabled',
    })
      ? []
      : [{ cause: 'no_off_host_approval_route', state: 'none' }];
  },
});
