import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { z } from 'zod';
import type { AnyClientOperation } from '../../src/operation.js';
import { agreeing, type Fields, FieldsSchema, withFields } from './agreeing-answers.js';
import { sampleAnswers, sampleEachAsked } from './samples.js';

export type { Fields } from './agreeing-answers.js';

type Pairing = (asked: Fields) => Fields | undefined;

const identifier = (prefix: string): string => `${prefix}_${'a'.repeat(32)}`;
const instant = '2026-12-24T01:00:00.000Z';
const binding = identifier('con');
const chosenByDaemon = { instant: '2026-12-31T01:00:00.000Z', margin: '0.75' };
const inRequest = { 'record.recordId': identifier('cer') };
const inConnection = { 'record.recordId': identifier('con') };
const credential = identifier('ncr');

const within = (asked: Fields, field: string): Fields => FieldsSchema.catch({}).parse(asked[field]);

const controlOfBinding = {
  kind: 'capability_control',
  bindingId: binding,
  field: 'liveExecutionEnabled',
};

const scopeKeys: Readonly<Record<string, string>> = {
  self: 'self:agent:same-subject',
  workspace: 'workspace:same-subject',
  connector: 'connector:same-subject',
  global: 'global',
};

const selectorKeys: Readonly<Record<string, string>> = {
  global: 'global',
  control_change_category: 'control_change_category:financial_authority',
};

const named = (value: unknown): string => z.string().parse(value);

const inScope: Pairing = (asked) => ({
  scopeKey: scopeKeys[named(within(asked, 'scope')['kind'])],
});

const supported =
  (field: string): Pairing =>
  (asked) => {
    const key = selectorKeys[named(within(asked, 'selector')['kind'])];
    return key === undefined ? undefined : { [field]: key };
  };

const unsupported: Pairing = (asked) => {
  const kind = named(within(asked, 'selector')['kind']);
  return Object.hasOwn(selectorKeys, kind) ? undefined : { selectorKind: kind };
};

const planned: Pairing = (asked) => {
  const amount = asked['quoteNotional'];
  const price = asked['limitPrice'] ?? asked['worstPrice'];
  const quantity = asked['quantity'] ?? '1';
  return {
    'preview.bindingId': binding,
    'preview.instrumentId': 'BTC-USD',
    'preview.orderType': asked['orderType'],
    'preview.quantity': quantity,
    'preview.priceBound': price ?? '0.5',
    'preview.priceBoundSetBy': price === undefined ? 'stendar' : 'caller',
    'preview.priceBoundQuote': price === undefined ? '0.5' : null,
    'preview.priceBoundMargin': price === undefined ? '0.5' : null,
    'preview.display.requestedQuoteNotional': amount ?? null,
    'preview.completion': asked['completion'] ?? { kind: 'exact', quantity },
  };
};

const recorded = (proposal: Fields): Fields => {
  if (proposal['kind'] === 'issue_credential')
    return { expiresAt: chosenByDaemon.instant, ...proposal };
  return proposal['kind'] === 'change_capability_controls'
    ? {
        ...proposal,
        document: { worstPriceMargin: chosenByDaemon.margin, ...within(proposal, 'document') },
      }
    : proposal;
};

const cardApprovals: Pairing = (asked) => {
  const { kind, cap, duration } = within(asked, 'approvals');
  if (kind === 'off') return { 'setting.approvals': { kind } };
  const ends: Readonly<Record<string, unknown>> = {
    no_end: null,
    milliseconds: chosenByDaemon.instant,
  };
  const { kind: length, endsAt } = FieldsSchema.parse(duration);
  return {
    'setting.approvals': { kind, cap, endsAt: endsAt ?? ends[named(length)] },
  };
};

const offeredTerms = (expiresAt: unknown): Fields => ({
  revision: 2,
  ownerId: 'same-subject',
  ownerAuthorityEpoch: 1,
  credentialId: credential,
  agentId: 'same-subject',
  credentialScopes: ['same-subject'],
  credentialExpiresAt: instant,
  access: 'unrestricted',
  expiresAt,
  ownerView: ['same-subject'],
  agentDisplayName: 'same-subject',
  credentialIssuedAt: 'same-subject',
});

