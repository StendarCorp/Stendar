import { createHash } from 'node:crypto';
import {
  StoredPlanSchema,
  providerEvidenceFactDigest,
  type ProviderEvidence,
  type ProviderEvidenceKind,
} from '@stendar/control/actions';
import { ExchangeConsequencesSchema } from '@stendar/control/books';
import {
  ExchangeEnvelopeV2Schema,
  exchangeBooksAcquisitionId,
  exchangeBooksFeeId,
  exchangeBooksFillId,
  exchangeBooksOrderId,
  exchangeEffectFactsV2,
  exchangeEvidence,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
} from '@stendar/feature-exchange';
import { describe, expect, it } from 'vitest';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const hashedId = (prefix: string, source: string) => `${prefix}_${sha256(source).slice(0, 32)}`;

const bindingId = 'verification-venue';
const actionIdText = `act_${'1'.repeat(32)}`;
const observedAt = (sequence: number) =>
  `2026-10-07T17:00:${String(sequence).padStart(2, '0')}.000Z`;
const orderIdText = hashedId('ord', `order:${bindingId}:v-1`);
const fillIdText = (fillRef: string) => hashedId('fil', `fill:${bindingId}:${fillRef}`);
const feeIdText = (fillRef: string) => hashedId('fee', `fee:${fillIdText(fillRef)}`);

const limitBuyInput = {
  schemaVersion: 2,
  workspaceId: 'ws_1',
  accountId: 'venue-account-1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.04',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: {
    bindingId,
    revision: 1,
    capabilityDigest: 'ab'.repeat(32),
    connectorId: null,
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-10-07T17:15:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
};

const envelopeWith = (overrides: Record<string, unknown> = {}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({ ...limitBuyInput, ...overrides });

const exactTen = envelopeWith();
const minimumFive = envelopeWith({ completion: { kind: 'minimum', minimumQuantity: '5' } });

type InterpretationFacts = Parameters<typeof interpretExchangeEvidence>[0]['facts'];

const venueFacts: InterpretationFacts = { ordering: 'source_sequence', maximumFillsPerOrder: 4 };

const interpret = (
  envelope: ExchangeEnvelopeV2,
  evidence: readonly ProviderEvidence[],
  facts: InterpretationFacts = venueFacts,
) =>
  interpretExchangeEvidence({
    plan: StoredPlanSchema.parse({
      id: `pln_${'2'.repeat(32)}`,
      principalKind: 'agent',
      principalId: 'agent-1',
      workspaceId: envelope.workspaceId,
      effectType: 'exchange',
      envelope,
      digest: 'cd'.repeat(32),
      effectFacts: exchangeEffectFactsV2(envelope),
      preview: {},
      executionPosture: 'verification_fixture',
      validUntil: envelope.validUntil,
      createdAt: '2026-10-07T16:59:00.000Z',
    }),
    envelope,
    evidence,
    facts,
  });

const item = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  sourceSequence: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
  {
    executionPosture = 'verification_fixture',
    observed = observedAt(sourceSequence),
  }: {
    readonly executionPosture?: Parameters<typeof exchangeEvidence<Kind>>[0]['executionPosture'];
    readonly observed?: string;
  } = {},
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: observed,
    executionPosture,
  });

const accepted = (sequence = 1) =>
  item('submission_accepted', sequence, { orderRef: 'v-1', correlationId: actionIdText });

const fill = (
  sequence: number,
  fillRef: string,
  quantity: string,
  price: string,
  fee = '0.01',
  feeAsset = 'USD',
) => item('fill', sequence, { orderRef: 'v-1', fillRef, quantity, price, fee, feeAsset });

const orderStatus = (
  sequence: number,
  status: 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled',
  filledQuantity: string,
  remainingQuantity: string,
) => item('order_status', sequence, { orderRef: 'v-1', status, filledQuantity, remainingQuantity });

const providerTimestampFacts: InterpretationFacts = {
  ordering: 'provider_timestamp',
  maximumFillsPerOrder: 4,
};

const timedItem = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  second: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
  observed: string = observedAt(second),
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence: null,
    observedAt: observed,
    executionPosture: 'verification_fixture',
  });

const timedFill = (second: number, fillRef: string, quantity: string, price = '1') =>
  timedItem('fill', second, {
    orderRef: 'v-1',
    fillRef,
    quantity,
    price,
    fee: '0.01',
    feeAsset: 'USD',
  });

const timedStatus = (
  second: number,
  status: 'working' | 'filled' | 'partially_filled_terminal' | 'cancelled',
  filledQuantity: string,
  remainingQuantity: string,
) =>
  timedItem('order_status', second, { orderRef: 'v-1', status, filledQuantity, remainingQuantity });

const timedAccepted = (second = 1) =>
  timedItem('submission_accepted', second, { orderRef: 'v-1', correlationId: actionIdText });

const sixOfTenEvidence = [
  accepted(1),
  fill(2, 'v-1-f1', '4', '0.98'),
  fill(3, 'v-1-f2', '2', '1'),
  item('cancellation_confirmed', 4, { cancelledQuantity: '4' }),
  orderStatus(5, 'cancelled', '6', '0'),
];

const sixOfTenFills = [
  {
    id: fillIdText('v-1-f1'),
    providerFillRef: 'v-1-f1',
    quantity: '4',
    price: '0.98',
    fee: { id: feeIdText('v-1-f1'), amount: '0.01', asset: 'USD' },
  },
  {
    id: fillIdText('v-1-f2'),
    providerFillRef: 'v-1-f2',
    quantity: '2',
    price: '1',
    fee: { id: feeIdText('v-1-f2'), amount: '0.01', asset: 'USD' },
  },
];

const limitBuyOrder = (status: string, cancellationPending = false) => ({
  id: orderIdText,
  accountId: 'venue-account-1',
  instrumentId: 'VTK-USD',
  side: 'buy',
  quantity: '10',
  timeInForce: 'good_til_cancelled',
  status,
  cancellationPending,
  orderType: 'limit',
  limitPrice: '1',
  worstPrice: null,
});

const booksLink = (sourceSequence: number) => ({
  executionPosture: 'verification_fixture',
  provenance: { bindingId, sourceSequence, observedAt: observedAt(sourceSequence) },
  actionId: actionIdText,
  proposingPrincipalKind: 'agent',
  proposingPrincipalId: 'agent-1',
});

const expectUnresolvedOpenOrder = (interpretation: ReturnType<typeof interpret>) => {
  expect(interpretation.status).toBe('uncertain');
  expect(interpretation.objectiveMet).toBeNull();
  expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
  expect(interpretation.books?.order.status).toBe('working');
  expect(interpretation.books).not.toHaveProperty('terminalSummary');
  expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
};

const completeTenFill = [
  accepted(1),
  fill(2, 'v-1-f1', '10', '1'),
  orderStatus(3, 'filled', '10', '0'),
];

const offsetSpelling = (observed: string) => `${observed.slice(0, -1)}-00:00`;

const terminalStatusSpelledWithOffset = timedItem(
  'order_status',
  2,
  {
    orderRef: 'v-1',
    status: 'partially_filled_terminal',
    filledQuantity: '7',
    remainingQuantity: '3',
  },
  offsetSpelling(observedAt(2)),
);

const oneInstant = {
  accepted: timedAccepted(2),
  fillOfTen: timedFill(2, 'v-1-f1', '10'),
  working: timedStatus(2, 'working', '3', '7'),
  finished: timedStatus(2, 'filled', '10', '0'),
  lookup: timedItem('lookup_not_found', 2, { acceptanceClosed: true }),
};

const oneInstantAcrossKinds = [
  oneInstant.accepted,
  oneInstant.fillOfTen,
  oneInstant.working,
  oneInstant.finished,
  oneInstant.lookup,
];

const oneInstantTwoSpellings = [
  oneInstant.accepted,
  oneInstant.finished,
  terminalStatusSpelledWithOffset,
];

const oneInstantWithCancellation = [
  timedAccepted(2),
  timedFill(2, 'v-1-f1', '10'),
  timedStatus(2, 'cancelled', '10', '0'),
  timedItem('cancellation_pending', 2, {}),
];

const oneSequenceAcrossKinds = [
  accepted(2),
  fill(2, 'v-1-f1', '10', '1'),
  orderStatus(2, 'filled', '10', '0'),
  item('uncertain', 2, { reason: 'provider_timeout' }),
];

const arrivalOrders = <Item>(items: readonly Item[]): readonly (readonly Item[])[] =>
  items.length <= 1
    ? [items]
    : items.flatMap((held, index) =>
        arrivalOrders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
          held,
          ...rest,
        ]),
      );

const arrivalCases = [
  {
    shape: 'facts reported one per source sequence',
    facts: venueFacts,
    evidence: sixOfTenEvidence,
  },
  {
    shape: 'four facts at one source sequence',
    facts: venueFacts,
    evidence: oneSequenceAcrossKinds,
  },
  {
    shape: 'five facts observed at one instant',
    facts: providerTimestampFacts,
    evidence: oneInstantAcrossKinds,
  },
  {
    shape: 'a pending cancellation at one instant',
    facts: providerTimestampFacts,
    evidence: oneInstantWithCancellation,
  },
  {
    shape: 'one instant spelled two legal ways',
    facts: providerTimestampFacts,
    evidence: oneInstantTwoSpellings,
  },
] as const;

