import { createHash } from 'node:crypto';
import { StoredPlanSchema, type ReadOnlyAccess, type StoredPlan } from '@stendar/control/actions';
import {
  DEFAULT_CAPABILITY_CONTROLS,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import {
  parseDecimal,
  type ValuationBasis,
  type ValuationBasisReader,
} from '@stendar/control/contracts';
import {
  ExchangeCapabilityFactsSchema,
  ExchangePlanInputV2Schema,
  ExchangePreviewV2Schema,
  ExchangeQuoteSchema,
  exchangeEvidence,
  interpretExchangeEvidence,
  type ExchangeExecutionBinding,
  type ExchangeOrderRequest,
  type ExchangePlanV2Preparation,
  type ExchangePlanningContext,
  type ExchangeProviderPreview,
  type ExchangeQuote,
  type ExchangeQuoteRead,
  type ExchangeReadinessEntry,
} from '@stendar/feature-exchange';
import { planExchangeV2 } from '../src/planning-v2.js';
import { makeExchangeLiveControlFacts } from '@stendar/feature-exchange/assembly';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const nowMilliseconds = Date.parse('2026-11-14T15:00:00.000Z');
const capabilityDigest = 'cd'.repeat(32);
const connectionBindingId = `con_${'a'.repeat(32)}`;

const coinbaseFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'none' },
  lookup: 'none',
  ordering: 'provider_timestamp',
  recoveryStrength: 'none',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  orderShapes: [
    { orderType: 'limit', timeInForce: 'good_til_cancelled' },
    { orderType: 'market', timeInForce: 'immediate_or_cancel' },
  ],
  feeSchedule: { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset' },
  maximumFillsPerOrder: 1000,
});

const venueFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
  lookup: 'conclusive',
  ordering: 'source_sequence',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 25,
});

const usdcSettlementContext = {
  connectorId: 'coinbase-advanced-trade',
  connectorRevision: 3,
  accountId: 'acct_1',
  settlementAsset: 'USDC',
  canTrade: true,
  feeRate: parseDecimal('0.006'),
  baseIncrement: parseDecimal('0.00000001'),
  baseMinimumSize: parseDecimal('0.00000001'),
  priceIncrement: parseDecimal('0.01'),
} as const satisfies ExchangePlanningContext;

const openControls: CapabilityControlsDocument = {
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['limit', 'market'],
  instruments: { kind: 'any' },
  limits: {
    perOrderNotional: { kind: 'value', notional: parseDecimal('1000') },
    rollingNotional: { kind: 'unbounded' },
    rollingOrderCount: { kind: 'unbounded' },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: parseDecimal('0.01'),
};

const parity: ValuationBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
};

const controlCurrency: ValuationBasis = { kind: 'control_currency' };

const parityRuleReader = (parityEnabled: boolean) => {
  const requests: { readonly asset: string; readonly connectorId: string | null }[] = [];
  const reader: ValuationBasisReader = {
    basisFor: (request) =>
      Effect.sync(() => {
        requests.push(request);
        if (request.asset === 'USD') return controlCurrency;
        return parityEnabled &&
          request.asset === 'USDC' &&
          request.connectorId === 'coinbase-advanced-trade'
          ? parity
          : null;
      }),
  };
  return { reader, requests };
};

const quoteRead = (quote: ExchangeQuote | null): ExchangeQuoteRead =>
  quote === null ? { kind: 'unavailable' } : { kind: 'quote', quote };

const btcQuote = ExchangeQuoteSchema.parse({
  instrumentId: 'BTC-USD',
  bid: '59990',
  ask: '60010',
  observedAt: '2026-11-14T14:59:30.000Z',
  sourceSequence: 0,
});

const connectionBinding = ({
  events,
  executionPosture = 'verification_fixture',
  context = usdcSettlementContext,
  preview = { estimatedAveragePrice: parseDecimal('59990'), estimatedFee: parseDecimal('3.59') },
}: {
  readonly events: string[];
  readonly executionPosture?: 'live_rail' | 'verification_fixture';
  readonly context?: ExchangePlanningContext | null;
  readonly preview?: ExchangeProviderPreview | null;
}) => {
  const previewOrders: ExchangeOrderRequest[] = [];
  const binding: ExchangeExecutionBinding = {
    bindingId: connectionBindingId,
    revision: 1,
    capabilityFacts: coinbaseFacts,
    capabilityDigest,
    executionPosture,
    quote: () =>
      Effect.sync(() => {
        events.push('quote');
        return { kind: 'quote' as const, quote: btcQuote };
      }),
    observe: () => Effect.die(new Error('planning never observes')),
    submit: () => Effect.die(new Error('planning never submits')),
    lookup: () => Effect.die(new Error('planning never looks up')),
    cancel: () => Effect.die(new Error('planning never cancels')),
    planningContext: (_access, request) =>
      Effect.sync(() => {
        events.push(`planningContext:${request.instrumentId}`);
        return context;
      }),
    providerPreview: (_access, order) =>
      Effect.sync(() => {
        events.push('providerPreview');
        previewOrders.push(order);
        return preview;
      }),
  };
  return { binding, previewOrders };
};

