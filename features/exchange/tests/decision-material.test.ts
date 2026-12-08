import {
  DecisionMaterialSchema,
  decisionMaterialDigest,
  type DecisionMaterial,
  type DecisionMaterialSource,
} from '@stendar/control/authority/proposals';
import { EffectFactsSchema } from '@stendar/control/contracts';
import { exchangeDecisionMaterial } from '@stendar/feature-exchange/assembly';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

const capabilityDigest = 'ab'.repeat(32);

const controlCurrencyValuation = {
  quote: { kind: 'control_currency' },
  fee: { kind: 'control_currency' },
};

const limitBuyEnvelope = {
  schemaVersion: 2,
  workspaceId: 'ws_1',
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1.05',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.25',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: { bindingId: 'binding_1', revision: 1, capabilityDigest, connectorId: null },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-10-07T17:00:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: controlCurrencyValuation,
};

const marketSellEnvelope = {
  ...limitBuyEnvelope,
  side: 'sell',
  quantity: '3',
  orderType: 'market',
  limitPrice: null,
  worstPrice: '0.95',
  timeInForce: 'immediate_or_cancel',
  completion: { kind: 'minimum', minimumQuantity: '2' },
  validUntil: '2026-10-07T16:46:00.000Z',
  sellValuationBid: '0.95',
};

const limitBuyPreview = {
  revision: 'exchange-preview.v2',
  instrumentId: 'VTK-USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  priceBound: '1.05',
  priceBoundSetBy: 'caller',
  priceBoundQuote: null,
  priceBoundMargin: null,
  estimatedPrice: '1.03',
  feeBound: '0.25',
  worstCaseNotional: '10.75',
  completion: { kind: 'exact', quantity: '10' },
  validUntil: '2026-10-07T17:00:00.000Z',
  executionPosture: 'verification_fixture',
  bindingId: 'binding_1',
  quoteObservedAt: '2026-10-07T16:44:30.000Z',
};

const limitBuySource: DecisionMaterialSource = {
  effectType: 'exchange',
  envelope: limitBuyEnvelope,
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'ws_1',
    accountId: 'acct_1',
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'binding_1',
    bindingRevision: 1,
    capabilityDigest,
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '10.75',
    count: 1,
  }),
  preview: limitBuyPreview,
  validUntil: '2026-10-07T17:00:00.000Z',
};

const sourceWith = (
  envelope: Readonly<Record<string, unknown>> & { readonly validUntil: string },
): DecisionMaterialSource => ({
  ...limitBuySource,
  envelope,
  validUntil: envelope.validUntil,
});

const approvalConsequences =
  'Approving once lets local-runtime submit this exact order before the approval expires. Worst-case notional is reserved before submission. Nothing is submitted if the plan expires, policy denies it, or an emergency stop applies.';
const verificationSentence =
  ' This plan uses the verification venue. Its results are not live or paper evidence.';
const parityLine = {
  label: 'USDC valuation',
  value:
    'Stendar values USDC at one US dollar for this order. Turn this off with stendar valuation parity off.',
  disclosureClass: 'terms',
};

const materialStrings = (material: DecisionMaterial): readonly string[] => [
  material.title,
  material.consequences,
  material.feeExplanation,
  ...material.lines.flatMap((line) => [line.label, line.value]),
];