describe('exchange interpretation of the six-of-ten scenario', () => {
  it('reports six filled, four unfilled, and an unmet exact-ten objective with resolved exposure and books facts', () => {
    const interpretation = interpret(exactTen, sixOfTenEvidence);

    expect(interpretation).toStrictEqual({
      status: 'partially_succeeded',
      financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.02' },
      objectiveMet: false,
      exposure: { kind: 'resolved', actualNotional: '5.94', actualCount: 1 },
      cancellation: 'confirmed',
      books: {
        ...booksLink(5),
        order: limitBuyOrder('partially_filled_terminal'),
        fills: sixOfTenFills,
        terminalSummary: { status: 'partially_filled_terminal' },
      },
      observations: null,
    });
    expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
  });

  it('meets a minimum-five objective with the same six-unit financial result', () => {
    const interpretation = interpret(minimumFive, sixOfTenEvidence);

    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
    });
    expect(interpretation.objectiveMet).toBe(true);
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '5.94',
      actualCount: 1,
    });
  });
});

describe('exchange interpretation evidence rules', () => {
  it.each(arrivalCases)(
    'gives the same interpretation for every arrival order of $shape under $facts.ordering ordering',
    ({ facts, evidence }) => {
      const expected = interpret(exactTen, evidence, facts);

      for (const arrival of arrivalOrders(evidence)) {
        expect(interpret(exactTen, arrival, facts)).toStrictEqual(expected);
      }
    },
  );

  it('counts a repeated fill reference once in the filled quantity, fees, and books', () => {
    const interpretation = interpret(exactTen, [
      ...sixOfTenEvidence,
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f2', '2', '1'),
    ]);

    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
    });
    expect(interpretation.books?.fills).toStrictEqual(sixOfTenFills);
  });

  it('treats two order statuses with one source sequence as uncertainty even when fills are present', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f2', '2', '1'),
      orderStatus(7, 'filled', '6', '4'),
      orderStatus(7, 'cancelled', '6', '0'),
    ]);

    expect(interpretation.status).toBe('uncertain');
    expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
    expect(interpretation.objectiveMet).toBeNull();
    expect(interpretation.books?.order.status).toBe('working');
  });

  it('treats one fill reference reported with two different payloads as uncertainty and leaves the books order open', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f1', '5', '0.98'),
      orderStatus(4, 'cancelled', '4', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('treats fills above the order quantity as uncertainty with an open books order and no unfilled remainder', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '8', '1'),
      fill(3, 'v-1-f2', '4', '1'),
      orderStatus(4, 'filled', '12', '0'),
    ]);

    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '12',
      unfilledQuantity: '0',
      incurredFees: '0.02',
    });
    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills?.map((entry) => entry.providerFillRef)).toStrictEqual([
      'v-1-f1',
      'v-1-f2',
    ]);
  });

  it('treats a fill fee outside the control currency as uncertainty and leaves the books order open', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1', '0.01', 'EUR'),
      orderStatus(3, 'filled', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('reports no books facts when the evidence names two different orders', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      item('order_status', 2, {
        orderRef: 'v-2',
        status: 'working',
        filledQuantity: '0',
        remainingQuantity: '10',
      }),
    ]);

    expect(interpretation.status).toBe('uncertain');
    expect(interpretation.books).toBeNull();
  });

  it('reports no books facts when the evidence names two different submission correlations', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      item('submission_accepted', 2, { orderRef: 'v-1', correlationId: `act_${'4'.repeat(32)}` }),
      ...completeTenFill.slice(1),
    ]);

    expect(interpretation.status).toBe('uncertain');
    expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
    expect(interpretation.books).toBeNull();
  });

  it('treats a fill reference reported again with a different quantity as uncertainty and counts neither report before any order status arrives', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f1', '5', '0.98'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('treats a fill whose fee is outside the control currency as uncertainty and does not count it before any order status arrives', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98', '0.01', 'EUR'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('orders the books fills by the earliest report of each fill when a fill is reported again later', () => {
    const evidence = [
      accepted(1),
      fill(2, 'v-1-f1', '4', '1'),
      fill(3, 'v-1-f2', '6', '1'),
      fill(5, 'v-1-f1', '4', '1'),
      orderStatus(6, 'filled', '10', '0'),
    ];

    for (const arrival of [evidence, [...evidence].reverse()]) {
      const interpretation = interpret(exactTen, arrival);

      expect(interpretation.status).toBe('succeeded');
      expect(interpretation.books?.fills.map((entry) => entry.providerFillRef)).toStrictEqual([
        'v-1-f1',
        'v-1-f2',
      ]);
    }
  });

  it('reports no books facts before a submission outcome exists', () => {
    const interpretation = interpret(exactTen, [fill(2, 'v-1-f1', '4', '0.98')]);

    expect(interpretation.status).toBe('uncertain');
    expect(interpretation.books).toBeNull();
    expect(interpretation.observations).toBeNull();
  });

  it('rounds the summed fill notional toward positive infinity once', () => {
    const envelope = envelopeWith({
      quantity: '0.75',
      completion: { kind: 'exact', quantity: '0.75' },
    });

    const interpretation = interpret(envelope, [
      accepted(1),
      fill(2, 'v-1-f1', '0.5', '0.000000000000000001', '0'),
      fill(3, 'v-1-f2', '0.25', '0.000000000000000001', '0'),
      orderStatus(4, 'filled', '0.75', '0'),
    ]);

    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '0.000000000000000001',
      actualCount: 1,
    });
  });
});

describe('exchange interpretation outcomes', () => {
  it('reports a rejected submission as failed before acceptance with nothing resolved as used', () => {
    const interpretation = interpret(exactTen, [
      item('submission_rejected', 1, { correlationId: actionIdText, reason: 'insufficient_cash' }),
    ]);

    expect(interpretation).toStrictEqual({
      status: 'failed_before_acceptance',
      financialResult: { filledQuantity: '0', unfilledQuantity: '10', incurredFees: '0' },
      objectiveMet: false,
      exposure: { kind: 'resolved', actualNotional: '0', actualCount: 0 },
      cancellation: 'none',
      books: {
        ...booksLink(1),
        order: {
          ...limitBuyOrder('rejected'),
          id: hashedId('ord', `order:${bindingId}:${actionIdText}`),
        },
        fills: [],
        terminalSummary: { status: 'rejected' },
      },
      observations: null,
    });
  });

  it('reports an accepted order with one fill and no terminal status as working', () => {
    const interpretation = interpret(exactTen, [accepted(1), fill(2, 'v-1-f1', '4', '0.98')]);

    expect(interpretation).toStrictEqual({
      status: 'working',
      financialResult: { filledQuantity: '4', unfilledQuantity: '6', incurredFees: '0.01' },
      objectiveMet: null,
      exposure: { kind: 'open' },
      cancellation: 'none',
      books: {
        ...booksLink(2),
        order: limitBuyOrder('working'),
        fills: [sixOfTenFills[0]],
      },
      observations: null,
    });
  });

  it('reports an order that a working status says is four units filled as working with exposure open', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      orderStatus(3, 'working', '4', '6'),
    ]);

    expect(interpretation.status).toBe('working');
    expect(interpretation.objectiveMet).toBeNull();
    expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
    expect(interpretation.books?.order.status).toBe('working');
  });

  it('meets a minimum-five objective with exactly five units filled and misses it with four', () => {
    const partialFill = (quantity: string) =>
      interpret(minimumFive, [
        accepted(1),
        fill(2, 'v-1-f1', quantity, '1'),
        orderStatus(3, 'cancelled', quantity, '0'),
      ]);

    const five = partialFill('5');
    const four = partialFill('4');

    expect(five.status).toBe('partially_succeeded');
    expect(five.objectiveMet).toBe(true);
    expect(four.status).toBe('partially_succeeded');
    expect(four.objectiveMet).toBe(false);
  });

  it('reports a cancelled order with no fill as cancelled before fill with nothing used', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      item('cancellation_confirmed', 2, { cancelledQuantity: '10' }),
      orderStatus(3, 'cancelled', '0', '0'),
    ]);

    expect(interpretation.status).toBe('cancelled_before_fill');
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '0',
      actualCount: 0,
    });
    expect(interpretation.objectiveMet).toBe(false);
    expect(interpretation.books?.order.status).toBe('cancelled');
    expect(interpretation.books?.terminalSummary).toStrictEqual({ status: 'cancelled' });
  });

  it('reports the cancellation evidence with the highest source sequence and marks a pending cancellation on the order', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      item('cancellation_pending', 4, {}),
      item('cancellation_rejected', 2, { reason: 'venue_busy' }),
    ]);

    expect(interpretation.cancellation).toBe('pending');
    expect(interpretation.books?.order).toStrictEqual(limitBuyOrder('working', true));
  });

  it('reports a fully filled sell of three at two with its fee as succeeded with notional 6.01', () => {
    const sell = envelopeWith({
      side: 'sell',
      quantity: '3',
      limitPrice: '2',
      completion: { kind: 'exact', quantity: '3' },
      sellValuationBid: '2',
    });

    const interpretation = interpret(sell, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '2'),
      orderStatus(3, 'filled', '3', '0'),
    ]);

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.objectiveMet).toBe(true);
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '6.01',
      actualCount: 1,
    });
  });
});