const venueBinding = (events: string[]): ExchangeExecutionBinding => ({
  bindingId: 'binding_1',
  revision: 1,
  capabilityFacts: venueFacts,
  capabilityDigest,
  executionPosture: 'verification_fixture',
  quote: () =>
    Effect.sync(() => {
      events.push('quote');
      return { kind: 'unavailable' as const };
    }),
  observe: () => Effect.die(new Error('planning never observes')),
  submit: () => Effect.die(new Error('planning never submits')),
  lookup: () => Effect.die(new Error('planning never looks up')),
  cancel: () => Effect.die(new Error('planning never cancels')),
});

const btcLimitBuy = {
  accountId: 'acct_1',
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '0.01',
  orderType: 'limit',
  limitPrice: '60000',
  timeInForce: 'good_til_cancelled',
  bindingId: connectionBindingId,
  executionPosture: 'verification_fixture',
};

const prepare = ({
  input = btcLimitBuy,
  binding,
  controls = openControls,
  valuation = parityRuleReader(true).reader,
}: {
  readonly input?: Readonly<Record<string, unknown>>;
  readonly binding: ExchangeExecutionBinding;
  readonly controls?: CapabilityControlsDocument | null;
  readonly valuation?: ValuationBasisReader;
}) =>
  Effect.runPromise(
    planExchangeV2({
      input: ExchangePlanInputV2Schema.parse(input),
      workspaceId: 'ws_1',
      binding,
      access: { bindingId: binding.bindingId } as ReadOnlyAccess,
      controls,
      valuation,
    }),
  );

const built = (preparation: ExchangePlanV2Preparation) => {
  if (preparation.kind !== 'prepared') {
    throw new Error(`expected a prepared plan, got ${preparation.blocker.code}`);
  }
  return preparation.build(nowMilliseconds);
};

const planned = (preparation: ExchangePlanV2Preparation) => {
  const result = built(preparation);
  if (result.kind !== 'plan') throw new Error(`expected a plan, got ${result.blocker.code}`);
  return result;
};

const pass = (control: ExchangeReadinessEntry['control']): ExchangeReadinessEntry => ({
  control,
  result: 'pass',
});

const fail = (control: ExchangeReadinessEntry['control']): ExchangeReadinessEntry => ({
  control,
  result: 'fail',
});

const capabilityControl = (
  field: Extract<ExchangeReadinessEntry['control'], { kind: 'capability_control' }>['field'],
) => ({ kind: 'capability_control' as const, bindingId: connectionBindingId, field });

const capabilityFieldsInTableOrder = [
  'liveExecutionEnabled',
  'allowLiveTrading',
  'liveOrderTypes',
  'instruments',
  'limits.perOrderNotional',
  'limits.rollingNotional',
  'limits.rollingOrderCount',
  'weakRecovery',
] as const;

const postureControl = { kind: 'requested_execution_posture' as const };
const canTradeControl = { kind: 'provider_permission' as const, permission: 'can_trade' as const };

const btcLimitBuyCanonicalJson =
  '{"accountId":"acct_1","baseAsset":"BTC","completion":{"kind":"exact","quantity":"0.01"},"executionBinding":{"bindingId":"con_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","capabilityDigest":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","connectorId":"coinbase-advanced-trade","revision":3},"executionPosture":"verification_fixture","feeAsset":"USDC","feeBound":"3.6","feeRate":"0.006","feeSource":"binding_schedule","limitPrice":"60000","orderType":"limit","permittedVariation":{"kind":"within_price_bound"},"quantity":"0.01","quoteAsset":"USD","requiredRecoveryStrength":"none","schemaVersion":2,"side":"buy","timeInForce":"good_til_cancelled","validUntil":"2026-11-14T15:15:00.000Z","valuation":{"fee":{"asset":"USDC","connectorId":"coinbase-advanced-trade","kind":"stablecoin_parity","rate":"1"},"quote":{"kind":"control_currency"}},"workspaceId":"ws_1","worstPrice":null}';