describe('exchange decision material', () => {
  it('presents the limit-buy example as the hand-written material, with the account and execution binding as identifier lines, every other line as terms, and the verification-venue sentence', () => {
    expect(exchangeDecisionMaterial(limitBuySource)).toEqual({
      revision: 'decision-material.v1',
      effectType: 'exchange',
      title: 'Buy 10 VTK-USD',
      lines: [
        { label: 'Account', value: 'acct_1', disclosureClass: 'identifier' },
        { label: 'Instrument', value: 'VTK-USD', disclosureClass: 'terms' },
        { label: 'Side', value: 'buy', disclosureClass: 'terms' },
        { label: 'Quantity', value: '10', disclosureClass: 'terms' },
        { label: 'Order type', value: 'limit', disclosureClass: 'terms' },
        { label: 'Limit price', value: '1.05 USD', disclosureClass: 'terms' },
        { label: 'Time in force', value: 'good_til_cancelled', disclosureClass: 'terms' },
        { label: 'Completion', value: 'exactly 10', disclosureClass: 'terms' },
        { label: 'Fee bound', value: '0.25 USD', disclosureClass: 'terms' },
        {
          label: 'Valuation',
          value: 'quote control_currency, fee control_currency',
          disclosureClass: 'terms',
        },
        { label: 'Worst-case notional', value: '10.75 USD', disclosureClass: 'terms' },
        {
          label: 'Execution binding',
          value: 'binding_1 revision 1',
          disclosureClass: 'identifier',
        },
        { label: 'Execution posture', value: 'verification_fixture', disclosureClass: 'terms' },
        { label: 'Plan valid until', value: '2026-10-07T17:00:00.000Z', disclosureClass: 'terms' },
      ],
      consequences:
        'Approving once lets local-runtime submit this exact order before the approval expires. Worst-case notional is reserved before submission. Nothing is submitted if the plan expires, policy denies it, or an emergency stop applies. This plan uses the verification venue. Its results are not live or paper evidence.',
      feeExplanation:
        "Fees follow the execution binding's fee schedule and are at most 0.25 USD for this order. Each fee is recorded once as an incurred cost linked to its fill.",
      expiresAt: '2026-10-07T17:00:00.000Z',
    });
  });

  it('presents a market sell with its worst price, minimum completion, and hand-computed worst-case notional of 3.1', () => {
    const material = exchangeDecisionMaterial(sourceWith(marketSellEnvelope));

    expect(material.title).toBe('Sell 3 VTK-USD');
    expect(material.lines).toEqual([
      { label: 'Account', value: 'acct_1', disclosureClass: 'identifier' },
      { label: 'Instrument', value: 'VTK-USD', disclosureClass: 'terms' },
      { label: 'Side', value: 'sell', disclosureClass: 'terms' },
      { label: 'Quantity', value: '3', disclosureClass: 'terms' },
      { label: 'Order type', value: 'market', disclosureClass: 'terms' },
      { label: 'Worst price', value: '0.95 USD', disclosureClass: 'terms' },
      { label: 'Time in force', value: 'immediate_or_cancel', disclosureClass: 'terms' },
      { label: 'Completion', value: 'at least 2', disclosureClass: 'terms' },
      { label: 'Fee bound', value: '0.25 USD', disclosureClass: 'terms' },
      {
        label: 'Valuation',
        value: 'quote control_currency, fee control_currency',
        disclosureClass: 'terms',
      },
      { label: 'Worst-case notional', value: '3.1 USD', disclosureClass: 'terms' },
      { label: 'Execution binding', value: 'binding_1 revision 1', disclosureClass: 'identifier' },
      { label: 'Execution posture', value: 'verification_fixture', disclosureClass: 'terms' },
      { label: 'Plan valid until', value: '2026-10-07T16:46:00.000Z', disclosureClass: 'terms' },
    ]);
    expect(material.expiresAt).toBe('2026-10-07T16:46:00.000Z');
  });

  it('takes expiresAt from the source validUntil', () => {
    const material = exchangeDecisionMaterial({
      ...limitBuySource,
      validUntil: '2026-10-07T16:55:00.000Z',
    });

    expect(material.expiresAt).toBe('2026-10-07T16:55:00.000Z');
  });

  it.each(['local_simulation', 'paper_mode', 'live_rail'])(
    'omits the verification-venue sentence for a %s envelope',
    (executionPosture) => {
      const material = exchangeDecisionMaterial(
        sourceWith({ ...limitBuyEnvelope, executionPosture }),
      );

      expect(material.consequences).toBe(approvalConsequences);
      expect(material.lines[12]).toEqual({
        label: 'Execution posture',
        value: executionPosture,
        disclosureClass: 'terms',
      });
    },
  );

  it('uses no verified, safe, trusted, or guaranteed wording in any string for any posture or order type', () => {
    const postures = ['verification_fixture', 'local_simulation', 'paper_mode', 'live_rail'];
    for (const envelope of [limitBuyEnvelope, marketSellEnvelope]) {
      for (const executionPosture of postures) {
        const material = exchangeDecisionMaterial(sourceWith({ ...envelope, executionPosture }));
        for (const text of materialStrings(material)) {
          expect(text).not.toMatch(/verified|safe|trusted|guaranteed/iu);
        }
      }
    }
  });
});

