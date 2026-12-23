import {
  commitProposalDecision,
  openProposal,
  proposalDecisionPreconditions,
} from '@stendar/control/coordination/proposal-decision';

declare const context: Parameters<typeof openProposal>[0];
declare const opening: Omit<Parameters<typeof openProposal>[1], 'whenStopped'>;
declare const check: Parameters<typeof proposalDecisionPreconditions>[1];
declare const commit: Parameters<typeof commitProposalDecision>[1];

openProposal(context, opening);
proposalDecisionPreconditions(context, {
  ...check,
  proposal: { action: check.proposal.action, assignment: check.proposal.assignment },
});
commitProposalDecision(context, {
  ...commit,
  ready: {
    proposal: commit.ready.proposal,
    humanId: commit.ready.humanId,
    outcome: 'approved_once',
    plan: commit.ready.plan,
    pinnedPolicyRevision: null,
  },
});
