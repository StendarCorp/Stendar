import {
  offHostApprovalRoute,
  type ApprovalRouteChannel,
} from '@stendar/control/authority/proposals';
import type { RelayOperationPrograms } from '@stendar/control/authority/messaging';
import type { DoctorPartSource } from '@stendar/control/doctor';
import { doctorParts } from '@stendar/control/doctor/parts';
import { humanId, type HumanId } from '@stendar/control/identity';
import { Effect } from 'effect';
import type { AgentCardApprovalsReader } from './doctor-agent-card-approvals-part.js';

export const makeDoctorApprovalRoutePart = (input: {
  readonly systemInstall: boolean;
  readonly readMessagingChannels: (input: {
    readonly humanId: HumanId;
  }) => Effect.Effect<readonly ApprovalRouteChannel[], unknown>;
  readonly readAgentCardApprovals: AgentCardApprovalsReader;
  readonly readRelayStatus: RelayOperationPrograms['status'];
}): DoctorPartSource => ({
  ...doctorParts.approvalRoute,
  read: async (principal, time) => {
    if (!input.systemInstall || principal.kind !== 'human-session') return [];
    const channels = await Effect.runPromise(
      input.readMessagingChannels({ humanId: humanId(principal.humanId) }),
    );
    const agentCards = await Effect.runPromise(input.readAgentCardApprovals(time));
    const relay = await Effect.runPromise(
      input.readRelayStatus({ humanId: humanId(principal.humanId) }),
    );
    return offHostApprovalRoute({
      agentCards: agentCards.agents.map((agent) => agent.state),
      channels,
      relayEnabled: relay.relay.state === 'enabled',
    }) === 'none'
      ? [{ cause: 'no_off_host_approval_route', state: 'none' }]
      : [];
  },
});
