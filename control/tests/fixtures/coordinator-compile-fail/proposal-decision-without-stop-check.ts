import {
  commitProposalDecision,
  openProposal,
  proposalDecisionPreconditions,
  type AwaitingProposal,
} from '@stendar/control/coordination/proposal-decision';

declare const context: Parameters<typeof openProposal>[0];
declare const opening: Omit<Parameters<typeof openProposal>[1], 'whenStopped'>;
declare const check: Parameters<typeof proposalDecisionPreconditions>[1];
declare const commit: Parameters<typeof commitProposalDecision>[1];
declare const onlyViewed: AwaitingProposal<'view'>;

openProposal(context, opening);
proposalDecisionPreconditions(context, {
  ...check,
  proposal: {
    intent: 'approved_once',
    action: check.proposal.action,
    assignment: check.proposal.assignment,
    plan: check.proposal.plan,
    stop: { kind: 'none' },
  },
});
proposalDecisionPreconditions(context, { ...check, proposal: onlyViewed });
commitProposalDecision(context, {
  ...commit,
  ready: {
    proposal: commit.ready.proposal,
    humanId: commit.ready.humanId,
    pinnedPolicyRevision: null,
  },
});