const pairings: Readonly<Record<string, Pairing>> = {
  'action.propose accepted': () => ({ 'record.recordId': identifier('act') }),
  'action.restart-hold.clear cleared': () => ({ 'hold.held': false }),
  'authority.agent-card-approvals.set set': cardApprovals,
  'authority.approval-settings.set set': ({ value }) => ({ 'setting.value': value }),
  'authority.capability-controls.narrow narrowed': ({ document }) => ({
    document: { worstPriceMargin: chosenByDaemon.margin, ...FieldsSchema.parse(document) },
    version: 2,
  }),
  'authority.card-approval-cap.set set': ({ cap }) => ({
    setting: { kind: 'set', cap, version: 2 },
  }),
  'authority.control-change.create accepted': (asked) => ({
    'request.proposal': recorded(within(asked, 'proposal')),
  }),
  'authority.emergency.self-stop.disable set': () => ({ 'setting.enabled': false }),
  'authority.valuation-settings.disable-parity already_disabled': () => ({
    'setting.enabled': false,
  }),
  'authority.valuation-settings.disable-parity disabled': () => ({ 'setting.enabled': false }),
  'authority.emergency.resume resumed': inScope,
  'authority.emergency.stop stopped': inScope,
  'authority.emergency.stop needs_new_stop': inScope,
  'authority.emergency.stop nothing_recorded': inScope,
  'authority.proposal-decision.begin begun': () => ({ 'prompt.requestId': identifier('act') }),
  'authority.routes.history history': supported('revisions.0.selectorKey'),
  'authority.routes.history unsupported-selector': unsupported,
  'authority.routes.replace replaced': supported('selectorKey'),
  'authority.routes.replace unsupported-selector': unsupported,
  'connections.disconnect accepted': () => ({
    ...inConnection,
    'connection.state': 'disconnected',
  }),
  'connections.enrollment-request.claim accepted': () => inRequest,
  'connections.enrollment-request.create accepted': (asked) => ({
    ...inRequest,
    'request.kind': asked['kind'],
    'request.label': asked['label'] ?? null,
    'request.targetConnectionId': asked['targetConnectionId'] ?? null,
    'request.createdAt': instant,
    'request.expiresAt': '2026-12-24T01:00:00.001Z',
  }),
  'connections.enrollment-request.decline accepted': () => ({
    ...inRequest,
    'request.state': 'declined',
  }),
  'connections.enrollment-request.fulfill accepted': ({ acceptWithdrawalRisk }) => ({
    ...inConnection,
    'connection.transferOverride': acceptWithdrawalRisk === true,
    'connection.settlementAsset': 'USD',
  }),
  'connections.enrollment-request.fulfill failed': () => inRequest,
  'connections.enrollment-request.withdraw accepted': () => ({
    ...inRequest,
    'request.state': 'withdrawn',
  }),
  'connections.observe accepted': () => inConnection,
  'exchange.plan planned': planned,
  'exchange.plan blocked': () => ({ 'blocker.control': controlOfBinding }),
  'exchange.quote.read blocked': () => ({ 'blocker.control': controlOfBinding }),
  'exchange.quote.read quote': () => ({ instrumentId: 'BTC-USD' }),
  'identity.credentials.list credentials': (asked) =>
    within(asked, 'only')['kind'] === 'agent-name' ? undefined : {},
  'identity.credentials.list credentials-under-name': (asked) => {
    const { kind, osAccount } = within(asked, 'only');
    return kind === 'agent-name'
      ? { 'credentials.0.osAccount': osAccount ?? undefined }
      : undefined;
  },
  'identity.owner.association.create created': ({ expiresAt, scopes }) => ({
    'association.credentialId': credential,
    'association.expiresAt': expiresAt,
    'association.scopes': scopes,
  }),
  'identity.owner.association.offer.create offered': ({ expiresAt }) => ({
    'offer.terms': offeredTerms(expiresAt),
  }),
  'identity.owner.association.offer.preview previewed': ({ expiresAt }) => ({
    'terms.credentialId': credential,
    'terms.expiresAt': expiresAt,
  }),
  'identity.owner.association.restrict restricted': ({ expiresAt, scopes }) => ({
    ...(expiresAt === undefined ? {} : { 'association.expiresAt': expiresAt }),
    ...(scopes === undefined ? {} : { 'association.scopes': scopes }),
  }),
  'identity.owner.association.offers.list listed': () => ({
    'offers.0.terms.credentialId': credential,
  }),
  'relay.enable enabled': (asked) => ({
    relay: { url: 'wss://example.com/', ...within(asked, 'relay') },
  }),
};

const traded = { baseAsset: 'BTC', bindingId: binding };
const askedInstead: Readonly<Record<string, (asked: Fields) => Fields>> = {
  'exchange.plan': () => traded,
  'exchange.quote.read': () => traded,
  'identity.owner.association.offer.create': ({ expiresAt }) => ({
    termsDigest: canonicalJsonSha256(offeredTerms(expiresAt)),
  }),
};

const minted: ReadonlySet<string> = new Set(['idempotencyKey', 'callerRequestId']);

export const withMintedFields = ({ contract }: AnyClientOperation, asked: unknown): Fields => ({
  ...FieldsSchema.parse(asked),
  ...(contract.execution.kind === 'durable'
    ? { idempotencyKey: 'key-1', callerRequestId: 'request-1' }
    : {}),
});

export const askedVariants = ({ contract }: AnyClientOperation): readonly Fields[] =>
  sampleEachAsked(contract.input).map((sample) =>
    Object.fromEntries(
      Object.entries({
        ...FieldsSchema.parse(sample),
        ...askedInstead[contract.operationId]?.(FieldsSchema.parse(sample)),
      }).filter(([name]) => !minted.has(name)),
    ),
  );

export interface SampledPair {
  readonly name: string;
  readonly kind: string;
  readonly asked: Fields;
  readonly answer: unknown;
}

export const sampledPairs = (operation: AnyClientOperation): readonly SampledPair[] =>
  sampleAnswers(operation.contract.output).flatMap(({ kind = 'answer', forms }) => {
    const name = `${operation.contract.operationId} ${kind}`;
    return askedVariants(operation)
      .flatMap((asked) => {
        const fields = (pairings[name] ?? (() => ({})))(asked);
        return fields === undefined ? [] : [{ asked, fields }];
      })
      .flatMap(({ asked, fields }, variant) =>
        (variant === 0 ? forms : forms.slice(0, 1)).map((form) => ({
          name,
          kind,
          asked,
          answer: agreeing(name, withFields(form, fields)),
        })),
      );
  });
