import type { InvocationDispatchResult } from '@stendar/control/contracts/domain-envelopes';
import {
  beginsOneProposalDecision,
  digestsItsMaterial,
  keysItsScope,
  statesOneProposalDecision,
  statesOneRevocation,
} from '@stendar/control/authority/financial-operations';
import {
  beginsOneDecision,
  keysItsSelector,
  promptsForItsRequest,
  statesOneRequestState,
} from '@stendar/control/authority/operations';
import { expect } from 'vitest';

interface Agreement {
  agrees(output: unknown): boolean;
}

const every =
  <Item>(list: string, agrees: (item: Item) => boolean) =>
  (output: Readonly<Record<string, readonly Item[]>>): boolean =>
    (output[list] ?? []).every(agrees);

const ofRequest = {
  already_decided: statesOneRequestState,
  approval_expired: statesOneRequestState,
  requester_withdrawn: statesOneRequestState,
  material_changed: statesOneRequestState,
  assignment_stale: statesOneRequestState,
  action_stale: statesOneRequestState,
  challenge_expired: statesOneRequestState,
  decided: statesOneRequestState,
  assigned: statesOneRequestState,
  'assignment-exists': statesOneRequestState,
  stale: statesOneRequestState,
  unavailable: statesOneRequestState,
};

const agreements: Readonly<Record<string, Readonly<Record<string, Agreement['agrees']>>>> = {
  'authority.control-change.read': { visible: promptsForItsRequest },
  'authority.control-change.withdraw': ofRequest,
  'authority.decision.begin': { ...ofRequest, begun: beginsOneDecision },
  'authority.decision.accept': ofRequest,
  'authority.decision.decline': ofRequest,
  'authority.routing.retry': ofRequest,
  'authority.routes.list': { listed: every('routes', keysItsSelector) },
  'authority.emergency.list': { emergency: every('restrictions', keysItsScope) },
  'authority.standing-authorization.revoke': {
    revoked: statesOneRevocation,
    already_revoked: statesOneRevocation,
    version_conflict: statesOneRevocation,
  },
  'authority.proposal-assignments.list': { listed: every('proposals', digestsItsMaterial) },
  'authority.proposal-decision.begin': { begun: beginsOneProposalDecision },
  'authority.proposal-decision.approve': { decided: statesOneProposalDecision },
  'authority.proposal-decision.decline': { decided: statesOneProposalDecision },
};

export const agreeing = (
  operationId: string,
  result: InvocationDispatchResult,
): InvocationDispatchResult => {
  if (result.kind !== 'normalized-result') return result;
  const kind = String((result.output as { readonly kind?: unknown }).kind);
  const agrees = agreements[operationId]?.[kind];
  if (agrees !== undefined) {
    expect(agrees(result.output), `${operationId} ${kind} agrees with itself`).toBe(true);
  }
  return result;
};