describe('exchange interpretation of unsupported or contradictory terminal evidence', () => {
  it('keeps an order open when venue status filled counts fewer units than the order', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f2', '2', '1'),
      orderStatus(4, 'filled', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
    });
    expect(interpretation.books?.fills).toStrictEqual(sixOfTenFills);
  });

  it('reports six counted units as a partial terminal fill when the venue status is partially filled and terminal', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f2', '2', '1'),
      orderStatus(4, 'partially_filled_terminal', '6', '4'),
    ]);

    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.objectiveMet).toBe(false);
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
    });
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '5.94',
      actualCount: 1,
    });
    expect(interpretation.books?.order.status).toBe('partially_filled_terminal');
    expect(interpretation.books?.terminalSummary).toStrictEqual({
      status: 'partially_filled_terminal',
    });
    expect(interpretation.books?.fills).toStrictEqual(sixOfTenFills);
    expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
  });

  it('does not close the books when a filled venue status has no fill items', () => {
    const interpretation = interpret(exactTen, [accepted(1), orderStatus(2, 'filled', '10', '0')]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('does not close the books when a partially filled terminal status has no fill items', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      orderStatus(2, 'partially_filled_terminal', '4', '6'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('does not close the books when a partially filled terminal status reports nothing filled and no fill was counted', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      orderStatus(2, 'partially_filled_terminal', '0', '10'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('keeps an order open when the venue status says filled while it and the counted fills cover six of ten units', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '4', '0.98'),
      fill(3, 'v-1-f2', '2', '1'),
      orderStatus(4, 'filled', '6', '4'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual(sixOfTenFills);
  });

  it('leaves the order unresolved when the venue reports the order working again after reporting it filled, with the fill report arriving last', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      orderStatus(2, 'filled', '10', '0'),
      orderStatus(3, 'working', '10', '0'),
      fill(4, 'v-1-f1', '10', '1'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('keeps the books order working and the outcome uncertain when a fill follows a rejected submission', () => {
    const interpretation = interpret(exactTen, [
      item('submission_rejected', 1, { correlationId: actionIdText, reason: 'insufficient_cash' }),
      fill(2, 'v-1-f1', '4', '0.98'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('4');
    expect(interpretation.books?.fills).toStrictEqual([sixOfTenFills[0]]);
  });

  it('treats acceptance and rejection of one correlation as an unresolved order in either arrival order', () => {
    const rejected = item('submission_rejected', 2, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const forward = interpret(exactTen, [accepted(1), rejected]);
    const reverse = interpret(exactTen, [rejected, accepted(1)]);

    expectUnresolvedOpenOrder(forward);
    expect(reverse).toStrictEqual(forward);
  });

  it('treats a rejection together with a later filled status as an unresolved order', () => {
    const interpretation = interpret(exactTen, [
      item('submission_rejected', 1, {
        correlationId: actionIdText,
        reason: 'insufficient_cash',
      }),
      orderStatus(2, 'filled', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('keeps a zero-fill rejection unresolved when an order status says the order is working', () => {
    const rejected = item('submission_rejected', 1, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const working = orderStatus(2, 'working', '0', '10');
    const forward = interpret(exactTen, [rejected, working]);
    const reverse = interpret(exactTen, [working, rejected]);

    expectUnresolvedOpenOrder(forward);
    expect(reverse).toStrictEqual(forward);
    expect(forward.books?.fills).toStrictEqual([]);
  });

  it('keeps a zero-fill rejection unresolved when filled and cancelled statuses contest one sequence', () => {
    const rejected = item('submission_rejected', 1, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const filled = orderStatus(5, 'filled', '0', '10');
    const cancelled = orderStatus(5, 'cancelled', '0', '10');
    const forward = interpret(exactTen, [rejected, filled, cancelled]);
    const reverse = interpret(exactTen, [rejected, cancelled, filled]);

    expectUnresolvedOpenOrder(forward);
    expect(reverse).toStrictEqual(forward);
    expect(forward.books?.fills).toStrictEqual([]);
  });

  it('treats rejection, acceptance, and a later cancellation as an unresolved order', () => {
    const interpretation = interpret(exactTen, [
      item('submission_rejected', 1, {
        correlationId: actionIdText,
        reason: 'insufficient_cash',
      }),
      accepted(2),
      item('cancellation_confirmed', 3, { cancelledQuantity: '10' }),
      orderStatus(4, 'cancelled', '0', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.cancellation).toBe('confirmed');
  });

  it('does not resolve an otherwise complete fill when the newest evidence is uncertain', () => {
    const interpretation = interpret(exactTen, [
      ...completeTenFill,
      item('uncertain', 4, { reason: 'contradictory_status' }),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('does not resolve an otherwise complete fill when the newest evidence found no order', () => {
    const interpretation = interpret(exactTen, [
      ...completeTenFill,
      item('lookup_not_found', 4, { acceptanceClosed: true }),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('keeps a later complete fill resolved when an older lookup found no order', () => {
    const interpretation = interpret(exactTen, [
      item('lookup_not_found', 1, { acceptanceClosed: false }),
      accepted(2),
      fill(3, 'v-1-f1', '10', '1'),
      orderStatus(4, 'filled', '10', '0'),
    ]);

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.objectiveMet).toBe(true);
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '10.01',
      actualCount: 1,
    });
    expect(interpretation.books?.order.status).toBe('filled');
  });

  it('does not report a full counted fill as succeeded when the venue status is cancelled', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1'),
      item('cancellation_confirmed', 3, { cancelledQuantity: '0' }),
      orderStatus(4, 'cancelled', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills?.map((entry) => entry.providerFillRef)).toStrictEqual([
      'v-1-f1',
    ]);
  });

  it('does not report a full counted fill as succeeded when the venue status is partially filled and terminal', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1'),
      orderStatus(3, 'partially_filled_terminal', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills?.map((entry) => entry.providerFillRef)).toStrictEqual([
      'v-1-f1',
    ]);
  });

  it('keeps a later complete fill resolved when older evidence was uncertain', () => {
    const interpretation = interpret(exactTen, [
      item('uncertain', 1, { reason: 'contradictory_status' }),
      accepted(2),
      fill(3, 'v-1-f1', '10', '1'),
      orderStatus(4, 'filled', '10', '0'),
    ]);

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.objectiveMet).toBe(true);
    expect(interpretation.books?.order.status).toBe('filled');
    expect(interpretation.books?.terminalSummary).toStrictEqual({ status: 'filled' });
  });

  it('does not resolve a complete fill when a not-found lookup ties the newest source sequence', () => {
    const lookup = item('lookup_not_found', 4, { acceptanceClosed: true });
    const status = orderStatus(4, 'filled', '10', '0');
    const forward = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1'),
      status,
      lookup,
    ]);
    const reverse = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1'),
      lookup,
      status,
    ]);

    expectUnresolvedOpenOrder(forward);
    expect(reverse).toStrictEqual(forward);
  });

  it('treats tied evidence that disagrees on execution posture as one unresolved result with no books fact', () => {
    const working = (posture: 'verification_fixture' | 'paper_mode') =>
      exchangeEvidence({
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: 'working',
          filledQuantity: '0',
          remainingQuantity: '10',
        },
        sourceSequence: 5,
        observedAt: observedAt(5),
        executionPosture: posture,
      });
    const fixture = working('verification_fixture');
    const paper = working('paper_mode');
    const forward = interpret(exactTen, [accepted(1), fixture, paper]);
    const reverse = interpret(exactTen, [accepted(1), paper, fixture]);

    for (const interpretation of [forward, reverse]) {
      expect(interpretation.status).toBe('uncertain');
      expect(interpretation.objectiveMet).toBeNull();
      expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
      expect(interpretation.books).toBeNull();
    }
    expect(forward).toStrictEqual(reverse);
  });

  it('keeps the shared execution posture when tied evidence agrees', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      orderStatus(5, 'working', '0', '10'),
      orderStatus(5, 'working', '0', '10'),
    ]);

    expect(interpretation.status).toBe('working');
    expect(interpretation.books?.executionPosture).toBe('verification_fixture');
    expect(interpretation.books?.order.status).toBe('working');
    expect(interpretation.books).not.toHaveProperty('terminalSummary');
  });

  it('keeps a full fill and a filled venue status unresolved when no submission correlation is present', () => {
    const interpretation = interpret(exactTen, [
      fill(1, 'v-1-f1', '10', '1'),
      orderStatus(2, 'filled', '10', '0'),
    ]);

    expect(interpretation).toStrictEqual({
      status: 'uncertain',
      financialResult: { filledQuantity: '10', unfilledQuantity: '0', incurredFees: '0.01' },
      objectiveMet: null,
      exposure: { kind: 'open' },
      cancellation: 'none',
      books: null,
      observations: null,
    });
  });

  it('keeps a cancelled venue status with no fills unresolved when no submission correlation is present', () => {
    const interpretation = interpret(exactTen, [orderStatus(1, 'cancelled', '0', '0')]);

    expect(interpretation).toStrictEqual({
      status: 'uncertain',
      financialResult: { filledQuantity: '0', unfilledQuantity: '10', incurredFees: '0' },
      objectiveMet: null,
      exposure: { kind: 'open' },
      cancellation: 'none',
      books: null,
      observations: null,
    });
  });

  it('keeps a zero-fill rejection unresolved when a cancellation is pending, confirmed, or irreversible', () => {
    const rejected = item('submission_rejected', 1, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const liveCancellations = [
      {
        evidence: item('cancellation_pending', 2, {}),
        cancellation: 'pending',
      },
      {
        evidence: item('cancellation_confirmed', 2, { cancelledQuantity: '0' }),
        cancellation: 'confirmed',
      },
      {
        evidence: item('cancellation_irreversible', 2, {}),
        cancellation: 'irreversible',
      },
    ] as const;

    for (const { evidence, cancellation } of liveCancellations) {
      const forward = interpret(exactTen, [rejected, evidence]);
      const reverse = interpret(exactTen, [evidence, rejected]);

      expectUnresolvedOpenOrder(forward);
      expect(forward.cancellation).toBe(cancellation);
      expect(forward.books?.fills).toStrictEqual([]);
      expect(reverse).toStrictEqual(forward);
    }
  });

  it('reports a zero-fill rejection beside only a rejected cancellation as failed before acceptance', () => {
    const rejected = item('submission_rejected', 1, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const cancellation = item('cancellation_rejected', 2, { reason: 'venue_busy' });
    const forward = interpret(exactTen, [rejected, cancellation]);
    const reverse = interpret(exactTen, [cancellation, rejected]);

    expect(forward).toStrictEqual({
      status: 'failed_before_acceptance',
      financialResult: { filledQuantity: '0', unfilledQuantity: '10', incurredFees: '0' },
      objectiveMet: false,
      exposure: { kind: 'resolved', actualNotional: '0', actualCount: 0 },
      cancellation: 'rejected',
      books: {
        ...booksLink(2),
        order: {
          ...limitBuyOrder('rejected'),
          id: hashedId('ord', `order:${bindingId}:${actionIdText}`),
        },
        fills: [],
        terminalSummary: { status: 'rejected' },
      },
      observations: null,
    });
    expect(ExchangeConsequencesSchema.safeParse(forward.books).success).toBe(true);
    expect(reverse).toStrictEqual(forward);
  });

  it('reports a zero-fill rejection as failed before acceptance when a later cancellation is rejected', () => {
    const rejected = item('submission_rejected', 1, {
      correlationId: actionIdText,
      reason: 'insufficient_cash',
    });
    const later = item('cancellation_rejected', 4, { reason: 'venue_busy' });
    const superseded = [
      item('cancellation_pending', 2, {}),
      item('cancellation_confirmed', 2, { cancelledQuantity: '10' }),
    ] as const;
    const failedBeforeAcceptance = {
      status: 'failed_before_acceptance',
      financialResult: { filledQuantity: '0', unfilledQuantity: '10', incurredFees: '0' },
      objectiveMet: false,
      exposure: { kind: 'resolved', actualNotional: '0', actualCount: 0 },
      cancellation: 'rejected',
      books: {
        ...booksLink(4),
        order: {
          ...limitBuyOrder('rejected'),
          id: hashedId('ord', `order:${bindingId}:${actionIdText}`),
        },
        fills: [],
        terminalSummary: { status: 'rejected' },
      },
      observations: null,
    };

    for (const earlier of superseded) {
      const forward = interpret(exactTen, [rejected, earlier, later]);
      const reverse = interpret(exactTen, [later, earlier, rejected]);

      expect(forward).toStrictEqual(failedBeforeAcceptance);
      expect(ExchangeConsequencesSchema.safeParse(forward.books).success).toBe(true);
      expect(reverse).toStrictEqual(forward);
    }
  });

  it('keeps a full fill unresolved and publishes no books when evidence posture differs from the plan', () => {
    const fullFill = (posture: 'live_rail' | 'paper_mode') => [
      item(
        'submission_accepted',
        1,
        { orderRef: 'v-1', correlationId: actionIdText },
        { executionPosture: posture },
      ),
      item(
        'fill',
        2,
        {
          orderRef: 'v-1',
          fillRef: 'v-1-f1',
          quantity: '10',
          price: '1',
          fee: '0.01',
          feeAsset: 'USD',
        },
        { executionPosture: posture },
      ),
      item(
        'order_status',
        3,
        { orderRef: 'v-1', status: 'filled', filledQuantity: '10', remainingQuantity: '0' },
        { executionPosture: posture },
      ),
    ];

    for (const posture of ['live_rail', 'paper_mode'] as const) {
      const interpretation = interpret(exactTen, fullFill(posture));

      expect(interpretation.status).toBe('uncertain');
      expect(interpretation.objectiveMet).toBeNull();
      expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
      expect(interpretation.books).toBeNull();
    }

    const olderMismatch = interpret(exactTen, [
      item(
        'submission_accepted',
        1,
        { orderRef: 'v-1', correlationId: actionIdText },
        { executionPosture: 'live_rail' },
      ),
      fill(2, 'v-1-f1', '10', '1'),
      orderStatus(3, 'filled', '10', '0'),
    ]);

    expect(olderMismatch.status).toBe('uncertain');
    expect(olderMismatch.objectiveMet).toBeNull();
    expect(olderMismatch.exposure).toStrictEqual({ kind: 'open' });
    expect(olderMismatch.books).toBeNull();
  });

  it('keeps a counted fill outside the envelope price or fee bound unresolved', () => {
    const sellThree = envelopeWith({
      side: 'sell',
      quantity: '3',
      limitPrice: '2',
      completion: { kind: 'exact', quantity: '3' },
      sellValuationBid: '2',
    });
    const marketBuy = envelopeWith({
      orderType: 'market',
      limitPrice: null,
      worstPrice: '1',
    });
    const outsideBound = [
      [exactTen, [accepted(1), fill(2, 'v-1-f1', '10', '5'), orderStatus(3, 'filled', '10', '0')]],
      [
        exactTen,
        [
          accepted(1),
          fill(2, 'v-1-f1', '1', '5'),
          orderStatus(3, 'partially_filled_terminal', '1', '9'),
        ],
      ],
      [
        exactTen,
        [accepted(1), fill(2, 'v-1-f1', '10', '1', '1'), orderStatus(3, 'filled', '10', '0')],
      ],
      [sellThree, [accepted(1), fill(2, 'v-1-f1', '3', '1'), orderStatus(3, 'filled', '3', '0')]],
      [marketBuy, [accepted(1), fill(2, 'v-1-f1', '10', '3'), orderStatus(3, 'filled', '10', '0')]],
    ] as const;

    for (const [envelope, evidence] of outsideBound) {
      const interpretation = interpret(envelope, evidence);

      expect(interpretation.status).toBe('uncertain');
      expect(interpretation.objectiveMet).toBeNull();
      expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
      expect(interpretation.books?.order.status).toBe('working');
      expect(interpretation.books).not.toHaveProperty('terminalSummary');
      expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
    }
  });
});

describe('exchange books identifiers', () => {
  it('derive each identifier from its prefix and the first 32 hex characters of the SHA-256 of its source', () => {
    const order = exchangeBooksOrderId({ bindingId, orderRef: 'v-1' });
    const fillId = exchangeBooksFillId({ bindingId, fillRef: 'v-1-f1' });

    expect(order).toBe(`ord_${sha256('order:verification-venue:v-1').slice(0, 32)}`);
    expect(fillId).toBe(`fil_${sha256('fill:verification-venue:v-1-f1').slice(0, 32)}`);
    expect(exchangeBooksFeeId(fillId)).toBe(`fee_${sha256(`fee:${fillId}`).slice(0, 32)}`);
    expect(exchangeBooksAcquisitionId(order)).toBe(
      `acq_${sha256(`acquisition:${order}`).slice(0, 32)}`,
    );
  });
});

describe('exchange interpretation with provider-timestamp ordering', () => {
  it('orders fills by observation time and carries the latest observation with a null source sequence into books provenance', () => {
    const interpretation = interpret(
      exactTen,
      [
        timedAccepted(1),
        timedFill(3, 'v-1-f1', '4'),
        timedFill(2, 'v-1-f2', '6'),
        timedStatus(4, 'filled', '10', '0'),
      ],
      providerTimestampFacts,
    );

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.books?.fills.map((entry) => entry.providerFillRef)).toStrictEqual([
      'v-1-f2',
      'v-1-f1',
    ]);
    expect(interpretation.books?.provenance).toStrictEqual({
      bindingId,
      sourceSequence: null,
      observedAt: observedAt(4),
    });
    expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
  });

  it('orders two fills observed at the same time by the digest of their fact without its observation time', () => {
    const first = timedFill(2, 'v-1-f1', '6');
    const second = timedFill(2, 'v-1-f2', '4');
    const byDigest = [first, second]
      .toSorted((left, right) =>
        providerEvidenceFactDigest(left) < providerEvidenceFactDigest(right) ? -1 : 1,
      )
      .map((item) => (item === first ? 'v-1-f1' : 'v-1-f2'));

    expect(byDigest).toStrictEqual(['v-1-f2', 'v-1-f1']);

    for (const arrival of [
      [timedAccepted(1), first, second, timedStatus(3, 'filled', '10', '0')],
      [timedStatus(3, 'filled', '10', '0'), second, first, timedAccepted(1)],
    ]) {
      const interpretation = interpret(exactTen, arrival, providerTimestampFacts);

      expect(interpretation.books?.fills.map((entry) => entry.providerFillRef)).toStrictEqual(
        byDigest,
      );
    }
  });

  it('resolves two statuses with null source sequences and different observation times to the later one instead of a contested status', () => {
    const interpretation = interpret(
      exactTen,
      [
        timedAccepted(1),
        timedFill(2, 'v-1-f1', '10'),
        timedStatus(4, 'filled', '10', '0'),
        timedStatus(3, 'working', '0', '10'),
      ],
      providerTimestampFacts,
    );

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '10.01',
      actualCount: 1,
    });
    expect(interpretation.books?.order.status).toBe('filled');
  });

  it('resolves a finished status and a working status observed at the same time to the finished status, whatever their arrival order', () => {
    const filled = timedStatus(3, 'filled', '10', '0');
    const working = timedStatus(3, 'working', '10', '0');
    const evidence = [timedAccepted(1), timedFill(2, 'v-1-f1', '10'), filled, working];

    expect(working.digest > filled.digest).toBe(true);
    for (const arrival of [evidence, [...evidence].reverse()]) {
      const interpretation = interpret(exactTen, arrival, providerTimestampFacts);

      expect(interpretation.status).toBe('succeeded');
      expect(interpretation.books?.order.status).toBe('filled');
    }
  });

  it('carries a null source sequence into books provenance even when provider-timestamp evidence reports one', () => {
    const sequencedAccepted = exchangeEvidence({
      kind: 'submission_accepted',
      payload: { orderRef: 'v-1', correlationId: actionIdText },
      sourceSequence: 8,
      observedAt: observedAt(1),
      executionPosture: 'verification_fixture',
    });
    const sequencedWorking = exchangeEvidence({
      kind: 'order_status',
      payload: { orderRef: 'v-1', status: 'working', filledQuantity: '0', remainingQuantity: '10' },
      sourceSequence: 7,
      observedAt: observedAt(2),
      executionPosture: 'verification_fixture',
    });

    const interpretation = interpret(
      exactTen,
      [sequencedAccepted, sequencedWorking],
      providerTimestampFacts,
    );

    expect(interpretation.books?.provenance).toStrictEqual({
      bindingId,
      sourceSequence: null,
      observedAt: observedAt(2),
    });
  });

  it('leaves the order unresolved when the latest evidence by observation time is uncertain', () => {
    const interpretation = interpret(
      exactTen,
      [
        timedAccepted(1),
        timedFill(2, 'v-1-f1', '10'),
        timedStatus(3, 'filled', '10', '0'),
        timedItem('uncertain', 4, { reason: 'provider_timeout' }),
      ],
      providerTimestampFacts,
    );

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('resolves the order when uncertain evidence is followed by a later terminal status', () => {
    const interpretation = interpret(
      exactTen,
      [
        timedAccepted(1),
        timedItem('uncertain', 2, { reason: 'provider_timeout' }),
        timedFill(3, 'v-1-f1', '10'),
        timedStatus(4, 'filled', '10', '0'),
      ],
      providerTimestampFacts,
    );

    expect(interpretation.status).toBe('succeeded');
  });

  it('treats two different finished statuses observed at the same time as contested even when the one with the larger digest would resolve the order', () => {
    const filled = timedStatus(3, 'filled', '10', '0');
    const cancelled = timedStatus(3, 'cancelled', '0', '0');
    const evidence = [timedAccepted(1), timedFill(2, 'v-1-f1', '10'), filled, cancelled];

    const filledDigestIsLarger =
      providerEvidenceFactDigest(filled) > providerEvidenceFactDigest(cancelled);

    expect(filledDigestIsLarger).toBe(true);
    for (const arrival of [evidence, [...evidence].reverse()]) {
      expectUnresolvedOpenOrder(interpret(exactTen, arrival, providerTimestampFacts));
    }
  });

  it('leaves an order unresolved when a not-found lookup shares the newest instant with its finished status, whichever fact digest is greater, until a later finished status', () => {
    const lookup = timedItem('lookup_not_found', 3, { acceptanceClosed: true });
    const exactSeven = envelopeWith({
      quantity: '7',
      completion: { kind: 'exact', quantity: '7' },
    });
    const cases = [
      { envelope: exactTen, quantity: '10', lookupDigestIsGreater: true },
      { envelope: exactSeven, quantity: '7', lookupDigestIsGreater: false },
    ];

    for (const { envelope, quantity, lookupDigestIsGreater } of cases) {
      const filled = timedStatus(3, 'filled', quantity, '0');
      const evidence = [timedAccepted(1), timedFill(2, 'v-1-f1', quantity), filled, lookup];

      expect(providerEvidenceFactDigest(lookup) > providerEvidenceFactDigest(filled)).toBe(
        lookupDigestIsGreater,
      );
      for (const arrival of arrivalOrders(evidence)) {
        expectUnresolvedOpenOrder(interpret(envelope, arrival, providerTimestampFacts));
      }

      const later = interpret(
        envelope,
        [...evidence, timedStatus(4, 'filled', quantity, '0')],
        providerTimestampFacts,
      );

      expect(later.status).toBe('succeeded');
      expect(later.books?.order.status).toBe('filled');
    }
  });

  it('keeps the counted fill and leaves the order unresolved when a working status, a filled status and a not-found lookup share one instant', () => {
    for (const arrival of arrivalOrders(oneInstantAcrossKinds)) {
      const interpretation = interpret(exactTen, arrival, providerTimestampFacts);

      expectUnresolvedOpenOrder(interpretation);
      expect(interpretation.financialResult).toStrictEqual({
        filledQuantity: '10',
        unfilledQuantity: '0',
        incurredFees: '0.01',
      });
      expect(interpretation.books?.fills.map((entry) => entry.providerFillRef)).toStrictEqual([
        'v-1-f1',
      ]);
    }
  });

  it('records the observation of the fact with the greatest digest at the latest instant in books provenance, in every arrival order of two legal spellings of one instant', () => {
    const newestFact = providerEvidenceFactDigest(terminalStatusSpelledWithOffset);

    expect(newestFact > providerEvidenceFactDigest(oneInstant.finished)).toBe(true);
    expect(newestFact > providerEvidenceFactDigest(oneInstant.accepted)).toBe(true);
    for (const arrival of arrivalOrders(oneInstantTwoSpellings)) {
      const interpretation = interpret(exactTen, arrival, providerTimestampFacts);

      expect(interpretation.books?.provenance).toStrictEqual({
        bindingId,
        sourceSequence: null,
        observedAt: offsetSpelling(observedAt(2)),
      });
      expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
    }
  });
});

describe('exchange interpretation of a cancelled order that filled partly', () => {
  it('interprets a cancelled status with six of ten filled from two fills of three as partially filled terminal, keeping both fills and releasing the rest', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '1'),
      fill(3, 'v-1-f2', '3', '1'),
      orderStatus(4, 'cancelled', '6', '0'),
    ]);

    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.02',
    });
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '6.02',
      actualCount: 1,
    });
    expect(interpretation.books?.order.status).toBe('partially_filled_terminal');
    expect(interpretation.books?.terminalSummary).toStrictEqual({
      status: 'partially_filled_terminal',
    });
    expect(interpretation.books?.fills.map((entry) => entry.providerFillRef)).toStrictEqual([
      'v-1-f1',
      'v-1-f2',
    ]);
  });

  it('keeps exposure open when a cancelled status reports filled quantity that no fill evidence supports', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      item('cancellation_confirmed', 2, { cancelledQuantity: '4' }),
      orderStatus(3, 'cancelled', '6', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('0');
  });

  it('agrees a cancelled status with filled quantity and a partially filled terminal status at one source sequence', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '1'),
      fill(3, 'v-1-f2', '3', '1'),
      orderStatus(4, 'cancelled', '6', '0'),
      orderStatus(4, 'partially_filled_terminal', '6', '4'),
    ]);

    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.books?.order.status).toBe('partially_filled_terminal');
  });
});

describe('exchange interpretation of the maximum fills per order', () => {
  it('treats three distinct fills as uncertainty when the binding allows at most two fills per order', () => {
    const interpretation = interpret(
      exactTen,
      [
        accepted(1),
        fill(2, 'v-1-f1', '3', '1'),
        fill(3, 'v-1-f2', '3', '1'),
        fill(4, 'v-1-f3', '4', '1'),
        orderStatus(5, 'filled', '10', '0'),
      ],
      { ordering: 'source_sequence', maximumFillsPerOrder: 2 },
    );

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('counts a repeated fill reference once against the maximum fills per order', () => {
    const interpretation = interpret(
      exactTen,
      [
        accepted(1),
        fill(2, 'v-1-f1', '4', '1'),
        fill(3, 'v-1-f2', '6', '1'),
        fill(3, 'v-1-f2', '6', '1'),
        fill(4, 'v-1-f2', '6', '1'),
        orderStatus(5, 'filled', '10', '0'),
      ],
      { ordering: 'source_sequence', maximumFillsPerOrder: 2 },
    );

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.books?.fills).toHaveLength(2);
  });
});

const usdcParity = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const marketBuyVersionTwo = (overrides: Record<string, unknown> = {}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({
    ...limitBuyInput,
    quoteAsset: 'USDC',
    orderType: 'market',
    limitPrice: null,
    worstPrice: '1',
    timeInForce: 'immediate_or_cancel',
    feeAsset: 'USDC',
    feeBound: '0.06',
    schemaVersion: 2,
    valuation: { quote: usdcParity, fee: usdcParity },
    feeRate: '0.006',
    executionBinding: {
      ...limitBuyInput.executionBinding,
      connectorId: 'coinbase-advanced-trade',
    },
    ...overrides,
  });

const interpretVersionTwo = (envelope: ExchangeEnvelopeV2, evidence: readonly ProviderEvidence[]) =>
  interpretExchangeEvidence({
    plan: StoredPlanSchema.parse({
      id: `pln_${'3'.repeat(32)}`,
      principalKind: 'agent',
      principalId: 'agent-1',
      workspaceId: envelope.workspaceId,
      effectType: 'exchange',
      envelope,
      digest: 'ef'.repeat(32),
      effectFacts: exchangeEffectFactsV2(envelope),
      preview: {},
      executionPosture: 'verification_fixture',
      validUntil: envelope.validUntil,
      createdAt: '2026-10-07T16:59:00.000Z',
    }),
    envelope,
    evidence,
    facts: { ordering: 'provider_timestamp', maximumFillsPerOrder: 4 },
  });

const filledWithFee = (fee: string, feeAsset: string) => [
  timedAccepted(1),
  timedItem('fill', 2, {
    orderRef: 'v-1',
    fillRef: 'v-1-f1',
    quantity: '10',
    price: '1',
    fee,
    feeAsset,
  }),
  timedStatus(3, 'filled', '10', '0'),
];

describe('exchange interpretation of version 2 fill fees', () => {
  it('accepts a USDC fee for a version 2 plan whose fee valuation is USDC parity and records it in USDC', () => {
    const interpretation = interpretVersionTwo(
      marketBuyVersionTwo(),
      filledWithFee('0.06', 'USDC'),
    );

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.financialResult?.incurredFees).toBe('0.06');
    expect(interpretation.books?.fills).toStrictEqual([
      {
        id: fillIdText('v-1-f1'),
        providerFillRef: 'v-1-f1',
        quantity: '10',
        price: '1',
        fee: { id: feeIdText('v-1-f1'), amount: '0.06', asset: 'USDC' },
      },
    ]);
    expect(ExchangeConsequencesSchema.safeParse(interpretation.books).success).toBe(true);
  });

  it('records a market order in the books with its worst price and no limit price', () => {
    const interpretation = interpretVersionTwo(
      marketBuyVersionTwo(),
      filledWithFee('0.06', 'USDC'),
    );

    expect(interpretation.books?.order).toMatchObject({
      orderType: 'market',
      limitPrice: null,
      worstPrice: '1',
      status: 'filled',
    });
  });

  it('treats a EUR fee for a version 2 plan with USDC parity on fees as uncertainty', () => {
    const interpretation = interpretVersionTwo(marketBuyVersionTwo(), filledWithFee('0.06', 'EUR'));

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('treats a USD fee as uncertainty when the version 2 plan names USDC as its fee asset', () => {
    const interpretation = interpretVersionTwo(marketBuyVersionTwo(), filledWithFee('0.06', 'USD'));

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('treats a USDC fee as uncertainty when the version 2 plan values fees in the control currency only', () => {
    const interpretation = interpretVersionTwo(
      marketBuyVersionTwo({ valuation: { quote: usdcParity, fee: { kind: 'control_currency' } } }),
      filledWithFee('0.06', 'USDC'),
    );

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('treats a control-currency fee as uncertainty when the version 2 plan names USDC as its fee asset, even though fees are valued in the control currency', () => {
    const interpretation = interpretVersionTwo(
      marketBuyVersionTwo({ valuation: { quote: usdcParity, fee: { kind: 'control_currency' } } }),
      filledWithFee('0.06', 'USD'),
    );

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });

  it('accepts a USD fee for a version 2 plan whose fee asset is USD and whose fee valuation is the control currency', () => {
    const interpretation = interpretVersionTwo(
      marketBuyVersionTwo({
        quoteAsset: 'USD',
        feeAsset: 'USD',
        valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
      }),
      filledWithFee('0.06', 'USD'),
    );

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.books?.fills[0]?.fee.asset).toBe('USD');
  });

  it('keeps the M3 control-currency fee rule for a version 2 plan without a fee rate', () => {
    const withoutRate = marketBuyVersionTwo({ feeRate: null });

    expectUnresolvedOpenOrder(interpretVersionTwo(withoutRate, filledWithFee('0.06', 'USDC')));
    expect(interpretVersionTwo(withoutRate, filledWithFee('0.06', 'USD')).status).toBe('succeeded');
  });

  it('keeps the M3 control-currency fee rule for a version 1 plan', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '10', '1', '0.01', 'USDC'),
      orderStatus(3, 'filled', '10', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.books?.fills).toStrictEqual([]);
  });
});

describe('exchange interpretation of status filled quantity against counted fills', () => {
  it('leaves the order unresolved when a cancelled status reports more filled quantity than the counted fills', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '1'),
      orderStatus(3, 'cancelled', '6', '4'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('3');
  });

  it('leaves the order unresolved when a later cancelled status reports nothing filled after an earlier status reported fills that were never counted', () => {
    const interpretation = interpret(
      exactTen,
      [
        timedAccepted(1),
        timedStatus(2, 'working', '3', '7'),
        timedStatus(3, 'cancelled', '0', '0'),
      ],
      providerTimestampFacts,
    );

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('0');
  });

  it('leaves the order unresolved when two cancelled statuses at the same time disagree on the filled quantity', () => {
    for (const arrival of [
      [
        timedAccepted(1),
        timedStatus(3, 'cancelled', '0', '0'),
        timedStatus(3, 'cancelled', '6', '0'),
      ],
      [
        timedAccepted(1),
        timedStatus(3, 'cancelled', '6', '0'),
        timedStatus(3, 'cancelled', '0', '0'),
      ],
    ]) {
      const interpretation = interpret(exactTen, arrival, providerTimestampFacts);

      expectUnresolvedOpenOrder(interpretation);
      expect(interpretation.financialResult?.filledQuantity).toBe('0');
    }
  });

  it('leaves the order unresolved when two cancelled statuses at the same sequence disagree on the filled quantity after fills', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '6', '1'),
      orderStatus(3, 'cancelled', '6', '4'),
      orderStatus(3, 'cancelled', '4', '4'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('6');
  });

  const fillCountedAfterCancelledStatus = [
    accepted(1),
    fill(2, 'v-1-f1', '3', '1'),
    orderStatus(3, 'cancelled', '3', '0'),
    fill(4, 'v-1-f2', '2', '1'),
  ];

  it('leaves the order unresolved when counted fills exceed the filled quantity of the latest terminal status', () => {
    const interpretation = interpret(exactTen, fillCountedAfterCancelledStatus);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('5');
  });

  it('leaves the order unresolved when a later terminal status corrects the filled quantity of an earlier one, since the books keep the first close', () => {
    const interpretation = interpret(exactTen, [
      ...fillCountedAfterCancelledStatus,
      orderStatus(5, 'cancelled', '5', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('5');
  });

  it('leaves the order unresolved when one later read adds a fill and corrects the terminal status that the books already closed on', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '1'),
      orderStatus(3, 'cancelled', '3', '0'),
      fill(4, 'v-1-f2', '2', '1'),
      orderStatus(4, 'cancelled', '5', '0'),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('5');
  });

  it('keeps a filled order resolved when a later read repeats the same terminal status', () => {
    const interpretation = interpret(exactTen, [
      ...completeTenFill,
      orderStatus(4, 'filled', '10', '0'),
    ]);

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.objectiveMet).toBe(true);
    expect(interpretation.books?.order.status).toBe('filled');
    expect(interpretation.books?.provenance.sourceSequence).toBe(4);
  });

  it('resolves the order when a later terminal status corrects an earlier one that the counted fills never matched, since the books could not close on it', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      fill(2, 'v-1-f1', '3', '1'),
      fill(3, 'v-1-f2', '2', '1'),
      orderStatus(4, 'cancelled', '3', '0'),
      orderStatus(5, 'cancelled', '5', '0'),
    ]);

    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '5',
      unfilledQuantity: '5',
      incurredFees: '0.02',
    });
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '5.02',
      actualCount: 1,
    });
    expect(interpretation.books?.terminalSummary).toStrictEqual({
      status: 'partially_filled_terminal',
    });
  });

  it('leaves the order unresolved when fills counted after an unmatched terminal status let the books close on it before a later status', () => {
    const closedOnCancellation = [
      accepted(1),
      fill(2, 'v-1-f1', '2', '1'),
      orderStatus(3, 'cancelled', '5', '5'),
      fill(4, 'v-1-f2', '3', '1'),
    ];
    const closing = interpret(exactTen, closedOnCancellation);
    const interpretation = interpret(exactTen, [
      ...closedOnCancellation,
      fill(5, 'v-1-f3', '5', '1'),
      orderStatus(6, 'filled', '10', '0'),
    ]);

    expect(closing.status).toBe('partially_succeeded');
    expect(closing.books?.terminalSummary).toStrictEqual({ status: 'partially_filled_terminal' });
    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.financialResult?.filledQuantity).toBe('10');
  });

  it('counts a fill posted with a cancellation once and reports the order terminal only when a later read includes it', () => {
    const readBeforeCancellation = [
      timedAccepted(1),
      timedFill(2, 'v-1-f1', '2'),
      timedFill(2, 'v-1-f2', '1'),
      timedStatus(2, 'working', '3', '7'),
    ];
    const readWithCancellation = [
      timedFill(3, 'v-1-f1', '2'),
      timedFill(3, 'v-1-f2', '1'),
      timedFill(3, 'v-1-f3', '1'),
      timedStatus(3, 'cancelled', '3', '7'),
      timedItem('cancellation_confirmed', 3, { cancelledQuantity: '7' }),
    ];
    const beforeCorrection = interpret(
      exactTen,
      [...readBeforeCancellation, ...readWithCancellation],
      providerTimestampFacts,
    );
    const corrected = interpret(
      exactTen,
      [...readBeforeCancellation, ...readWithCancellation, timedStatus(4, 'cancelled', '4', '6')],
      providerTimestampFacts,
    );

    expectUnresolvedOpenOrder(beforeCorrection);
    expect(corrected.status).toBe('partially_succeeded');
    expect(corrected.financialResult).toStrictEqual({
      filledQuantity: '4',
      unfilledQuantity: '6',
      incurredFees: '0.03',
    });
    expect(corrected.cancellation).toBe('confirmed');
    expect(corrected.books?.terminalSummary).toStrictEqual({
      status: 'partially_filled_terminal',
    });
  });

  it('keeps a working status that reports fills not yet counted as working with exposure open', () => {
    const interpretation = interpret(
      exactTen,
      [timedAccepted(1), timedStatus(2, 'working', '3', '7')],
      providerTimestampFacts,
    );

    expect(interpretation.status).toBe('working');
    expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
  });
});

