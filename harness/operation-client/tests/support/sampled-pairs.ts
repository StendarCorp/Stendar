import { z } from 'zod';
import { replaceAt, sampleAnswers, sampleAsked, type SampledAnswer } from './samples.js';

type Fields = Readonly<Record<string, unknown>>;

interface Mismatch {
  readonly asked?: Fields;
  readonly answer?: Fields;
}

interface Pairing {
  readonly asked?: Fields;
  readonly answer?: Fields;
  readonly mismatch?: Mismatch;
}

const identifier = (prefix: string): string => `${prefix}_${'a'.repeat(32)}`;
const request = { 'record.recordId': identifier('cer') };
const connection = { 'record.recordId': identifier('con') };
const credential = identifier('ncr');
const instant = '2026-12-24T01:00:00.000Z';
const tradedPair = { baseAsset: 'BTC', quoteAsset: 'USD' };
const otherSelector = {
  mismatch: { asked: { selector: { kind: 'control_change_category', category: 'policy' } } },
};
const unsupportedSelector = {
  asked: { selector: { kind: 'account', accountId: 'account-1' } },
  answer: { selectorKind: 'account' },
  mismatch: { asked: { selector: { kind: 'global' } } },
};

const pairings: Readonly<Record<string, Pairing>> = {
  'action.propose accepted': { answer: { 'record.recordId': identifier('act') } },
  'action.restart-hold.clear cleared': { answer: { 'hold.held': false } },
  'authority.agent-card-approvals.set set': {
    asked: {
      approvals: {
        kind: 'on',
        cap: { kind: 'bounded', amount: '10' },
        duration: { kind: 'until', endsAt: instant },
      },
    },
    answer: {
      'setting.approvals': {
        kind: 'on',
        cap: { kind: 'bounded', amount: '10' },
        endsAt: instant,
      },
    },
  },
  'authority.capability-controls.narrow narrowed': { answer: { version: 2 } },
  'authority.card-approval-cap.set set': {
    asked: { cap: { kind: 'bounded', amount: '10' } },
    answer: { setting: { kind: 'set', cap: { kind: 'bounded', amount: '10' }, version: 2 } },
  },
  'authority.emergency.self-stop.disable set': { answer: { 'setting.enabled': false } },
  'authority.valuation-settings.disable-parity already_disabled': {
    answer: { 'setting.enabled': false },
  },
  'authority.valuation-settings.disable-parity disabled': { answer: { 'setting.enabled': false } },
  'authority.emergency.resume resumed': { answer: { scopeKey: 'self:agent:same-subject' } },
  'authority.emergency.stop stopped': { answer: { scopeKey: 'self:agent:same-subject' } },
  'authority.emergency.stop needs_new_stop': { answer: { scopeKey: 'self:agent:same-subject' } },
  'authority.emergency.stop nothing_recorded': { answer: { scopeKey: 'self:agent:same-subject' } },
  'authority.proposal-decision.begin begun': { answer: { 'prompt.requestId': identifier('act') } },
  'authority.routes.history history': {
    answer: { 'revisions.0.selectorKey': 'global' },
    ...otherSelector,
  },
  'authority.routes.history unsupported-selector': unsupportedSelector,
  'authority.routes.replace replaced': { answer: { selectorKey: 'global' }, ...otherSelector },
  'authority.routes.replace unsupported-selector': unsupportedSelector,
  'connections.disconnect accepted': {
    answer: { ...connection, 'connection.state': 'disconnected' },
  },
  'connections.disconnect rejected': {
    mismatch: {
      answer: {
        actions: Array.from({ length: 2 }, () => ({
          actionId: identifier('act'),
          state: 'executing',
        })),
      },
    },
  },
  'connections.enrollment-request.claim accepted': { answer: request },
  'connections.enrollment-request.create accepted': {
    answer: { ...request, 'request.targetConnectionId': null },
  },
  'connections.enrollment-request.decline accepted': {
    answer: { ...request, 'request.state': 'declined' },
  },
  'connections.enrollment-request.fulfill failed': { answer: request },
  'connections.enrollment-request.withdraw accepted': {
    answer: { ...request, 'request.state': 'withdrawn' },
  },
  'connections.observe accepted': { answer: connection },
  'exchange.plan planned': {
    asked: tradedPair,
    answer: { 'preview.instrumentId': 'BTC-USD' },
    mismatch: { asked: { baseAsset: 'ETH' } },
  },
  'exchange.quote.read quote': {
    asked: tradedPair,
    answer: { instrumentId: 'BTC-USD' },
    mismatch: { answer: { instrumentId: 'ETH-USD' } },
  },
  'identity.credentials.list credentials-under-name': {
    asked: {
      only: {
        kind: 'agent-name',
        displayName: 'Porter',
        osAccount: { uid: 1, name: 'same-subject' },
      },
    },
    mismatch: { asked: { only: { kind: 'credential-ids', credentialIds: [credential] } } },
  },
  'identity.owner.association.create created': {
    answer: { 'association.credentialId': credential },
  },
  'identity.owner.association.offer.create offered': {
    answer: { 'offer.terms.credentialId': credential, 'offer.terms.expiresAt': instant },
  },
  'identity.owner.association.offer.preview previewed': {
    answer: { 'terms.credentialId': credential, 'terms.expiresAt': instant },
  },
  'identity.owner.association.offers.list listed': {
    answer: { 'offers.0.terms.credentialId': credential },
  },
};

const withFields = (value: unknown, fields: Fields = {}): unknown =>
  Object.entries(fields).reduce(
    (current, [path, field]) => replaceAt(current, path.split('.'), () => field),
    value,
  );

const FieldsSchema = z.record(z.string(), z.unknown());

interface Sampled {
  readonly contract: {
    readonly operationId: string;
    readonly input: z.ZodType;
    readonly output: z.ZodType;
  };
}

export interface SampledPair {
  readonly name: string;
  readonly sampled: SampledAnswer;
  readonly asked: Fields;
  readonly answer: unknown;
  readonly mismatch?: { readonly asked: Fields; readonly answer: unknown; readonly of: Mismatch };
}

const minted: ReadonlySet<string> = new Set(['idempotencyKey', 'callerRequestId']);

const askedOf = ({ contract }: Sampled): Fields =>
  Object.fromEntries(
    Object.entries(FieldsSchema.parse(sampleAsked(contract.input))).filter(
      ([name]) => !minted.has(name),
    ),
  );

export const sampledPairs = (operation: Sampled): readonly SampledPair[] =>
  sampleAnswers(operation.contract.output).map((sampled) => {
    const name = `${operation.contract.operationId} ${sampled.kind ?? 'answer'}`;
    const pairing = pairings[name];
    const asked = FieldsSchema.parse(withFields(askedOf(operation), pairing?.asked));
    const answer = withFields(sampled.output, pairing?.answer);
    const of = pairing?.mismatch;
    return {
      name,
      sampled,
      asked,
      answer,
      ...(of === undefined
        ? {}
        : {
            mismatch: {
              asked: FieldsSchema.parse(withFields(asked, of.asked)),
              answer: withFields(answer, of.answer),
              of,
            },
          }),
    };
  });