describe('exchange decision material for a worst price Stendar set', () => {
  const marketBuyEnvelope = {
    ...limitBuyEnvelope,
    orderType: 'market',
    limitPrice: null,
    worstPrice: '1.05',
    timeInForce: 'immediate_or_cancel',
  };
  const derivedSource = (
    envelope: Readonly<Record<string, unknown>> & { readonly validUntil: string },
    source: { readonly priceBoundQuote: string; readonly priceBoundMargin: string },
  ): DecisionMaterialSource => ({
    ...sourceWith(envelope),
    preview: { ...limitBuyPreview, priceBoundSetBy: 'stendar', ...source },
  });

  it.each([
    [
      'a buy from the ask plus the margin',
      marketBuyEnvelope,
      { priceBoundQuote: '1', priceBoundMargin: '0.05' },
      '1.05 USD',
      'Stendar, from the ask of 1 USD plus a 5% margin',
    ],
    [
      'a sell from the bid minus the margin',
      marketSellEnvelope,
      { priceBoundQuote: '1', priceBoundMargin: '0.05' },
      '0.95 USD',
      'Stendar, from the bid of 1 USD minus a 5% margin',
    ],
    [
      'a fractional percent margin',
      marketSellEnvelope,
      { priceBoundQuote: '0.9525', priceBoundMargin: '0.0025' },
      '0.95 USD',
      'Stendar, from the bid of 0.9525 USD minus a 0.25% margin',
    ],
  ])(
    'follows the worst price with a line saying Stendar set it from the quote and margin, for %s',
    (_case, envelope, source, worstPrice, explanation) => {
      const material = exchangeDecisionMaterial(derivedSource(envelope, source));
      const at = material.lines.findIndex((line) => line.label === 'Worst price');

      expect(material.lines.slice(at, at + 2)).toEqual([
        { label: 'Worst price', value: worstPrice, disclosureClass: 'terms' },
        { label: 'Worst price set by', value: explanation, disclosureClass: 'terms' },
      ]);
    },
  );

  it('adds no line about who set the worst price when the caller gave it', () => {
    const material = exchangeDecisionMaterial(sourceWith(marketSellEnvelope));

    expect(material.lines.map((line) => line.label)).not.toContain('Worst price set by');
  });

  it('reads a plan that a build before the price-bound source stored, whose preview names no one who set the worst price, as a worst price the caller gave', () => {
    const storedBeforePriceBoundSource = {
      revision: 'exchange-preview.v2',
      instrumentId: 'VTK-USD',
      side: 'sell',
      quantity: '3',
      orderType: 'market',
      priceBound: '0.95',
      estimatedPrice: '0.96',
      feeBound: '0.01',
      worstCaseNotional: '2.86',
      completion: { kind: 'minimum', minimumQuantity: '2' },
      validUntil: '2026-10-07T16:46:00.000Z',
      executionPosture: 'verification_fixture',
      bindingId: 'binding_1',
      quoteObservedAt: '2026-10-07T16:44:30.000Z',
      feeAsset: 'USD',
      feeRate: null,
      readiness: [{ control: { kind: 'requested_execution_posture' }, result: 'pass' }],
      warnings: [],
      providerEstimates: null,
      display: { requestedQuoteNotional: null },
    };

    const material = exchangeDecisionMaterial({
      ...sourceWith(marketSellEnvelope),
      preview: storedBeforePriceBoundSource,
    });

    expect(material.lines).toContainEqual({
      label: 'Worst price',
      value: '0.95 USD',
      disclosureClass: 'terms',
    });
    expect(material.lines.map((line) => line.label)).not.toContain('Worst price set by');
  });
});

