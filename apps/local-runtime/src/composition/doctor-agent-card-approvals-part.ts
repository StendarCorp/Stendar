import {
  agentCardApprovalsText,
  type AgentCardApprovals,
  type AgentCardApprovalsState,
} from '@stendar/control/authority/approval-settings';
import {
  DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH,
  type DoctorCauseRow,
  type DoctorPartObservation,
  type DoctorPartSource,
} from '@stendar/control/doctor';
import { Effect } from 'effect';

export type AgentCardApprovalsReader = () => Effect.Effect<
  | {
      readonly kind: 'listed';
      readonly agents: readonly {
        readonly credentialId: string;
        readonly displayName: string;
        readonly approvals: AgentCardApprovals;
        readonly state: AgentCardApprovalsState;
      }[];
    }
  | { readonly kind: 'clock_uncertain' },
  unknown
>;

const causes = {
  on: 'agent_card_approvals_on',
  off: 'agent_card_approvals_off',
  ended: 'agent_card_approvals_ended',
} as const satisfies Readonly<Record<AgentCardApprovalsState, string>>;

const rows: readonly DoctorCauseRow[] = Object.values(causes).map((cause) => ({
  partKind: 'agent_card_approvals',
  cause,
  needsAction: false,
  step: null,
  agent: { kind: 'none' },
}));

const labelOf = (displayName: string, setting: string): string => {
  const room = DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH - setting.length - 2;
  if (room <= 0) return setting.slice(0, DOCTOR_PART_SUBJECT_MAXIMUM_LENGTH);
  return `${displayName.slice(0, room)}: ${setting}`;
};

export const makeDoctorAgentCardApprovalsPart = (input: {
  readonly readAgentCardApprovals: AgentCardApprovalsReader;
}): DoctorPartSource => ({
  rows,
  read: async (principal) => {
    if (principal.kind !== 'human-session') return [];
    const listed = await Effect.runPromise(input.readAgentCardApprovals());
    if (listed.kind === 'clock_uncertain') return [];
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