describe('exchange interpretation of two different cancellation facts at the newest point', () => {
  const kinds = {
    cancellation_rejected: { reason: 'venue_busy' },
    cancellation_pending: {},
    cancellation_confirmed: { cancelledQuantity: '0' },
    cancellation_irreversible: {},
  } as const;
  const pairs = [
    ['cancellation_rejected', 'cancellation_pending'],
    ['cancellation_rejected', 'cancellation_confirmed'],
    ['cancellation_rejected', 'cancellation_irreversible'],
    ['cancellation_pending', 'cancellation_confirmed'],
    ['cancellation_pending', 'cancellation_irreversible'],
    ['cancellation_confirmed', 'cancellation_irreversible'],
  ] as const;

  const orderings = [
    { facts: venueFacts, at: item },
    { facts: providerTimestampFacts, at: timedItem },
  ] as const;
  const fillOf = (quantity: string) =>
    ({
      orderRef: 'v-1',
      fillRef: 'v-1-f1',
      quantity,
      price: '1',
      fee: '0.01',
      feeAsset: 'USD',
    }) as const;
  const statusOf = (
    status: 'working' | 'filled' | 'cancelled',
    filledQuantity: string,
    remainingQuantity: string,
  ) => ({ orderRef: 'v-1', status, filledQuantity, remainingQuantity }) as const;
  const orders = [
    {
      shape: 'filled',
      filled: '10',
      statuses: [statusOf('filled', '10', '0')],
      closes: 'succeeded',
    },
    {
      shape: 'partly filled and cancelled',
      filled: '4',
      statuses: [statusOf('cancelled', '4', '6')],
      closes: 'partially_succeeded',
    },
    {
      shape: 'cancelled with no fill',
      filled: null,
      statuses: [statusOf('cancelled', '0', '10')],
      closes: 'cancelled_before_fill',
    },
    {
      shape: 'working',
      filled: null,
      statuses: [statusOf('working', '0', '10')],
      closes: 'working',
    },
    {
      shape: 'cancelled and then working again',
      filled: null,
      statuses: [statusOf('cancelled', '0', '10'), statusOf('working', '0', '10')],
      closes: 'uncertain',
    },
  ] as const;
  const orderResult = ({ books, cancellation: _, ...result }: ReturnType<typeof interpret>) => ({
    ...result,
    booksStatus: books?.order.status,
    fills: books?.fills,
  });

  it.each(
    orderings.flatMap((ordering) =>
      pairs.flatMap(([first, second]) =>
        orders.flatMap((order) =>
          [2, 6].map((cancelledAt) => ({ ...ordering, ...order, first, second, cancelledAt })),
        ),
      ),
    ),
  )(
    'gives an order that is $shape the result either answer alone would give when $first and $second are both newest at $cancelledAt under $facts.ordering ordering',
    ({ facts, at, first, second, cancelledAt, filled, statuses, closes }) => {
      const order = [
        at('submission_accepted', 1, { orderRef: 'v-1', correlationId: actionIdText }),
        ...(filled === null ? [] : [at('fill', 3, fillOf(filled))]),
        ...statuses.map((status, index) => at('order_status', 4 + index, status)),
      ];
      const [one, other] = [
        at(first, cancelledAt, kinds[first]),
        at(second, cancelledAt, kinds[second]),
      ];
      const contested = interpret(exactTen, [...order, one, other], facts);

      expect(contested.status).toBe(closes);
      expect(contested.cancellation).toBe('ambiguous');
      expect(contested.books?.order.cancellationPending).toBe(false);
      expect(interpret(exactTen, [other, one, ...order], facts)).toStrictEqual(contested);
      for (const alone of [one, other]) {
        expect(orderResult(contested)).toStrictEqual(
          orderResult(interpret(exactTen, [...order, alone], facts)),
        );
      }
    },
  );

  it.each(
    orderings.flatMap((ordering) =>
      pairs.map(([first, second]) => ({ ...ordering, first, second })),
    ),
  )(
    'keeps a rejected submission unresolved while $first and $second are both newest under $facts.ordering ordering',
    ({ facts, at, first, second }) => {
      const evidence = [
        at('submission_rejected', 1, { correlationId: actionIdText, reason: 'insufficient_cash' }),
        at(first, 4, kinds[first]),
        at(second, 4, kinds[second]),
      ];

      for (const arrival of arrivalOrders(evidence)) {
        const interpretation = interpret(exactTen, arrival, facts);

        expectUnresolvedOpenOrder(interpretation);
        expect(interpretation.cancellation).toBe('ambiguous');
      }
    },
  );
});