describe('version 2 exchange planning on a connection-backed binding', () => {
  it('a USD-quoted limit buy on a USDC-settlement account binds a USDC fee at parity, the worked-example fee bound, and the parity warning', async () => {
    const events: string[] = [];
    const { binding } = connectionBinding({ events });
    const result = planned(await prepare({ binding }));

    expect(result.envelope).toMatchObject({
      schemaVersion: 2,
      feeAsset: 'USDC',
      feeBound: '3.6',
      feeRate: '0.006',
      valuation: { quote: controlCurrency, fee: parity },
      executionBinding: {
        bindingId: connectionBindingId,
        revision: 3,
        capabilityDigest,
        connectorId: 'coinbase-advanced-trade',
      },
      requiredRecoveryStrength: 'none',
      completion: { kind: 'exact', quantity: '0.01' },
    });
    expect(result.effectFacts.worstCaseNotional).toBe('603.6');
    expect(result.effectFacts.recoveryStrength).toBe('none');
    expect(result.digest).toBe(sha256(btcLimitBuyCanonicalJson));
    expect(ExchangePreviewV2Schema.parse(result.preview)).toMatchObject({
      revision: 'exchange-preview.v2',
      feeAsset: 'USDC',
      feeRate: '0.006',
      feeBound: '3.6',
      worstCaseNotional: '603.6',
      warnings: [
        { code: 'stablecoin_parity_assumed', turnOffCommand: 'stendar valuation parity off' },
      ],
      display: { requestedQuoteNotional: null },
    });
  });

  it('lists every conjunction control in the spec table order with its result when every control passes', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({ binding });
    const expected = [
      pass(postureControl),
      ...capabilityFieldsInTableOrder.map((field) => pass(capabilityControl(field))),
      pass(canTradeControl),
    ];
    expect(preparation.readiness).toEqual(expected);
    expect(planned(preparation).preview.readiness).toEqual(expected);
  });

  it('labels the provider order preview estimates and asks the provider about the planned order', async () => {
    const { binding, previewOrders } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding }));
    expect(result.preview.providerEstimates).toEqual({
      source: 'provider_preview',
      estimatedAveragePrice: '59990',
      estimatedFee: '3.59',
    });
    expect(result.preview.estimatedPrice).toBe('60010');
    expect(previewOrders).toEqual([
      {
        accountId: 'acct_1',
        instrumentId: 'BTC-USD',
        side: 'buy',
        quantity: '0.01',
        orderType: 'limit',
        limitPrice: '60000',
        worstPrice: null,
        timeInForce: 'good_til_cancelled',
      },
    ]);
  });

  it('shows no provider estimates when the provider preview is unavailable', async () => {
    const { binding } = connectionBinding({ events: [], preview: null });
    expect(planned(await prepare({ binding })).preview.providerEstimates).toBeNull();
  });

  it('with USDC parity turned off, the USDC fee asset has no valuation and planning returns VALUATION_UNAVAILABLE naming USDC', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({ binding, valuation: parityRuleReader(false).reader });
    expect(preparation).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'VALUATION_UNAVAILABLE',
        message: matching.stringContaining('USDC'),
        control: { kind: 'valuation_rule', asset: 'USDC' },
      },
      readiness: [pass(postureControl)],
    });
  });

  it('a product quoted in an asset other than USD or USDC returns VALUATION_UNAVAILABLE naming the quote asset', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({
      binding,
      input: { ...btcLimitBuy, quoteAsset: 'EUR' },
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: {
        code: 'VALUATION_UNAVAILABLE',
        control: { kind: 'valuation_rule', asset: 'EUR' },
      },
    });
  });

  it('a USDC-quoted product takes its fee in USDC even on a USD-settlement account', async () => {
    const { binding } = connectionBinding({
      events: [],
      context: { ...usdcSettlementContext, settlementAsset: 'USD' },
    });
    const result = planned(
      await prepare({ binding, input: { ...btcLimitBuy, quoteAsset: 'USDC' } }),
    );
    expect(result.envelope.feeAsset).toBe('USDC');
    expect(result.envelope.valuation).toEqual({ quote: parity, fee: parity });
  });

  it('a USD-quoted product on a USD-settlement account binds the control-currency basis and carries no parity warning', async () => {
    const { binding } = connectionBinding({
      events: [],
      context: { ...usdcSettlementContext, settlementAsset: 'USD' },
    });
    const result = planned(await prepare({ binding }));
    expect(result.envelope.feeAsset).toBe('USD');
    expect(result.envelope.valuation).toEqual({ quote: controlCurrency, fee: controlCurrency });
    expect(result.preview.warnings).toEqual([]);
  });

  it('a paper_mode request returns PAPER_UNAVAILABLE with reason sandbox_static_responses and makes no binding call', async () => {
    const events: string[] = [];
    const { binding } = connectionBinding({ events });
    const valuation = parityRuleReader(true);
    const preparation = await prepare({
      binding,
      valuation: valuation.reader,
      input: { ...btcLimitBuy, executionPosture: 'paper_mode' },
    });
    expect(preparation).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'PAPER_UNAVAILABLE',
        message: matching.stringContaining('sandbox_static_responses'),
      },
      readiness: [],
    });
    expect(events).toEqual([]);
    expect(valuation.requests).toEqual([]);
  });

  it('a live_rail request on a fixture binding returns PLAN_INPUT_INVALID naming requested_execution_posture before any binding call', async () => {
    const events: string[] = [];
    const { binding } = connectionBinding({ events });
    const preparation = await prepare({
      binding,
      input: { ...btcLimitBuy, executionPosture: 'live_rail' },
    });
    expect(preparation).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'PLAN_INPUT_INVALID',
        message: matching.any(String),
        control: postureControl,
      },
      readiness: [fail(postureControl)],
    });
    expect(events).toEqual([]);
  });

  it('a verification_fixture limit request on a live_rail binding returns PLAN_INPUT_INVALID, so only a live_rail plan reaches a live venue, and exchange.plan refuses a live_rail limit order', async () => {
    const events: string[] = [];
    const { binding } = connectionBinding({ events, executionPosture: 'live_rail' });
    const preparation = await prepare({ binding, input: btcLimitBuy });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'PLAN_INPUT_INVALID', control: postureControl },
    });
    expect(events).toEqual([]);
  });

  it('an order type paired with a time in force the binding does not declare is unsupported', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({
      binding,
      input: { ...btcLimitBuy, timeInForce: 'immediate_or_cancel' },
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'BINDING_CAPABILITY_UNSUPPORTED' },
      readiness: [pass(postureControl)],
    });
  });

  it('an unreadable provider account context blocks planning with a retry message', async () => {
    const { binding } = connectionBinding({ events: [], context: null });
    expect(await prepare({ binding })).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'BINDING_CAPABILITY_UNSUPPORTED',
        message: "the provider's account context could not be read; retry planning",
      },
      readiness: [pass(postureControl)],
    });
  });

  it('with default capability controls, planning returns WEAK_RECOVERY_NOT_ACCEPTED and readiness shows every capability control failing', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({ binding, controls: DEFAULT_CAPABILITY_CONTROLS });
    expect(preparation).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'WEAK_RECOVERY_NOT_ACCEPTED',
        message: matching.any(String),
        control: capabilityControl('weakRecovery'),
      },
      readiness: [
        pass(postureControl),
        ...capabilityFieldsInTableOrder.map((field) => fail(capabilityControl(field))),
      ],
    });
  });

  it('a capability control other than weakRecovery that fails stays in readiness without blocking planning', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(
      await prepare({
        binding,
        controls: {
          ...openControls,
          liveExecutionEnabled: false,
          limits: {
            ...openControls.limits,
            perOrderNotional: { kind: 'value', notional: parseDecimal('603.59') },
          },
        },
      }),
    );
    expect(result.preview.readiness).toEqual([
      pass(postureControl),
      fail(capabilityControl('liveExecutionEnabled')),
      pass(capabilityControl('allowLiveTrading')),
      pass(capabilityControl('liveOrderTypes')),
      pass(capabilityControl('instruments')),
      fail(capabilityControl('limits.perOrderNotional')),
      pass(capabilityControl('limits.rollingNotional')),
      pass(capabilityControl('limits.rollingOrderCount')),
      pass(capabilityControl('weakRecovery')),
      pass(canTradeControl),
    ]);
  });

  it('a per-order limit equal to the worst-case notional passes, because the fee is part of the worst case', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(
      await prepare({
        binding,
        controls: {
          ...openControls,
          limits: {
            ...openControls.limits,
            perOrderNotional: { kind: 'value', notional: parseDecimal('603.6') },
          },
        },
      }),
    );
    expect(result.preview.readiness).toContainEqual(
      pass(capabilityControl('limits.perOrderNotional')),
    );
  });

  it('a connection-backed binding without capability controls fails planning instead of skipping the controls', async () => {
    const { binding } = connectionBinding({ events: [] });
    await expect(prepare({ binding, controls: null })).rejects.toThrow(
      /carries no capability controls/u,
    );
  });

  it.each([
    ['another account', 'acct_other'],
    ['the account in another letter case', 'ACCT_1'],
    ['the account with a trailing space', 'acct_1 '],
  ])(
    "a plan that names %s than its binding's returns PLAN_INPUT_INVALID before quoting or previewing, so account-scoped policy binds the funds that move",
    async (_label, accountId) => {
      const events: string[] = [];
      const { binding } = connectionBinding({ events });
      const preparation = await prepare({ binding, input: { ...btcLimitBuy, accountId } });
      expect(preparation).toEqual({
        kind: 'blocked',
        blocker: { code: 'PLAN_INPUT_INVALID', message: matching.any(String) },
        readiness: [pass(postureControl)],
      });
      expect(events).toStrictEqual(['planningContext:BTC-USD']);
      expect(JSON.stringify(preparation)).not.toContain(accountId);
    },
  );

  it("a sell that names another account cannot plan a sale from the binding's account", async () => {
    const events: string[] = [];
    const { binding, previewOrders } = connectionBinding({ events });
    const { limitPrice: _limitPrice, ...withoutLimitPrice } = btcLimitBuy;
    const preparation = await prepare({
      binding,
      input: {
        ...withoutLimitPrice,
        accountId: 'acct_other',
        side: 'sell',
        orderType: 'market',
        worstPrice: '59000',
        timeInForce: 'immediate_or_cancel',
      },
    });
    expect(preparation.kind === 'blocked' ? preparation.blocker.code : preparation.kind).toBe(
      'PLAN_INPUT_INVALID',
    );
    expect(previewOrders).toStrictEqual([]);
    expect(events).not.toContain('quote');
  });

  it("a plan that names the binding's account plans and asks the provider about that account", async () => {
    const { binding, previewOrders } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding }));
    expect(result.envelope.accountId).toBe(usdcSettlementContext.accountId);
    expect(previewOrders.map((order) => order.accountId)).toStrictEqual([
      usdcSettlementContext.accountId,
    ]);
  });

  it('a key that cannot trade returns PROVIDER_PERMISSION_MISSING naming can_trade', async () => {
    const { binding } = connectionBinding({
      events: [],
      context: { ...usdcSettlementContext, canTrade: false },
    });
    const preparation = await prepare({ binding });
    expect(preparation).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'PROVIDER_PERMISSION_MISSING',
        message: matching.any(String),
        control: canTradeControl,
      },
      readiness: [
        pass(postureControl),
        ...capabilityFieldsInTableOrder.map((field) => pass(capabilityControl(field))),
        fail(canTradeControl),
      ],
    });
  });

  it('a quote notional of 100 at a price bound of 30000 plans 0.00333333 base units and shows the notional for display', async () => {
    const { binding } = connectionBinding({ events: [] });
    const { quantity: _quantity, ...withoutQuantity } = btcLimitBuy;
    const result = planned(
      await prepare({
        binding,
        input: { ...withoutQuantity, quoteNotional: '100', limitPrice: '30000' },
      }),
    );
    expect(result.envelope.quantity).toBe('0.00333333');
    expect(result.envelope.completion).toEqual({ kind: 'exact', quantity: '0.00333333' });
    expect(result.preview.quantity).toBe('0.00333333');
    expect(result.preview.display).toEqual({ requestedQuoteNotional: '100' });
    expect(JSON.stringify(result.envelope)).not.toContain('"100"');
  });

  it('a quote notional below the product minimum returns PLAN_INPUT_INVALID with the readiness built before storage', async () => {
    const { binding } = connectionBinding({
      events: [],
      context: { ...usdcSettlementContext, baseMinimumSize: parseDecimal('0.001') },
    });
    const { quantity: _quantity, ...withoutQuantity } = btcLimitBuy;
    const preparation = await prepare({
      binding,
      input: { ...withoutQuantity, quoteNotional: '10', limitPrice: '65000' },
    });
    expect(built(preparation)).toEqual({
      kind: 'blocked',
      blocker: { code: 'PLAN_INPUT_INVALID', message: matching.any(String) },
      readiness: preparation.readiness,
    });
    expect(preparation.readiness).toHaveLength(10);
  });

  it('a plan validity outside the M3 bounds is blocked inside the build and carries the readiness', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({
      binding,
      input: { ...btcLimitBuy, validityMilliseconds: 1 },
    });
    expect(built(preparation)).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'PLAN_VALIDITY_OUT_OF_RANGE' },
      readiness: preparation.readiness,
    });
  });

  it('an exact completion that differs from the planned quantity returns PLAN_INPUT_INVALID', async () => {
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({
      binding,
      input: { ...btcLimitBuy, completion: { kind: 'exact', quantity: '0.02' } },
    });
    expect(built(preparation)).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'PLAN_INPUT_INVALID' },
    });
  });
});

