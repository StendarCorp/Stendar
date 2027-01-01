import { interpretRouteSelector } from '@stendar/control/authority';
import { proposesTheSameChange } from '@stendar/control/authority/control-changes';
import {
  controlChangeCreateContract,
  controlChangeCredentialReceiptContract,
  controlChangeRequestContracts,
  controlChangeSameTermsContract,
  grantsReadContract,
  issuanceSecretRevealContract,
  routesHistoryContract,
  routesListContract,
  routesReplaceContract,
} from '@stendar/control/authority/operations';
import { clientOperation } from '../operation.js';

const aboutRequest = (
  asked: { readonly requestId: string },
  { request }: { readonly request: { readonly id: string } },
): boolean => request.id === asked.requestId;

const aboutCredential = (
  asked: { readonly credentialId: string },
  output: { readonly credentialId: string },
): boolean => output.credentialId === asked.credentialId;

const decisionAnswers = {
  decided: aboutRequest,
  already_decided: aboutRequest,
  requester_withdrawn: aboutRequest,
  approval_expired: aboutRequest,
  action_stale: aboutRequest,
  assignment_stale: aboutRequest,
  challenge_expired: aboutRequest,
  unknown: 'names-no-subject',
  forbidden: 'names-no-subject',
  unsupported: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

export const controlChangeOperations = {
  create: clientOperation(controlChangeCreateContract, {
    accepted: (asked, { record, version, request }) =>
      record.recordId === request.id &&
      version.value === request.recordVersion &&
      proposesTheSameChange(asked.proposal, request.proposal),
    rejected: 'names-no-subject',
  }),
  previewSameTerms: clientOperation(controlChangeSameTermsContract, {
    previewed: 'names-no-subject',
    'invalid-request': 'names-no-subject',
  }),
  read: clientOperation(controlChangeRequestContracts.read, {
    visible: aboutRequest,
    unknown: 'names-no-subject',
  }),
  list: clientOperation(controlChangeRequestContracts.list, {
    listed: 'asks-about-no-subject',
    'invalid-request': 'asks-about-no-subject',
  }),
  withdraw: clientOperation(controlChangeRequestContracts.withdraw, {
    already_decided: aboutRequest,
    approval_expired: aboutRequest,
    requester_withdrawn: aboutRequest,
    unknown: 'names-no-subject',
    forbidden: 'names-no-subject',
  }),
  begin: clientOperation(controlChangeRequestContracts.begin, {
    begun: (asked, { prompt }) => prompt.requestId === asked.requestId,
    material_changed: aboutRequest,
    approval_expired: aboutRequest,
    requester_withdrawn: aboutRequest,
    already_decided: aboutRequest,
    assignment_stale: aboutRequest,
    unknown: 'names-no-subject',
    authentication_required: 'names-no-subject',
    challenge_limit: 'names-no-subject',
    challenge_capacity: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  accept: clientOperation(controlChangeRequestContracts.accept, decisionAnswers),
  decline: clientOperation(controlChangeRequestContracts.decline, decisionAnswers),
  retryRouting: clientOperation(controlChangeRequestContracts.retry, {
    already_decided: aboutRequest,
    approval_expired: aboutRequest,
    requester_withdrawn: aboutRequest,
    'assignment-exists': aboutRequest,
    stale: aboutRequest,
    unavailable: aboutRequest,
    assigned: aboutRequest,
    unknown: 'names-no-subject',
    forbidden: 'names-no-subject',
    'invalid-request': 'names-no-subject',
  }),
  readReceipt: clientOperation(controlChangeCredentialReceiptContract, {
    issued: 'names-another-subject',
    'not-issued': 'names-no-subject',
    pending: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  revealSecret: clientOperation(issuanceSecretRevealContract, {
    revealed: aboutCredential,
    already_revealed: aboutCredential,
    expired: aboutCredential,
    unknown: 'names-no-subject',
  }),
} as const;

type AskedSelector = Parameters<typeof interpretRouteSelector>[0];

const selectorKeyOf = (selector: AskedSelector): string | undefined => {
  const interpreted = interpretRouteSelector(selector);
  return interpreted.kind === 'supported' ? interpreted.selectorKey : undefined;
};

const aboutUnsupportedSelector = (
  { selector }: { readonly selector: AskedSelector },
  { selectorKind }: { readonly selectorKind: string },
): boolean => selector.kind === selectorKind;

export const routeOperations = {
  list: clientOperation(routesListContract, { listed: 'asks-about-no-subject' }),
  readHistory: clientOperation(routesHistoryContract, {
    history: ({ selector }, { revisions }) =>
      revisions.every(({ selectorKey }) => selectorKey === selectorKeyOf(selector)),
    'unsupported-selector': aboutUnsupportedSelector,
    'invalid-selector': 'names-no-subject',
  }),
  replace: clientOperation(routesReplaceContract, {
    replaced: ({ selector }, { selectorKey }) => selectorKey === selectorKeyOf(selector),
    'unsupported-selector': aboutUnsupportedSelector,
    'invalid-selector': 'names-no-subject',
    forbidden: 'names-no-subject',
    authentication_required: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  readGrants: clientOperation(grantsReadContract, { read: 'asks-about-no-subject' }),
} as const;