describe('exchange decision material bounds', () => {
  const longestDecimal = '999999999999999999.999999999999999999';
  const longestBase = 'B'.repeat(16);
  const longestQuote = 'Q'.repeat(16);
  const longestFee = 'F'.repeat(16);
  const longestAccountId = 'a'.repeat(256);
  const longestBindingId = 'b'.repeat(230);
  const longestValidUntil = `2026-10-07T17:00:00.${'0'.repeat(230)}+05:30`;

  const longestQuantityEnvelope = {
    ...limitBuyEnvelope,
    accountId: longestAccountId,
    baseAsset: longestBase,
    quoteAsset: longestQuote,
    side: 'sell',
    quantity: longestDecimal,
    orderType: 'market',
    limitPrice: null,
    worstPrice: '0.000000000000000001',
    sellValuationBid: '0.000000000000000001',
    timeInForce: 'immediate_or_cancel',
    feeAsset: longestFee,
    feeBound: '0.000000000000000001',
    completion: { kind: 'minimum', minimumQuantity: '999999999999999999.999999999999999998' },
    executionBinding: {
      bindingId: longestBindingId,
      revision: Number.MAX_SAFE_INTEGER,
      capabilityDigest,
      connectorId: null,
    },
    executionPosture: 'verification_fixture',
    validUntil: longestValidUntil,
  };

  const longestPriceEnvelope = {
    ...longestQuantityEnvelope,
    quantity: '1',
    orderType: 'limit',
    limitPrice: '499999999999999999.999999999999999999',
    worstPrice: null,
    feeBound: '499999999999999999.999999999999999999',
    feeRate: '0.999999999999999999',
    completion: { kind: 'exact', quantity: '1' },
    valuation: {
      quote: {
        kind: 'stablecoin_parity',
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        rate: '1',
      },
      fee: {
        kind: 'stablecoin_parity',
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        rate: '1',
      },
    },
  };

  it('keeps the longest quantity, completion, assets, account, binding, and validity inside every bound without shortening them', () => {
    const material = exchangeDecisionMaterial(sourceWith(longestQuantityEnvelope));

    expect(DecisionMaterialSchema.safeParse(material).success).toBe(true);
    expect(material.title).toBe(`Sell ${longestDecimal} ${longestBase}-${longestQuote}`);
    expect(material.lines).toEqual([
      { label: 'Account', value: longestAccountId, disclosureClass: 'identifier' },
      { label: 'Instrument', value: `${longestBase}-${longestQuote}`, disclosureClass: 'terms' },
      { label: 'Side', value: 'sell', disclosureClass: 'terms' },
      { label: 'Quantity', value: longestDecimal, disclosureClass: 'terms' },
      { label: 'Order type', value: 'market', disclosureClass: 'terms' },
      {
        label: 'Worst price',
        value: `0.000000000000000001 ${longestQuote}`,
        disclosureClass: 'terms',
      },
      { label: 'Time in force', value: 'immediate_or_cancel', disclosureClass: 'terms' },
      {
        label: 'Completion',
        value: 'at least 999999999999999999.999999999999999998',
        disclosureClass: 'terms',
      },
      {
        label: 'Fee bound',
        value: `0.000000000000000001 ${longestFee}`,
        disclosureClass: 'terms',
      },
      {
        label: 'Valuation',
        value: 'quote control_currency, fee control_currency',
        disclosureClass: 'terms',
      },
      { label: 'Worst-case notional', value: '1.000000000000000001 USD', disclosureClass: 'terms' },
      {
        label: 'Execution binding',
        value: `${longestBindingId} revision 9007199254740991`,
        disclosureClass: 'identifier',
      },
      { label: 'Execution posture', value: 'verification_fixture', disclosureClass: 'terms' },
      { label: 'Plan valid until', value: longestValidUntil, disclosureClass: 'terms' },
    ]);
  });

  it('keeps the longest price, fee bound, fee rate, fee explanation, worst-case notional, parity line, and parity consequences inside every bound', () => {
    const material = exchangeDecisionMaterial(sourceWith(longestPriceEnvelope));

    expect(DecisionMaterialSchema.safeParse(material).success).toBe(true);
    expect(material.lines).toHaveLength(16);
    expect(material.lines[11]).toEqual(parityLine);
    expect(material.lines[5]).toEqual({
      label: 'Limit price',
      value: `499999999999999999.999999999999999999 ${longestQuote}`,
      disclosureClass: 'terms',
    });
    expect(material.lines[8]).toEqual({
      label: 'Fee bound',
      value: `499999999999999999.999999999999999999 ${longestFee}`,
      disclosureClass: 'terms',
    });
    expect(material.lines[9]).toEqual({
      label: 'Fee rate',
      value: '0.999999999999999999',
      disclosureClass: 'terms',
    });
    expect(material.lines[12]).toEqual({
      label: 'Worst-case notional',
      value: '999999999999999999.999999999999999998 USD',
      disclosureClass: 'terms',
    });
    expect(material.feeExplanation).toBe(
      `Fees follow the execution binding's fee schedule and are at most 499999999999999999.999999999999999999 ${longestFee} for this order. Each fee is recorded once as an incurred cost linked to its fill.`,
    );
    expect(material.consequences).toBe(
      `${approvalConsequences}${verificationSentence} Stendar values USDC at one US dollar for this order. Turn this off with stendar valuation parity off.`,
    );
  });

  it.each([
    ['an account ID', { accountId: `${longestAccountId}a` }],
    [
      'an execution binding ID',
      {
        executionBinding: {
          bindingId: `${longestBindingId}b`,
          revision: Number.MAX_SAFE_INTEGER,
          capabilityDigest,
          connectorId: null,
        },
      },
    ],
    ['a validUntil', { validUntil: `2026-10-07T17:00:00.${'0'.repeat(231)}+05:30` }],
  ])('rejects instead of shortening %s one character past its line bound', (_name, override) => {
    expect(() =>
      exchangeDecisionMaterial(sourceWith({ ...longestQuantityEnvelope, ...override })),
    ).toThrow(ZodError);
  });
});

