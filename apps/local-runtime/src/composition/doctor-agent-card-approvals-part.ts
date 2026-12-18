import {
  agentCardApprovalsText,
  type AgentCardApprovalsListed,
  type AgentCardApprovalsState,
} from '@stendar/control/authority/approval-settings';
import {
  DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH,
  type DoctorCauseRow,
  type DoctorPartObservation,
  type DoctorPartSource,
} from '@stendar/control/doctor';
import type { TrustedTimeObservation } from '@stendar/control/lifecycle';
import { Effect } from 'effect';

export type AgentCardApprovalsReader = (
  time: TrustedTimeObservation,
) => Effect.Effect<Pick<AgentCardApprovalsListed, 'kind' | 'agents'>, unknown>;

const causes = {
  on: 'agent_card_approvals_on',
  off: 'agent_card_approvals_off',
  ended: 'agent_card_approvals_ended',
  unknown: 'agent_card_approvals_unknown',
} as const satisfies Readonly<Record<AgentCardApprovalsState, string>>;

const rows: readonly DoctorCauseRow[] = Object.values(causes).map((cause) => ({
  partKind: 'agent_card_approvals',
  cause,
  needsAction: false,
  step: null,
  agent: { kind: 'none' },
}));

const labelOf = (displayName: string, setting: string): string => {
  const room = DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH - setting.length - 2;
  if (room <= 0) return setting.slice(0, DOCTOR_PART_SUBJECT_LABEL_MAXIMUM_LENGTH);
  return `${displayName.slice(0, room)}: ${setting}`;
};

export const makeDoctorAgentCardApprovalsPart = (input: {
  readonly readAgentCardApprovals: AgentCardApprovalsReader;
}): DoctorPartSource => ({
  rows,
  notShown: {
    agent_card_approvals: {
      text: 'Run `stendar credential list` to see card approvals for every agent.',
      secret: false,
      reverses: false,
    },
  },
  read: async (principal, time) => {
    if (principal.kind !== 'human-session') return [];
    const listed = await Effect.runPromise(input.readAgentCardApprovals(time));
    return listed.agents.map(
      (agent): DoctorPartObservation => ({
        cause: causes[agent.state],
        state: agent.state,
        subjectId: agent.credentialId,
        subjectLabel: labelOf(agent.displayName, agentCardApprovalsText(agent)),
      }),
    );
  },
});