describe('version 2 exchange planning on a static binding', () => {
  const venueLimitBuy = {
    accountId: 'acct_1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '1.05',
    timeInForce: 'good_til_cancelled',
    completion: { kind: 'exact', quantity: '10' },
    bindingId: 'binding_1',
    executionPosture: 'verification_fixture',
  };

  it("plans the verification venue by M3's rules: flat fee bound, no fee rate, the binding revision, and only the posture in readiness", async () => {
    const valuation = parityRuleReader(true);
    const result = planned(
      await prepare({
        binding: venueBinding([]),
        input: venueLimitBuy,
        controls: null,
        valuation: valuation.reader,
      }),
    );
    expect(result.envelope).toMatchObject({
      feeAsset: 'USD',
      feeBound: '0.25',
      feeRate: null,
      executionBinding: { bindingId: 'binding_1', revision: 1, connectorId: null },
      requiredRecoveryStrength: 'conclusive_lookup',
      valuation: { quote: controlCurrency, fee: controlCurrency },
    });
    expect(result.effectFacts.worstCaseNotional).toBe('10.75');
    expect(result.preview).toMatchObject({
      feeRate: null,
      readiness: [pass(postureControl)],
      warnings: [],
      providerEstimates: null,
    });
    expect(valuation.requests).toEqual([
      { asset: 'USD', connectorId: null },
      { asset: 'USD', connectorId: null },
    ]);
  });

  it('a paper_mode request on a static binding returns PAPER_UNAVAILABLE with reason no_paper_venue', async () => {
    const events: string[] = [];
    const preparation = await prepare({
      binding: venueBinding(events),
      input: { ...venueLimitBuy, executionPosture: 'paper_mode' },
      controls: null,
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'PAPER_UNAVAILABLE', message: matching.stringContaining('no_paper_venue') },
    });
    expect(events).toEqual([]);
  });

  it("keeps M3's capability check for a static binding without declared order shapes", async () => {
    const preparation = await prepare({
      binding: {
        ...venueBinding([]),
        capabilityFacts: ExchangeCapabilityFactsSchema.parse({
          ...venueFacts,
          timeInForce: ['good_til_cancelled'],
        }),
      },
      input: { ...venueLimitBuy, timeInForce: 'immediate_or_cancel' },
      controls: null,
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'BINDING_CAPABILITY_UNSUPPORTED' },
    });
  });

  it('refuses a static binding without conclusive lookup, because no capability controls guard its weak recovery', async () => {
    const preparation = await prepare({
      binding: {
        ...venueBinding([]),
        capabilityFacts: ExchangeCapabilityFactsSchema.parse({
          ...venueFacts,
          recoveryStrength: 'none',
        }),
      },
      input: venueLimitBuy,
      controls: null,
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'BINDING_CAPABILITY_UNSUPPORTED' },
    });
  });

  it('a static binding whose flat fee asset has no valuation returns VALUATION_UNAVAILABLE naming that asset', async () => {
    const preparation = await prepare({
      binding: {
        ...venueBinding([]),
        capabilityFacts: ExchangeCapabilityFactsSchema.parse({
          ...venueFacts,
          feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USDC', amountPerFill: '0.01' },
        }),
      },
      input: venueLimitBuy,
      controls: null,
    });
    expect(preparation).toMatchObject({
      kind: 'blocked',
      blocker: {
        code: 'VALUATION_UNAVAILABLE',
        control: { kind: 'valuation_rule', asset: 'USDC' },
      },
    });
  });

  const quotingVenue = (quote: ExchangeQuote | null): ExchangeExecutionBinding => ({
    ...venueBinding([]),
    quote: () => Effect.succeed(quoteRead(quote)),
  });
  const vtkQuote = ExchangeQuoteSchema.parse({
    instrumentId: 'VTK-USD',
    bid: '1.01',
    ask: '1.03',
    observedAt: '2026-11-14T14:59:30.000Z',
    sourceSequence: 7,
  });

  it('previews a buy at the quote ask and a sell at the quote bid, with the quote observation time', async () => {
    const buy = planned(await prepare({ binding: quotingVenue(vtkQuote), input: venueLimitBuy }));
    const sell = planned(
      await prepare({
        binding: quotingVenue(vtkQuote),
        input: { ...venueLimitBuy, side: 'sell' },
      }),
    );
    expect(buy.preview).toMatchObject({
      estimatedPrice: '1.03',
      quoteObservedAt: '2026-11-14T14:59:30.000Z',
    });
    expect(sell.preview.estimatedPrice).toBe('1.01');
  });

  it('previews no estimated price or observation time without a quote or with a quote for another instrument', async () => {
    const otherInstrument = ExchangeQuoteSchema.parse({ ...vtkQuote, instrumentId: 'VTK-EUR' });
    for (const quote of [null, otherInstrument]) {
      const result = planned(await prepare({ binding: quotingVenue(quote), input: venueLimitBuy }));
      expect(result.preview).toMatchObject({ estimatedPrice: null, quoteObservedAt: null });
    }
  });

  it('blocks a buy with QUOTE_UNAVAILABLE when the venue answers a quote that cannot be read', async () => {
    const result = await prepare({
      binding: { ...venueBinding([]), quote: () => Effect.succeed({ kind: 'malformed' }) },
      input: venueLimitBuy,
    });
    expect(result).toMatchObject({ kind: 'blocked', blocker: { code: 'QUOTE_UNAVAILABLE' } });
  });

  it('gives two plans from the same input and time with different quotes the same digest and different previews', async () => {
    const quoted = planned(
      await prepare({ binding: quotingVenue(vtkQuote), input: venueLimitBuy }),
    );
    const unquoted = planned(await prepare({ binding: quotingVenue(null), input: venueLimitBuy }));
    expect(quoted.digest).toBe(unquoted.digest);
    expect(quoted.preview).not.toEqual(unquoted.preview);
  });

  it('sets validUntil exactly 900,000 milliseconds after now without a requested validity, and one minute after now with a 60,000 millisecond validity', async () => {
    const standard = planned(await prepare({ binding: venueBinding([]), input: venueLimitBuy }));
    const oneMinute = planned(
      await prepare({
        binding: venueBinding([]),
        input: { ...venueLimitBuy, validityMilliseconds: 60_000 },
      }),
    );
    expect(standard.envelope.validUntil).toBe('2026-11-14T15:15:00.000Z');
    expect(oneMinute.envelope.validUntil).toBe('2026-11-14T15:01:00.000Z');
  });

  it('a quote notional on a static binding returns PLAN_INPUT_INVALID, because the binding declares no base increment', async () => {
    const { quantity: _quantity, completion: _completion, ...withoutQuantity } = venueLimitBuy;
    const preparation = await prepare({
      binding: venueBinding([]),
      input: { ...withoutQuantity, quoteNotional: '10' },
      controls: null,
    });
    expect(built(preparation)).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'PLAN_INPUT_INVALID' },
    });
  });
});

