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
import { signed, signedInSession } from './reasons.js';

const sameRequest = (
  requestId: string,
  { request }: { readonly request: { readonly id: string } },
): boolean => request.id === requestId;

const aboutRequest = { asked: { requestId: sameRequest } };

const begins = { sessionId: 'proves-the-caller', proof: 'proves-the-caller' } as const;

const beginsAbout = { asked: { ...begins, requestId: sameRequest } } as const;

const expects = {
  expectedRecordVersion: 'guards-the-change',
  expectedRevisionDigest: 'guards-the-change',
} as const;

const decides = {
  ...signedInSession,
  ...expects,
  expectedAssignmentVersion: 'guards-the-change',
  requestId: sameRequest,
} as const;

const acceptsAbout = { asked: decides };
const declinesAbout = { asked: { ...decides, outcome: 'not-repeated' } } as const;
const routesAbout = { asked: { ...expects, requestId: sameRequest } } as const;

const undecided = {
  unknown: 'names-no-subject',
  forbidden: 'names-no-subject',
  unsupported: 'names-no-subject',
  authentication_required: 'names-no-subject',
  clock_uncertain: 'names-no-subject',
} as const;

const credentialShown = {
  asked: {
    credentialId: (credentialId: string, output: { readonly credentialId: string }) =>
      output.credentialId === credentialId,
  },
};

export const controlChangeOperations = {
  create: clientOperation(controlChangeCreateContract, {
    accepted: {
      asked: {
        proposal: (proposal, { request }) => proposesTheSameChange(proposal, request.proposal),
      },
      itself: ({ record, version, request }) =>
        record.recordId === request.id && version.value === request.recordVersion,
    },
    rejected: 'names-no-subject',
  }),
  previewSameTerms: clientOperation(controlChangeSameTermsContract, {
    previewed: { asked: { proposal: 'not-repeated' } },
    'invalid-request': 'names-no-subject',
  }),
  read: clientOperation(controlChangeRequestContracts.read, {
    visible: aboutRequest,
    unknown: 'names-no-subject',
  }),
  list: clientOperation(controlChangeRequestContracts.list, {
    listed: { asked: { cursor: 'selects-the-page' } },
    'invalid-request': 'names-no-subject',
  }),
  withdraw: clientOperation(controlChangeRequestContracts.withdraw, {
    already_decided: aboutRequest,
    approval_expired: aboutRequest,
    requester_withdrawn: aboutRequest,
    unknown: 'names-no-subject',
    forbidden: 'names-no-subject',
  }),
  begin: clientOperation(controlChangeRequestContracts.begin, {
    begun: {
      asked: { ...begins, requestId: (requestId, { prompt }) => prompt.requestId === requestId },
    },
    material_changed: beginsAbout,
    approval_expired: beginsAbout,
    requester_withdrawn: beginsAbout,
    already_decided: beginsAbout,
    assignment_stale: beginsAbout,
    unknown: 'names-no-subject',
    authentication_required: 'names-no-subject',
    challenge_limit: 'names-no-subject',
    challenge_capacity: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  accept: clientOperation(controlChangeRequestContracts.accept, {
    ...undecided,
    decided: acceptsAbout,
    already_decided: acceptsAbout,
    requester_withdrawn: acceptsAbout,
    approval_expired: acceptsAbout,
    action_stale: acceptsAbout,
    assignment_stale: acceptsAbout,
    challenge_expired: acceptsAbout,
  }),
  decline: clientOperation(controlChangeRequestContracts.decline, {
    ...undecided,
    decided: declinesAbout,
    already_decided: declinesAbout,
    requester_withdrawn: declinesAbout,
    approval_expired: declinesAbout,
    action_stale: declinesAbout,
    assignment_stale: declinesAbout,
    challenge_expired: declinesAbout,
  }),
  retryRouting: clientOperation(controlChangeRequestContracts.retry, {
    already_decided: routesAbout,
    approval_expired: routesAbout,
    requester_withdrawn: routesAbout,
    'assignment-exists': routesAbout,
    stale: routesAbout,
    unavailable: routesAbout,
    assigned: routesAbout,
    unknown: 'names-no-subject',
    forbidden: 'names-no-subject',
    'invalid-request': 'names-no-subject',
  }),
  readReceipt: clientOperation(controlChangeCredentialReceiptContract, {
    issued: { asked: { requestId: 'not-repeated' } },
    'not-issued': { asked: { requestId: 'not-repeated' } },
    pending: 'names-no-subject',
    unknown: 'names-no-subject',
  }),
  revealSecret: clientOperation(issuanceSecretRevealContract, {
    revealed: credentialShown,
    already_revealed: credentialShown,
    expired: credentialShown,
    unknown: 'names-no-subject',
  }),
} as const;

type AskedSelector = Parameters<typeof interpretRouteSelector>[0];

const selectorKeyOf = (selector: AskedSelector): string | undefined => {
  const interpreted = interpretRouteSelector(selector);
  return interpreted.kind === 'supported' ? interpreted.selectorKey : undefined;
};

const sameSelectorKind = (
  selector: AskedSelector,
  { selectorKind }: { readonly selectorKind: string },
): boolean => selector.kind === selectorKind;

const replaces = {
  ...signed,
  primaryHumanId: 'not-repeated',
  fallback: 'not-repeated',
  expectedRevision: 'guards-the-change',
} as const;

export const routeOperations = {
  list: clientOperation(routesListContract, { listed: 'asks-about-no-subject' }),
  readHistory: clientOperation(routesHistoryContract, {
    history: {
      asked: {
        selector: (selector, { revisions }) =>
          revisions.every(({ selectorKey }) => selectorKey === selectorKeyOf(selector)),
      },
    },
    'unsupported-selector': { asked: { selector: sameSelectorKind } },
    'invalid-selector': 'names-no-subject',
  }),
  replace: clientOperation(routesReplaceContract, {
    replaced: {
      asked: {
        ...replaces,
        selector: (selector, { selectorKey }) => selectorKey === selectorKeyOf(selector),
      },
    },
    'unsupported-selector': { asked: { ...replaces, selector: sameSelectorKind } },
    'invalid-selector': 'names-no-subject',
    forbidden: 'names-no-subject',
    authentication_required: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  readGrants: clientOperation(grantsReadContract, { read: 'asks-about-no-subject' }),
} as const;