describe('exchange decision material digest', () => {
  it('changes the material digest when the quantity changes', () => {
    const changed = sourceWith({
      ...limitBuyEnvelope,
      quantity: '11',
      completion: { kind: 'exact', quantity: '11' },
    });

    expect(decisionMaterialDigest(exchangeDecisionMaterial(changed))).not.toBe(
      decisionMaterialDigest(exchangeDecisionMaterial(limitBuySource)),
    );
  });

  it('keeps the material digest when only the preview changes', () => {
    const changed = {
      ...limitBuySource,
      preview: { ...limitBuyPreview, estimatedPrice: '1.04' },
    };

    expect(decisionMaterialDigest(exchangeDecisionMaterial(changed))).toBe(
      decisionMaterialDigest(exchangeDecisionMaterial(limitBuySource)),
    );
  });
});

describe('exchange decision material source', () => {
  it('throws a TypeError for a source whose effect type is not exchange', () => {
    expect(() => exchangeDecisionMaterial({ ...limitBuySource, effectType: 'transfer' })).toThrow(
      TypeError,
    );
  });

  it.each([
    [
      'says Stendar set the worst price but names no quote or margin',
      { priceBoundSetBy: 'stendar' },
    ],
    [
      'says the caller set the worst price but names a quote and margin',
      { priceBoundQuote: '1', priceBoundMargin: '0.05' },
    ],
    ['names no one who set the worst price', { priceBoundSetBy: undefined }],
  ])('rejects a preview that %s', (_case, source) => {
    expect(() =>
      exchangeDecisionMaterial({ ...limitBuySource, preview: { ...limitBuyPreview, ...source } }),
    ).toThrow(ZodError);
  });

  it('rejects an envelope the exchange envelope schema refuses', () => {
    expect(() =>
      exchangeDecisionMaterial(
        sourceWith({ ...limitBuyEnvelope, completion: { kind: 'exact', quantity: '9' } }),
      ),
    ).toThrow(ZodError);
  });
});

