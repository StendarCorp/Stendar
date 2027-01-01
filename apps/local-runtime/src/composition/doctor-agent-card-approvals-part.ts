import {
  agentCardApprovalsText,
  type AgentCardApprovalsListed,
} from '@stendar/control/authority/approval-settings';
import {
  DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH,
  type DoctorPartObservation,
  type DoctorPartSource,
} from '@stendar/control/doctor';
import { agentCardApprovalCauses, doctorParts } from '@stendar/control/doctor/parts';
import type { TrustedTimeObservation } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

export type AgentCardApprovalsReader = (
  time: TrustedTimeObservation,
) => Effect.Effect<Pick<AgentCardApprovalsListed, 'kind' | 'agents'>, unknown>;

const labelOf = (displayName: string, setting: string): string => {
  const room = DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH - setting.length - 2;
  if (room <= 0) return setting.slice(0, DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH);
  return `${displayName.slice(0, room)}: ${setting}`;
};

export const makeDoctorAgentCardApprovalsPart = (input: {
  readonly readAgentCardApprovals: AgentCardApprovalsReader;
}): DoctorPartSource => ({
  ...doctorParts.agentCardApprovals,
  read: async (principal, time) => {
    if (principal.kind !== 'human-session') return [];
    const listed = await Effect.runPromise(input.readAgentCardApprovals(time));
    return listed.agents.map(
      (agent): DoctorPartObservation => ({
        cause: agentCardApprovalCauses[agent.state],
        state: agent.state,
        subjectId: agent.credentialId,
        subjectLabel: labelOf(agent.displayName, agentCardApprovalsText(agent)),
      }),
    );
  },
});