describe('exchange interpretation of a not-found lookup followed by other evidence', () => {
  const orderings = [
    { facts: venueFacts, at: item },
    { facts: providerTimestampFacts, at: timedItem },
  ] as const;
  const acceptance = { orderRef: 'v-1', correlationId: actionIdText } as const;
  const wholeFill = {
    orderRef: 'v-1',
    fillRef: 'v-1-f1',
    quantity: '10',
    price: '1',
    fee: '0.01',
    feeAsset: 'USD',
  } as const;
  const filledStatus = {
    orderRef: 'v-1',
    status: 'filled',
    filledQuantity: '10',
    remainingQuantity: '0',
  } as const;
  const answers = {
    cancellation_rejected: { reason: 'venue_busy' },
    cancellation_pending: {},
    cancellation_confirmed: { cancelledQuantity: '0' },
    cancellation_irreversible: {},
  } as const;
  const kinds = [
    'cancellation_rejected',
    'cancellation_pending',
    'cancellation_confirmed',
    'cancellation_irreversible',
  ] as const;

  it.each(
    orderings.flatMap((ordering) =>
      kinds.flatMap((kind) =>
        [true, false].map((statusTied) => ({ ...ordering, kind, statusTied })),
      ),
    ),
  )(
    'a newer $kind leaves a not-found lookup unsettled until a filled status follows, with a filled status at the lookup $statusTied, under $facts.ordering ordering',
    ({ facts, at, kind, statusTied }) => {
      const doubted = [
        at('submission_accepted', 1, acceptance),
        at('fill', 2, wholeFill),
        ...(statusTied ? [at('order_status', 4, filledStatus)] : []),
        at('lookup_not_found', 4, { acceptanceClosed: true }),
        at(kind, 5, answers[kind]),
      ];

      for (const arrival of arrivalOrders(doubted)) {
        const interpretation = interpret(exactTen, arrival, facts);
        expect(interpretation.status).toBe('uncertain');
        expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
        expect(interpretation.books?.order.status).toBe('working');
      }
      expect(
        interpret(exactTen, [...doubted, at('order_status', 6, filledStatus)], facts).status,
      ).toBe('succeeded');
    },
  );

  it.each(orderings)(
    'an order that finished before a lookup found nothing stays unsettled when its filled status is reported again, under $facts.ordering ordering',
    ({ facts, at }) => {
      const evidence = [
        at('submission_accepted', 1, acceptance),
        at('fill', 2, wholeFill),
        at('order_status', 2, filledStatus),
        at('lookup_not_found', 3, { acceptanceClosed: true }),
        at('order_status', 5, filledStatus),
      ];

      const interpretation = interpret(exactTen, evidence, facts);
      expect(interpretation.status).toBe('uncertain');
      expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
    },
  );

  const statusOf = (
    status: 'filled' | 'partially_filled_terminal' | 'cancelled',
    filledQuantity: string,
    remainingQuantity: string,
  ) => ({ orderRef: 'v-1', status, filledQuantity, remainingQuantity }) as const;
  const doubts = {
    lookup_not_found: { acceptanceClosed: true },
    uncertain: { reason: 'adjusted_fill' },
  } as const;
  const doubtKinds = ['lookup_not_found', 'uncertain'] as const;
  const endedOrders = [
    {
      ended: 'cancelled with no fill',
      status: statusOf('cancelled', '0', '10'),
      counted: null,
      settles: 'cancelled_before_fill',
    },
    {
      ended: 'partly filled',
      status: statusOf('partially_filled_terminal', '6', '4'),
      counted: { ...wholeFill, quantity: '6' },
      settles: 'partially_succeeded',
    },
    { ended: 'filled', status: filledStatus, counted: wholeFill, settles: 'succeeded' },
  ] as const;

  it.each(
    orderings.flatMap((ordering) =>
      doubtKinds.flatMap((doubt) => endedOrders.map((order) => ({ ...ordering, doubt, ...order }))),
    ),
  )(
    'an order that ended $ended stays open beside a tied $doubt until a later status, under $facts.ordering ordering',
    ({ facts, at, doubt, status, counted, settles }) => {
      const evidence = [
        at('submission_accepted', 1, acceptance),
        ...(counted === null ? [] : [at('fill', 3, counted)]),
        at('order_status', 3, status),
        at(doubt, 3, doubts[doubt]),
        at('submission_accepted', 4, acceptance),
      ];

      for (const arrival of [evidence, [...evidence].reverse()]) {
        expectUnresolvedOpenOrder(interpret(exactTen, arrival, facts));
      }
      expect(interpret(exactTen, [...evidence, at('order_status', 5, status)], facts).status).toBe(
        settles,
      );
    },
  );

  it.each(orderings.flatMap((ordering) => doubtKinds.map((doubt) => ({ ...ordering, doubt }))))(
    'a later fill settles an ended order beside a tied $doubt only when it completes the order, under $facts.ordering ordering',
    ({ facts, at, doubt }) => {
      const endedWith = (
        status: ReturnType<typeof statusOf>,
        newer: Omit<typeof wholeFill, 'quantity'> & { readonly quantity: string },
      ) =>
        interpret(
          exactTen,
          [
            at('submission_accepted', 1, acceptance),
            at('order_status', 3, status),
            at(doubt, 3, doubts[doubt]),
            at('fill', 4, newer),
          ],
          facts,
        );

      expectUnresolvedOpenOrder(
        endedWith(statusOf('partially_filled_terminal', '6', '4'), { ...wholeFill, quantity: '6' }),
      );
      expect(endedWith(filledStatus, wholeFill).status).toBe('succeeded');
    },
  );

  it.each(orderings)(
    'two different finished statuses at the newest status position stay open until a later status, under $facts.ordering ordering',
    ({ facts, at }) => {
      const evidence = [
        at('submission_accepted', 1, acceptance),
        at('fill', 2, wholeFill),
        at('order_status', 3, filledStatus),
        at('order_status', 3, statusOf('cancelled', '0', '10')),
      ];
      const newer = [
        at('submission_accepted', 4, acceptance),
        at('fill', 4, wholeFill),
        ...kinds.map((kind) => at(kind, 4, answers[kind])),
      ];

      for (const followed of [[], ...newer.map((fact) => [fact])]) {
        expectUnresolvedOpenOrder(interpret(exactTen, [...evidence, ...followed], facts));
      }
      expect(
        interpret(exactTen, [...evidence, at('order_status', 5, filledStatus)], facts).status,
      ).toBe('succeeded');
    },
  );

  it.each(orderings)(
    'a newer acceptance settles a lookup that found nothing as a working order under $facts.ordering ordering',
    ({ facts, at }) => {
      const evidence = [
        at('lookup_not_found', 1, { acceptanceClosed: false }),
        at('submission_accepted', 2, acceptance),
      ];

      expect(interpret(exactTen, evidence, facts).status).toBe('working');
    },
  );

  it.each(orderings)(
    'a working order beside a tied not-found lookup is working again after a newer acceptance or partial fill, under $facts.ordering ordering',
    ({ facts, at }) => {
      const evidence = [
        at('submission_accepted', 1, acceptance),
        at('order_status', 3, {
          orderRef: 'v-1',
          status: 'working',
          filledQuantity: '0',
          remainingQuantity: '10',
        }),
        at('lookup_not_found', 3, { acceptanceClosed: true }),
      ];

      expectUnresolvedOpenOrder(interpret(exactTen, evidence, facts));
      for (const newer of [
        at('submission_accepted', 4, acceptance),
        at('fill', 4, { ...wholeFill, quantity: '6' }),
      ]) {
        expect(interpret(exactTen, [...evidence, newer], facts).status).toBe('working');
      }
    },
  );
});