describe('exchange decision material for version 2 plans', () => {
  const connectionBindingId = `con_${'a'.repeat(32)}`;
  const parityFee = {
    kind: 'stablecoin_parity',
    asset: 'USDC',
    connectorId: 'coinbase-advanced-trade',
    rate: '1',
  };
  const btcLimitBuyEnvelope = {
    schemaVersion: 2,
    workspaceId: 'ws_1',
    accountId: 'acct_1',
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '0.01',
    orderType: 'limit',
    limitPrice: '60000',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USDC',
    feeSource: 'binding_schedule',
    feeBound: '3.6',
    feeRate: '0.006',
    completion: { kind: 'exact', quantity: '0.01' },
    executionBinding: {
      bindingId: connectionBindingId,
      revision: 3,
      capabilityDigest,
      connectorId: 'coinbase-advanced-trade',
    },
    executionPosture: 'live_rail',
    requiredRecoveryStrength: 'none',
    validUntil: '2026-10-07T17:00:00.000Z',
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: parityFee },
  };
  const paritySentence = ` ${parityLine.value}`;

  it('presents the parity-fee limit buy with the fee rate, valuation, and USDC valuation lines after the fee bound, the 603.6 worst case, and the parity sentence at the end of its consequences', () => {
    const material = exchangeDecisionMaterial(sourceWith(btcLimitBuyEnvelope));

    expect(material).toEqual({
      revision: 'decision-material.v1',
      effectType: 'exchange',
      title: 'Buy 0.01 BTC-USD',
      lines: [
        { label: 'Account', value: 'acct_1', disclosureClass: 'identifier' },
        { label: 'Instrument', value: 'BTC-USD', disclosureClass: 'terms' },
        { label: 'Side', value: 'buy', disclosureClass: 'terms' },
        { label: 'Quantity', value: '0.01', disclosureClass: 'terms' },
        { label: 'Order type', value: 'limit', disclosureClass: 'terms' },
        { label: 'Limit price', value: '60000 USD', disclosureClass: 'terms' },
        { label: 'Time in force', value: 'good_til_cancelled', disclosureClass: 'terms' },
        { label: 'Completion', value: 'exactly 0.01', disclosureClass: 'terms' },
        { label: 'Fee bound', value: '3.6 USDC', disclosureClass: 'terms' },
        { label: 'Fee rate', value: '0.006', disclosureClass: 'terms' },
        {
          label: 'Valuation',
          value: 'quote control_currency, fee stablecoin_parity',
          disclosureClass: 'terms',
        },
        parityLine,
        { label: 'Worst-case notional', value: '603.6 USD', disclosureClass: 'terms' },
        {
          label: 'Execution binding',
          value: `${connectionBindingId} revision 3`,
          disclosureClass: 'identifier',
        },
        { label: 'Execution posture', value: 'live_rail', disclosureClass: 'terms' },
        { label: 'Plan valid until', value: '2026-10-07T17:00:00.000Z', disclosureClass: 'terms' },
      ],
      consequences: `${approvalConsequences}${paritySentence}`,
      feeExplanation:
        "Fees follow the execution binding's fee schedule and are at most 3.6 USDC for this order. Each fee is recorded once as an incurred cost linked to its fill.",
      expiresAt: '2026-10-07T17:00:00.000Z',
    });
  });

  it('ends the consequences with the parity sentence and adds the USDC valuation terms line when only the quote basis uses parity, after the verification-venue sentence', () => {
    const material = exchangeDecisionMaterial(
      sourceWith({
        ...btcLimitBuyEnvelope,
        quoteAsset: 'USDC',
        feeAsset: 'USD',
        executionPosture: 'verification_fixture',
        valuation: { quote: parityFee, fee: { kind: 'control_currency' } },
      }),
    );

    expect(material.consequences).toBe(
      `${approvalConsequences}${verificationSentence}${paritySentence}`,
    );
    expect(material.lines[10]).toEqual({
      label: 'Valuation',
      value: 'quote stablecoin_parity, fee control_currency',
      disclosureClass: 'terms',
    });
    expect(material.lines[11]).toEqual(parityLine);
  });

  it('carries no parity sentence, no USDC valuation line, and no fee rate line for a flat-fee plan valued in the control currency on both bases', () => {
    const material = exchangeDecisionMaterial(
      sourceWith({
        ...btcLimitBuyEnvelope,
        feeAsset: 'USD',
        feeBound: '0.25',
        feeRate: null,
        valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
      }),
    );

    expect(material.consequences).toBe(approvalConsequences);
    expect(material.lines.map((line) => line.label)).not.toContain('Fee rate');
    expect(material.lines.map((line) => line.label)).not.toContain('USDC valuation');
    expect(material.lines.slice(8, 11)).toEqual([
      { label: 'Fee bound', value: '0.25 USD', disclosureClass: 'terms' },
      {
        label: 'Valuation',
        value: 'quote control_currency, fee control_currency',
        disclosureClass: 'terms',
      },
      { label: 'Worst-case notional', value: '600.25 USD', disclosureClass: 'terms' },
    ]);
  });

  it('refuses the retired version 1 envelope, which carries no schemaVersion, valuation, or fee rate', () => {
    const {
      schemaVersion: _schemaVersion,
      feeRate: _feeRate,
      valuation: _valuation,
      ...versionOneFields
    } = limitBuyEnvelope;
    const versionOne = {
      ...versionOneFields,
      executionBinding: { bindingId: 'binding_1', revision: 1, capabilityDigest },
    };

    expect(() => exchangeDecisionMaterial(sourceWith(versionOne))).toThrow(ZodError);
  });

  it('refuses a version 2 envelope whose fee rate is above one', () => {
    expect(() =>
      exchangeDecisionMaterial(sourceWith({ ...btcLimitBuyEnvelope, feeRate: '1.5' })),
    ).toThrow(ZodError);
  });
});
