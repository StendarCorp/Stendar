import { describe, expect, it } from 'vitest';
import { exchangeOperations } from '../src/operations/exchange.js';

const order = {
  accountId: 'primary',
  bindingId: `con_${'1'.repeat(32)}`,
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  executionPosture: 'live_rail',
  timeInForce: 'good_til_cancelled',
};

const policyReadiness = [
  { control: { kind: 'standing_authorization' }, result: 'informative' },
  { control: { kind: 'default_decision' }, result: 'informative' },
];

const capabilityOf = (bindingId: string) => ({
  control: { kind: 'capability_control', bindingId, field: 'liveExecutionEnabled' },
  result: 'pass',
});

const planFor = (preview: object) => ({
  kind: 'planned',
  planId: `pln_${'a'.repeat(32)}`,
  planDigest: 'b'.repeat(64),
  validUntil: '2026-12-24T01:00:00.000Z',
  policyExpectation: {
    revision: 1,
    decision: 'approval_required',
    ruleName: null,
    control: 'default_decision',
  },
  readiness: policyReadiness,
  preview: {
    revision: 'exchange-preview.v2',
    instrumentId: 'BTC-USD',
    side: 'buy',
    quantity: '0.5',
    orderType: 'limit',
    priceBound: '50000',
    priceBoundSetBy: 'caller',
    priceBoundQuote: null,
    priceBoundMargin: null,
    estimatedPrice: '49000',
    feeBound: '10',
    worstCaseNotional: '25010',
    completion: { kind: 'exact', quantity: '0.5' },
    validUntil: '2026-12-24T01:00:00.000Z',
    executionPosture: 'live_rail',
    bindingId: order.bindingId,
    quoteObservedAt: '2026-12-24T00:59:00.000Z',
    feeAsset: 'USD',
    feeRate: '0.001',
    readiness: [],
    warnings: [],
    providerEstimates: {
      source: 'provider_preview',
      estimatedAveragePrice: '49000',
      estimatedFee: '9',
    },
    display: { requestedQuoteNotional: null },
    ...preview,
  },
});

const byStendar = {
  orderType: 'market',
  priceBoundSetBy: 'stendar',
  priceBoundQuote: '49000',
  priceBoundMargin: '0.02',
};

const orders = {
  'a limit order by quantity': {
    asked: { ...order, orderType: 'limit', quantity: '0.5', limitPrice: '50000' },
    preview: {},
    others: {
      'another price': { priceBound: '50001' },
      'another quantity': {
        quantity: '0.4',
        completion: { kind: 'exact', quantity: '0.4' },
      },
      'a market order': { orderType: 'market' },
      'another pair': { instrumentId: 'ETH-USD' },
      'the other side': { side: 'sell' },
    },
  },
  'a limit order by amount': {
    asked: { ...order, orderType: 'limit', quoteNotional: '25000', limitPrice: '50000' },
    preview: { display: { requestedQuoteNotional: '25000' } },
    others: {
      'another price': { priceBound: '49999' },
      'another amount': { display: { requestedQuoteNotional: '24000' } },
      'no amount': { display: { requestedQuoteNotional: null } },
      'a quantity that costs more': {
        quantity: '0.6',
        completion: { kind: 'exact', quantity: '0.6' },
      },
    },
  },
  'a market order with a worst price': {
    asked: { ...order, orderType: 'market', quantity: '0.5', worstPrice: '50000' },
    preview: { orderType: 'market' },
    others: {
      'another worst price': { priceBound: '60000' },
      "Stendar's own price": byStendar,
    },
  },
  'a market order without a worst price': {
    asked: { ...order, orderType: 'market', quantity: '0.5' },
    preview: byStendar,
    others: {
      'a price the caller never gave': {
        priceBoundSetBy: 'caller',
        priceBoundQuote: null,
        priceBoundMargin: null,
      },
    },
  },
};

describe('the plan of an order', () => {
  it.each(Object.entries(orders))('answers %s', (_name, { asked, preview }) => {
    expect(exchangeOperations.plan.acceptInput(asked, planFor(preview)).kind).toBe('accepted');
  });

  it.each(
    Object.entries(orders).flatMap(([name, { asked, preview, others }]) =>
      Object.entries<object>(others).map(
        ([difference, other]) => [name, difference, asked, { ...preview, ...other }] as const,
      ),
    ),
  )('does not answer %s with %s', (_name, _difference, asked, preview) => {
    expect(exchangeOperations.plan.acceptInput(asked, planFor(preview)).kind).toBe(
      'answers-something-else',
    );
  });

  const [limitOrder] = Object.values(orders);
  const planAbout = (inPlan: string, inPreview: string) => ({
    ...planFor({ readiness: [capabilityOf(inPreview)] }),
    readiness: [capabilityOf(inPlan), ...policyReadiness],
  });
  const another = `con_${'2'.repeat(32)}`;

  it('accepts readiness about the requested connection', () => {
    const plan = planAbout(order.bindingId, order.bindingId);
    expect(exchangeOperations.plan.acceptInput(limitOrder?.asked, plan).kind).toBe('accepted');
  });

  it.each([
    ['the plan', another, order.bindingId],
    ['the preview', order.bindingId, another],
    ['both', another, another],
  ])('refuses readiness of another connection in %s', (_place, inPlan, inPreview) => {
    const plan = planAbout(inPlan, inPreview);
    expect(exchangeOperations.plan.acceptInput(limitOrder?.asked, plan).kind).toBe(
      'answers-something-else',
    );
  });

  it('accepts a refusal that names no control', () => {
    const blocked = {
      kind: 'blocked',
      blocker: { code: 'QUOTE_UNAVAILABLE', message: 'The venue gave no quote.' },
    };
    expect(exchangeOperations.plan.acceptInput(limitOrder?.asked, blocked).kind).toBe('accepted');
  });
});
