import { LIVE_EXECUTION_DISCLOSURE } from '@stendar/control/authority/capability-controls';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { z } from 'zod';
import { replaceAt, valueAt } from './samples.js';

export type Fields = Readonly<Record<string, unknown>>;

export const FieldsSchema = z.record(z.string(), z.unknown());

export const withFields = (value: unknown, fields: Fields): unknown =>
  Object.entries(fields).reduce(
    (current, [path, field]) => replaceAt(current, path.split('.'), () => field),
    value,
  );

type Agreement = (answer: Fields) => Fields;

const within = (value: unknown, ...path: readonly string[]): unknown => valueAt(value, path);

const fixed =
  (fields: Fields): Agreement =>
  () =>
    fields;

const millisecondsOf = (timestamp: unknown): number => Date.parse(z.string().parse(timestamp));

const digested =
  (content: readonly string[], digest: string): Agreement =>
  (answer) => ({ [digest]: canonicalJsonSha256(within(answer, ...content)) });

const both =
  (...agreements: readonly Agreement[]): Agreement =>
  (answer) =>
    Object.assign({}, ...agreements.map((agreement) => agreement(answer))) as Fields;

const oneExpiry =
  (...request: readonly string[]): Agreement =>
  (answer) => ({
    [[...request, 'expiresAtMilliseconds'].join('.')]: millisecondsOf(
      within(answer, ...request, 'expiresAt'),
    ),
  });

const ended = (state: string, terminalCause: string): Fields => ({
  'action.state': state,
  'action.terminalCause': terminalCause,
});

const keyOfScope = (scope: unknown): string => {
  const { kind, principalKind, principalId, workspaceId, bindingId } = FieldsSchema.parse(scope);
  return [kind, principalKind, principalId, workspaceId, bindingId]
    .filter((part) => typeof part === 'string')
    .join(':');
};

const keyOfSelector = (selector: unknown): string =>
  Object.values(FieldsSchema.parse(selector)).join(':');

const prompted: Agreement = ({ request, prompt }) => {
  if (prompt === null) return {};
  const proposal = within(request, 'proposal');
  if (within(request, 'assignment') === null) return { prompt: null };
  return {
    'prompt.requestKind': within(proposal, 'kind'),
    'prompt.expiresAt': '2026-12-24T01:00:00.000Z',
    'request.expiresAt': '2026-12-24T01:00:00.000Z',
    'prompt.material': {
      ...FieldsSchema.parse(proposal),
      ...(within(proposal, 'kind') === 'change_capability_controls'
        ? { changes: { kind: 'not_compared' }, disclosures: [LIVE_EXECUTION_DISCLOSURE] }
        : {}),
    },
    'prompt.actor.kind': within(request, 'requester', 'principalKind'),
    'prompt.authorityRequested': within(request, 'category'),
  };
};

const decidedStates: Readonly<Record<string, string>> = {
  already_decided: 'accepted',
  approval_expired: 'approval_expired',
  requester_withdrawn: 'requester_withdrawn',
};

const requestStates = Object.fromEntries(
  [
    'authority.control-change.withdraw',
    'authority.decision.begin',
    'authority.decision.accept',
    'authority.decision.decline',
    'authority.routing.retry',
  ].flatMap((operationId) =>
    Object.entries(decidedStates).map(([kind, state]) => [
      `${operationId} ${kind}`,
      fixed({ 'request.state': state }),
    ]),
  ),
);

const decided: Agreement = ({ outcome }) => ({ 'request.state': outcome });

const offered = (state: string): Agreement =>
  both(digested(['offer', 'terms'], 'offer.termsDigest'), fixed({ 'offer.state': state }));

const agreements: Readonly<Record<string, Agreement>> = {
  ...requestStates,
  'action.cancel stopped': fixed(ended('cancelled', 'cancellation_requested')),
  'action.cancel requested': fixed({ 'request.state': 'awaiting_attempt' }),
  'action.cancel already_open': fixed({ 'request.state': 'pending' }),
  'action.cancel terminal': fixed(ended('denied', 'policy_denied')),
  'action.withdraw withdrawn': fixed(ended('cancelled', 'requester_withdrawn')),
  'authority.control-change.read visible': prompted,
  'authority.decision.accept decided': decided,
  'authority.decision.decline decided': decided,
  'authority.decision.begin begun': ({ prompt }) => ({
    expiresAt: within(prompt, 'challengeExpiresAt'),
    'prompt.requestKind': within(prompt, 'material', 'kind'),
  }),
  'authority.emergency.list emergency': (answer) => ({
    'restrictions.0.scopeKey': keyOfScope(within(answer, 'restrictions', '0', 'scope')),
  }),
  'authority.proposal-assignments.list listed': digested(
    ['proposals', '0', 'material'],
    'proposals.0.materialDigest',
  ),
  'authority.proposal-card.read asking': digested(['card', 'material'], 'card.materialDigest'),
  'authority.proposal-decision.begin begun': both(
    digested(['prompt', 'material'], 'prompt.disclosureDigest'),
    ({ prompt }) => ({ expiresAt: within(prompt, 'challengeExpiresAt') }),
  ),
  'authority.proposal-decision.decline decided': fixed({ state: 'denied' }),
  'authority.routes.list listed': (answer) => ({
    'routes.0.selectorKey': keyOfSelector(within(answer, 'routes', '0', 'selector')),
  }),
  'authority.standing-authorization.revoke revoked': fixed({ status: 'revoked' }),
  'authority.standing-authorization.revoke already_revoked': fixed({ status: 'revoked' }),
  'connections.enrollment-request.create accepted': oneExpiry('request'),
  'connections.enrollment-request.read visible': oneExpiry('request'),
  'connections.enrollment-request.list listed': oneExpiry('items', '0'),
  'connections.enrollment-request.withdraw accepted': oneExpiry('request'),
  'connections.enrollment-request.decline accepted': oneExpiry('request'),
  'connections.enrollment-request.fulfill failed': both(oneExpiry('request'), ({ reason }) => ({
    'request.lastFailureReason': reason,
  })),
  'exchange.plan planned': ({ preview, policyExpectation }) => ({
    validUntil: within(preview, 'validUntil'),
    readiness: [
      ...z.array(z.unknown()).parse(within(preview, 'readiness')),
      { control: { kind: 'standing_authorization' }, result: 'informative' },
      {
        control: {
          kind:
            within(policyExpectation, 'control') === 'default_decision'
              ? 'default_decision'
              : 'policy_rule',
        },
        result: 'informative',
      },
    ],
  }),
  'identity.self.read self': ({ recoveryCodeSet }) => ({
    recoveryCodeCount: recoveryCodeSet === null ? 0 : within(recoveryCodeSet, 'remainingCodeCount'),
  }),
  'identity.owner.association.revoke revoked': fixed({ 'association.state': 'revoked' }),
  'identity.owner.association.offer.preview previewed': digested(['terms'], 'termsDigest'),
  'identity.owner.association.offer.create offered': offered('pending'),
  'identity.owner.association.offer.inspect offered': offered('pending'),
  'identity.owner.association.offer.withdraw withdrawn': offered('withdrawn'),
  'identity.owner.association.offer.read found': digested(['offer', 'terms'], 'offer.termsDigest'),
  'identity.owner.association.offers.list listed': digested(
    ['offers', '0', 'terms'],
    'offers.0.termsDigest',
  ),
};

export const agreeing = (name: string, answer: unknown): unknown => {
  const agreement = agreements[name];
  return agreement === undefined
    ? answer
    : withFields(answer, agreement(FieldsSchema.parse(answer)));
};