const stored = (plan: {
  readonly envelope: unknown;
  readonly digest: string;
  readonly effectFacts: unknown;
  readonly preview: unknown;
}): StoredPlan =>
  StoredPlanSchema.parse({
    id: `pln_${'b'.repeat(32)}`,
    principalKind: 'agent',
    principalId: 'agent_01',
    workspaceId: 'ws_1',
    effectType: 'exchange',
    envelope: plan.envelope,
    digest: plan.digest,
    effectFacts: plan.effectFacts,
    preview: plan.preview,
    executionPosture: (plan.effectFacts as { readonly executionPosture: string }).executionPosture,
    validUntil: (plan.envelope as { readonly validUntil: string }).validUntil,
    createdAt: new Date(nowMilliseconds).toISOString(),
  });

describe('exchange live-control facts reader', () => {
  const connectionPlan = async (executionPosture: 'live_rail' | 'verification_fixture') => {
    const { binding } = connectionBinding({ events: [], executionPosture });
    return planned(await prepare({ binding, input: { ...btcLimitBuy, executionPosture } }));
  };

  const recordingFactsReader = (owner: string | null) => {
    const lookups: string[] = [];
    const factsFor = makeExchangeLiveControlFacts({
      owningWorkspaceOf: (bindingId) => {
        lookups.push(bindingId);
        return owner;
      },
    });
    return { lookups, factsFor };
  };
  const exchangeLiveControlFacts = recordingFactsReader('ws_owner').factsFor;

  it.each([
    ['the workspace the lookup names', 'ws_owner'],
    ['null when no connection is known to own the binding', null],
  ])(
    'returns the plan facts with the connector from the envelope and, as the owning workspace, %s, looked up by the plan binding, for a version 2 plan on a connection-backed binding',
    async (_case, owner) => {
      const { lookups, factsFor } = recordingFactsReader(owner);
      expect(factsFor(stored(await connectionPlan('live_rail')))).toEqual({
        bindingId: connectionBindingId,
        bindingWorkspaceId: owner,
        connectorId: 'coinbase-advanced-trade',
        orderType: 'limit',
        instrumentId: 'BTC-USD',
        quoteAsset: 'USD',
        feeAsset: 'USDC',
        worstCaseNotional: '603.6',
        requiredRecoveryStrength: 'none',
        valuation: { quote: controlCurrency, fee: parity },
      });
      expect(lookups).toEqual([connectionBindingId]);
    },
  );

  it('returns null without looking up an owning workspace for a version 2 plan on a static binding', async () => {
    const result = planned(
      await prepare({
        binding: venueBinding([]),
        controls: null,
        input: {
          accountId: 'acct_1',
          baseAsset: 'VTK',
          quoteAsset: 'USD',
          side: 'buy',
          quantity: '10',
          orderType: 'limit',
          limitPrice: '1.05',
          timeInForce: 'good_til_cancelled',
          bindingId: 'binding_1',
          executionPosture: 'verification_fixture',
        },
      }),
    );
    const { lookups, factsFor } = recordingFactsReader('ws_owner');
    expect(factsFor(stored(result))).toBeNull();
    expect(lookups).toEqual([]);
  });

  it('fails on a plan with the retired version 1 envelope, which carries no schemaVersion', async () => {
    const result = await connectionPlan('verification_fixture');
    const {
      schemaVersion: _schemaVersion,
      feeRate: _feeRate,
      valuation: _valuation,
      ...versionOneFields
    } = result.envelope;
    const versionOne = stored({
      ...result,
      envelope: {
        ...versionOneFields,
        executionBinding: {
          bindingId: result.envelope.executionBinding.bindingId,
          revision: result.envelope.executionBinding.revision,
          capabilityDigest: result.envelope.executionBinding.capabilityDigest,
        },
      },
    });
    expect(() => exchangeLiveControlFacts(versionOne)).toThrow(TypeError);
  });

  it('fails instead of skipping live controls for a live plan that carries no connection-backed facts', async () => {
    const result = planned(
      await prepare({
        binding: { ...venueBinding([]), executionPosture: 'live_rail' },
        controls: null,
        input: {
          accountId: 'acct_1',
          baseAsset: 'VTK',
          quoteAsset: 'USD',
          side: 'buy',
          quantity: '10',
          orderType: 'limit',
          limitPrice: '1.05',
          timeInForce: 'good_til_cancelled',
          bindingId: 'binding_1',
          executionPosture: 'live_rail',
        },
      }),
    );
    expect(() => exchangeLiveControlFacts(stored(result))).toThrow(TypeError);
  });

  it('fails when the stored effect facts name another binding or worst case than the envelope', async () => {
    const result = await connectionPlan('verification_fixture');
    const otherBinding = stored({
      ...result,
      effectFacts: { ...result.effectFacts, bindingId: `con_${'b'.repeat(32)}` },
    });
    const smallerWorstCase = stored({
      ...result,
      effectFacts: { ...result.effectFacts, worstCaseNotional: '1' },
    });
    expect(() => exchangeLiveControlFacts(otherBinding)).toThrow(TypeError);
    expect(() => exchangeLiveControlFacts(smallerWorstCase)).toThrow(TypeError);
  });

  it('fails on an exchange plan whose envelope matches neither version', async () => {
    const result = await connectionPlan('verification_fixture');
    const tampered = stored({
      ...result,
      envelope: { ...result.envelope, feeRate: '2' },
    });
    expect(() => exchangeLiveControlFacts(tampered)).toThrow(TypeError);
  });
});