describe('exchange interpretation of provider timestamps below one millisecond', () => {
  it('orders provider-timestamp evidence by the full timestamp precision before the digest', () => {
    const at = (fraction: string) => `2026-10-07T17:00:05.${fraction}Z`;
    const status = (fraction: string, value: 'working' | 'cancelled') =>
      exchangeEvidence({
        kind: 'order_status',
        payload: { orderRef: 'v-1', status: value, filledQuantity: '0', remainingQuantity: '10' },
        sourceSequence: null,
        observedAt: at(fraction),
        executionPosture: 'verification_fixture',
      });

    for (const [earlier, later, latestStatus] of [
      [status('123100', 'cancelled'), status('123900', 'working'), 'working'],
      [status('123100', 'working'), status('1239', 'cancelled'), 'cancelled'],
    ] as const) {
      const interpretation = interpret(
        exactTen,
        [timedAccepted(1), later, earlier],
        providerTimestampFacts,
      );

      expect(interpretation.books?.order.status).toBe(latestStatus);
    }
  });
});

describe('exchange interpretation of an uncertainty that later cancel evidence follows', () => {
  const orderings = [
    {
      facts: venueFacts,
      at: <Kind extends ProviderEvidenceKind>(
        kind: Kind,
        step: number,
        payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
      ) => item(kind, step, payload),
    },
    {
      facts: providerTimestampFacts,
      at: <Kind extends ProviderEvidenceKind>(
        kind: Kind,
        step: number,
        payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
      ) => timedItem(kind, step, payload),
    },
  ] as const;
  const cancelEvidence = [
    { kind: 'cancellation_pending', payload: {} },
    { kind: 'cancellation_rejected', payload: { reason: 'venue_busy' } },
  ] as const;
  const cases = orderings.flatMap((order) =>
    (['adjusted_fill', 'fills_limit_exceeded'] as const).flatMap((reason) =>
      cancelEvidence.map((cancel) => ({ ...order, reason, cancel })),
    ),
  );

  it.each(cases)(
    'keeps the order uncertain and open when $reason is followed by $cancel.kind under $facts.ordering ordering',
    ({ facts, at, reason, cancel }) => {
      const interpretation = interpret(
        exactTen,
        [
          at('submission_accepted', 1, {
            orderRef: 'v-1',
            correlationId: actionIdText,
          }),
          at('fill', 2, {
            orderRef: 'v-1',
            fillRef: 'v-1-f1',
            quantity: '4',
            price: '1',
            fee: '0.01',
            feeAsset: 'USD',
          }),
          at('order_status', 2, {
            orderRef: 'v-1',
            status: 'working',
            filledQuantity: '4',
            remainingQuantity: '6',
          }),
          at('uncertain', 3, { reason }),
          at(cancel.kind, 4, cancel.payload),
        ],
        facts,
      );

      expectUnresolvedOpenOrder(interpretation);
      expect(interpretation.financialResult?.filledQuantity).toBe('4');
    },
  );

  it.each(orderings)(
    'keeps an accepted order uncertain when the uncertainty is its only later evidence and a cancel follows under $facts.ordering ordering',
    ({ facts, at }) => {
      const interpretation = interpret(
        exactTen,
        [
          at('submission_accepted', 1, {
            orderRef: 'v-1',
            correlationId: actionIdText,
          }),
          at('uncertain', 2, { reason: 'fills_limit_exceeded' }),
          at('cancellation_pending', 3, {}),
        ],
        facts,
      );

      expectUnresolvedOpenOrder(interpretation);
      expect(interpretation.cancellation).toBe('pending');
    },
  );

  it('keeps the order uncertain when an uncertainty shares the latest status source sequence and a cancel follows', () => {
    const interpretation = interpret(exactTen, [
      accepted(1),
      orderStatus(2, 'working', '0', '10'),
      item('uncertain', 2, { reason: 'adjusted_fill' }),
      item('cancellation_pending', 3, {}),
    ]);

    expectUnresolvedOpenOrder(interpretation);
    expect(interpretation.cancellation).toBe('pending');
  });

  it.each(orderings)(
    'clears an uncertainty once a later status follows it, even when a cancel lands in between, under $facts.ordering ordering',
    ({ facts, at }) => {
      const interpretation = interpret(
        exactTen,
        [
          at('submission_accepted', 1, {
            orderRef: 'v-1',
            correlationId: actionIdText,
          }),
          at('uncertain', 2, { reason: 'venue_response_lost' }),
          at('cancellation_pending', 3, {}),
          at('order_status', 4, {
            orderRef: 'v-1',
            status: 'working',
            filledQuantity: '0',
            remainingQuantity: '10',
          }),
        ],
        facts,
      );

      expect(interpretation.status).toBe('working');
      expect(interpretation.cancellation).toBe('pending');
    },
  );
});