describe('version 2 exchange planning values a sell at no less than the venue bid', () => {
  const btcLimitSell = (quantity: string, limitPrice: string) => ({
    ...btcLimitBuy,
    side: 'sell',
    quantity,
    limitPrice,
  });
  const { limitPrice: _limitPrice, ...btcBuyWithoutLimit } = btcLimitBuy;
  const btcMarketSell = {
    ...btcBuyWithoutLimit,
    side: 'sell',
    orderType: 'market',
    worstPrice: '59000',
    timeInForce: 'immediate_or_cancel',
  };
  const perOrderLimit = (notional: string): CapabilityControlsDocument => ({
    ...openControls,
    limits: {
      ...openControls.limits,
      perOrderNotional: { kind: 'value', notional: parseDecimal(notional) },
    },
  });

  it('a limit sell priced below the venue bid plans a worst case no smaller than quantity times bid, so a per-order limit below the value sold fails readiness, and the live-control facts carry that worst case', async () => {
    const { binding } = connectionBinding({ events: [], executionPosture: 'live_rail' });
    const result = planned(
      await prepare({
        binding,
        input: { ...btcLimitSell('1', '0.01'), executionPosture: 'live_rail' },
        controls: perOrderLimit('100'),
      }),
    );

    expect(result.envelope).toMatchObject({ sellValuationBid: '59990' });
    expect(result.envelope.feeBound).toBe('359.94');
    expect(result.effectFacts.worstCaseNotional).toBe('60349.94');
    expect(result.preview.worstCaseNotional).toBe('60349.94');
    expect(result.preview.readiness).toContainEqual(
      fail(capabilityControl('limits.perOrderNotional')),
    );
    const liveControlFacts = makeExchangeLiveControlFacts({ owningWorkspaceOf: () => 'ws_1' });
    expect(liveControlFacts(stored(result))?.worstCaseNotional).toBe('60349.94');
  });

  it("a limit sell's fee bound covers a fill at the venue bid above its limit", async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding, input: btcLimitSell('0.01', '59000') }));

    expect(result.envelope.feeBound).toBe('3.5994');
    expect(result.effectFacts.worstCaseNotional).toBe('603.4994');
  });

  it('a limit sell priced above the venue bid is valued at its limit price', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding, input: btcLimitSell('0.01', '61000') }));

    expect(result.envelope).toMatchObject({ sellValuationBid: '59990' });
    expect(result.envelope.feeBound).toBe('3.66');
    expect(result.effectFacts.worstCaseNotional).toBe('613.66');
  });

  it('a market sell is valued at the venue bid above its worst price', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding, input: btcMarketSell }));

    expect(result.envelope).toMatchObject({ sellValuationBid: '59990' });
    expect(result.envelope.feeBound).toBe('3.5994');
    expect(result.effectFacts.worstCaseNotional).toBe('603.4994');
  });

  it('a sell without a venue quote for its instrument returns QUOTE_UNAVAILABLE before the capability controls, and builds no plan', async () => {
    const otherInstrument = ExchangeQuoteSchema.parse({ ...btcQuote, instrumentId: 'BTC-EUR' });
    for (const quote of [null, otherInstrument]) {
      const { binding } = connectionBinding({ events: [] });
      const preparation = await prepare({
        binding: { ...binding, quote: () => Effect.succeed(quoteRead(quote)) },
        input: btcLimitSell('0.01', '59000'),
      });
      expect(preparation).toEqual({
        kind: 'blocked',
        blocker: {
          code: 'QUOTE_UNAVAILABLE',
          message:
            'the venue quote could not be read, and a sell is valued at no less than the venue bid; retry planning',
        },
        readiness: [pass(postureControl)],
      });
    }
  });

  const venueSell = {
    accountId: 'acct_1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'sell',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '0.9',
    timeInForce: 'good_til_cancelled',
    bindingId: 'binding_1',
    executionPosture: 'verification_fixture',
  };

  it('a static binding without a quote cannot plan a sell', async () => {
    const unquoted = await prepare({ binding: venueBinding([]), controls: null, input: venueSell });
    expect(unquoted).toMatchObject({ kind: 'blocked', blocker: { code: 'QUOTE_UNAVAILABLE' } });
  });

  it('a static binding with a quote values a sell at its bid and binds that bid', async () => {
    const quoted = planned(
      await prepare({
        binding: {
          ...venueBinding([]),
          quote: () =>
            Effect.succeed(
              quoteRead(
                ExchangeQuoteSchema.parse({
                  instrumentId: 'VTK-USD',
                  bid: '1.01',
                  ask: '1.03',
                  observedAt: '2026-11-14T14:59:30.000Z',
                  sourceSequence: 7,
                }),
              ),
            ),
        },
        controls: null,
        input: venueSell,
      }),
    );
    expect(quoted.envelope).toMatchObject({ sellValuationBid: '1.01' });
    expect(quoted.effectFacts.worstCaseNotional).toBe('10.35');
  });

  it('a quote-notional sell is sized at its price bound and valued at the venue bid, so readiness and the plan see the value of the quantity it sells', async () => {
    const { quantity: _quantity, ...sellWithoutQuantity } = btcLimitSell('1', '0.01');
    const { binding } = connectionBinding({ events: [] });
    const preparation = await prepare({
      binding,
      input: { ...sellWithoutQuantity, quoteNotional: '100' },
    });
    const result = planned(preparation);

    expect(result.envelope.quantity).toBe('10000');
    expect(result.effectFacts.worstCaseNotional).toBe('603499400');
    expect(preparation.readiness).toContainEqual(
      fail(capabilityControl('limits.perOrderNotional')),
    );
  });

  it('a buy binds no sell valuation bid', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding }));
    expect(result.envelope).not.toHaveProperty('sellValuationBid');
  });

  it('interprets a planned limit sell that fills at the venue bid above its limit, with fee rate times filled value, as succeeded rather than contradicted', async () => {
    const { binding } = connectionBinding({ events: [] });
    const result = planned(await prepare({ binding, input: btcLimitSell('0.01', '59000') }));
    const correlationId = `act_${'1'.repeat(32)}`;
    const timing = (sourceSequence: number) => ({
      sourceSequence,
      observedAt: `2026-11-14T15:01:0${sourceSequence}.000Z`,
      executionPosture: 'verification_fixture' as const,
    });

    const interpretation = interpretExchangeEvidence({
      plan: stored(result),
      envelope: result.envelope,
      evidence: [
        exchangeEvidence({
          kind: 'submission_accepted',
          payload: { orderRef: 'cb-1', correlationId },
          ...timing(1),
        }),
        exchangeEvidence({
          kind: 'fill',
          payload: {
            orderRef: 'cb-1',
            fillRef: 'cb-1-f1',
            quantity: '0.01',
            price: '59990',
            fee: '3.5994',
            feeAsset: 'USDC',
          },
          ...timing(2),
        }),
        exchangeEvidence({
          kind: 'order_status',
          payload: {
            orderRef: 'cb-1',
            status: 'filled',
            filledQuantity: '0.01',
            remainingQuantity: '0',
          },
          ...timing(3),
        }),
      ],
      facts: { ordering: 'source_sequence', maximumFillsPerOrder: 1000 },
    });

    expect(interpretation.status).toBe('succeeded');
    expect(interpretation.financialResult?.incurredFees).toBe('3.5994');
  });
});

describe('exchange preview price-bound source', () => {
  it.each([
    [
      'says the caller set the worst price but names a quote and margin',
      { priceBoundQuote: '60010', priceBoundMargin: '0.01' },
    ],
    [
      'says Stendar set the worst price but names no quote or margin',
      { priceBoundSetBy: 'stendar' },
    ],
  ])('the preview schema rejects a preview that %s', async (_case, source) => {
    const { binding } = connectionBinding({ events: [] });
    const { preview } = planned(await prepare({ binding }));

    expect(ExchangePreviewV2Schema.safeParse({ ...preview, ...source }).success).toBe(false);
  });
});