describe('exchange interpretation of source-sequence ordering ties', () => {
  it('ranks a status without a source sequence below every sequenced status under source-sequence ordering, even when it was observed later', () => {
    const interpretation = interpret(exactTen, [
      accepted(0),
      orderStatus(1, 'cancelled', '0', '0'),
      timedItem('order_status', 9, {
        orderRef: 'v-1',
        status: 'working',
        filledQuantity: '0',
        remainingQuantity: '10',
      }),
    ]);

    expect(interpretation.status).toBe('cancelled_before_fill');
    expect(interpretation.books?.order.status).toBe('cancelled');
  });

  it('carries the highest source sequence into books provenance even when that evidence was observed before lower-sequence evidence', () => {
    const acceptedObservedLater = item(
      'submission_accepted',
      1,
      { orderRef: 'v-1', correlationId: actionIdText },
      { observed: observedAt(9) },
    );
    const workingObservedEarlier = item(
      'order_status',
      2,
      { orderRef: 'v-1', status: 'working', filledQuantity: '0', remainingQuantity: '10' },
      { observed: observedAt(5) },
    );

    for (const arrival of [
      [acceptedObservedLater, workingObservedEarlier],
      [workingObservedEarlier, acceptedObservedLater],
    ]) {
      expect(interpret(exactTen, arrival).books?.provenance).toStrictEqual({
        bindingId,
        sourceSequence: 2,
        observedAt: observedAt(5),
      });
    }
  });
});
