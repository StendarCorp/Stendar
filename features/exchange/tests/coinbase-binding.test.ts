import {
  StoredPlanSchema,
  type ActionScopedAccess,
  type ProviderEvidence,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  DEFAULT_CAPABILITY_CONTROLS,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import { parseDecimal, type ValuationBasisReader } from '@stendar/control/contracts';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  ExchangePlanInputV2Schema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangeOrderRequestV2,
  exchangeOrderShapeSupported,
  interpretExchangeEvidence,
  type ExchangeEnvelopeV2,
  type ExchangeExecutionBinding,
  type ExchangeOrderRequest,
} from '@stendar/feature-exchange';
import { planExchangeV2 } from '../src/planning-v2.js';
import {
  COINBASE_CAPABILITY_FACTS,
  exchangeExecutionPort,
  makeCoinbaseExchangeBinding,
  type CoinbaseBindingClient,
  type CoinbaseBindingClientError,
} from '@stendar/feature-exchange/assembly';
import type {
  CoinbaseAccountListing,
  CoinbaseFill,
  CoinbaseHistoricalOrder,
  CoinbaseRegularFill,
} from '@stendar/provider-coinbase';
import {
  makeCoinbaseAuthorization,
  makeCoinbaseReadClient,
  makeCoinbaseTradeClient,
} from '@stendar/provider-coinbase/assembly';
import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

type ProviderHttpTransport = Parameters<typeof makeCoinbaseReadClient>[0]['transport'];

const CONNECTION_ID = 'con_0123456789abcdef0123456789abcdef';
const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const ACTION_ID = `act_${'1'.repeat(32)}`;
const CANCELLATION_CORRELATION_ID = `act_${'1'.repeat(32)}:cancel:1`;
const ORDER_ID = 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f70';
const NOW_MILLISECONDS = Date.parse('2026-11-12T16:00:30.000Z');
const NOW = '2026-11-12T16:00:30.000Z';
const ATTEMPT_RECORDED_AT = '2026-11-12T16:00:00.000Z';
const ATTEMPT_RECORDED_MILLISECONDS = Date.parse(ATTEMPT_RECORDED_AT);

const connection = {
  connectionId: CONNECTION_ID,
  connectorRevision: 3,
  rail: 'verification_fixture',
  portfolioUuid: PORTFOLIO_UUID,
  settlementAsset: 'USDC',
  canTrade: true,
} as const;

const readOnlyAccess = { bindingId: CONNECTION_ID } as unknown as ReadOnlyAccess;
const submissionAccess = {
  actionId: ACTION_ID,
  bindingId: CONNECTION_ID,
  correlationId: ACTION_ID,
} as unknown as ActionScopedAccess;
const cancellationAccess = {
  actionId: ACTION_ID,
  bindingId: CONNECTION_ID,
  correlationId: CANCELLATION_CORRELATION_ID,
} as unknown as ActionScopedAccess;

const marketBuy = {
  accountId: 'coinbase:fixture:3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b',
  instrumentId: 'BTC-USD',
  side: 'buy',
  quantity: '0.001',
  orderType: 'market',
  limitPrice: null,
  worstPrice: '61000',
  timeInForce: 'immediate_or_cancel',
} as ExchangeOrderRequest;

const limitBuy = {
  ...marketBuy,
  orderType: 'limit',
  limitPrice: '60000',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
} as ExchangeOrderRequest;

const marketBody = {
  client_order_id: ACTION_ID,
  product_id: 'BTC-USD',
  side: 'BUY',
  order_configuration: { sor_limit_ioc: { base_size: '0.001', limit_price: '61000' } },
  retail_portfolio_id: PORTFOLIO_UUID,
};

const marketSell = {
  ...marketBuy,
  side: 'sell',
  worstPrice: '59000.5',
} as ExchangeOrderRequest;

const marketSellBody = {
  ...marketBody,
  side: 'SELL',
  order_configuration: { sor_limit_ioc: { base_size: '0.001', limit_price: '59000.5' } },
};

const limitBody = {
  client_order_id: ACTION_ID,
  product_id: 'BTC-USD',
  side: 'BUY',
  order_configuration: {
    limit_limit_gtc: { base_size: '0.001', limit_price: '60000', post_only: false },
  },
  retail_portfolio_id: PORTFOLIO_UUID,
};

type ClientMethod = keyof CoinbaseBindingClient;

interface RecordedCall {
  readonly method: ClientMethod;
  readonly input: unknown;
}

type Replies = {
  readonly [Method in ClientMethod]?: ReturnType<CoinbaseBindingClient[Method]>;
};

const requestFailed = (reason: string, status: number | null): CoinbaseBindingClientError =>
  ({ _tag: 'CoinbaseRequestFailed', reason, status }) as CoinbaseBindingClientError;

const recordingBinding = (input: {
  readonly replies?: Replies;
  readonly clock?: () => number;
  readonly connection?: Parameters<typeof makeCoinbaseExchangeBinding>[0]['connection'];
}) => {
  const calls: RecordedCall[] = [];
  const replies = input.replies ?? {};
  const reply = <Method extends ClientMethod>(method: Method, value: unknown) => {
    calls.push({ method, input: value });
    const recorded = replies[method];
    return recorded ?? Effect.die(new Error(`unexpected Coinbase ${method} call`));
  };
  const client: CoinbaseBindingClient = {
    keyPermissions: () =>
      reply('keyPermissions', null) as ReturnType<CoinbaseBindingClient['keyPermissions']>,
    listAccounts: (value) =>
      reply('listAccounts', value) as ReturnType<CoinbaseBindingClient['listAccounts']>,
    previewOrder: (value) =>
      reply('previewOrder', value) as ReturnType<CoinbaseBindingClient['previewOrder']>,
    createOrder: (value) =>
      reply('createOrder', value) as ReturnType<CoinbaseBindingClient['createOrder']>,
    transactionSummary: () =>
      reply('transactionSummary', null) as ReturnType<CoinbaseBindingClient['transactionSummary']>,
    product: (value) => reply('product', value) as ReturnType<CoinbaseBindingClient['product']>,
    ticker: (value) => reply('ticker', value) as ReturnType<CoinbaseBindingClient['ticker']>,
    historicalOrder: (value) =>
      reply('historicalOrder', value) as ReturnType<CoinbaseBindingClient['historicalOrder']>,
    searchOrders: (value) =>
      reply('searchOrders', value) as ReturnType<CoinbaseBindingClient['searchOrders']>,
    listFills: (value) =>
      reply('listFills', value) as ReturnType<CoinbaseBindingClient['listFills']>,
    batchCancel: (value) =>
      reply('batchCancel', value) as ReturnType<CoinbaseBindingClient['batchCancel']>,
  };
  const binding = makeCoinbaseExchangeBinding({
    connection: input.connection ?? connection,
    client,
    nowMilliseconds: () => Effect.sync(() => input.clock?.() ?? NOW_MILLISECONDS),
  });
  return { binding, calls };
};

const callsTo = (calls: readonly RecordedCall[], method: ClientMethod) =>
  calls.filter((call) => call.method === method).map((call) => call.input);

const uncertaintyOf = <A, E>(program: Effect.Effect<A, E>): Promise<E> =>
  Effect.runPromise(Effect.flip(program));

const evidenceOf = (
  kind: ProviderEvidence['kind'],
  payload: Readonly<Record<string, unknown>>,
  observedAt = NOW,
) => ({
  kind,
  payload,
  sourceSequence: null,
  observedAt,
  executionPosture: 'verification_fixture',
});

describe('Coinbase exchange binding identity and capability facts', () => {
  it('takes its binding ID from the connection ID, its revision from the connector revision, and its execution posture from the rail', () => {
    const { binding } = recordingBinding({
      connection: { ...connection, rail: 'live_rail', connectorRevision: 7 },
    });
    expect({
      bindingId: binding.bindingId,
      revision: binding.revision,
      executionPosture: binding.executionPosture,
      capabilityFacts: binding.capabilityFacts,
    }).toStrictEqual({
      bindingId: CONNECTION_ID,
      revision: 7,
      executionPosture: 'live_rail',
      capabilityFacts: COINBASE_CAPABILITY_FACTS,
    });
  });

  it('declares capability facts that pass the exchange schema and support only the market IOC and limit GTC order shapes', () => {
    const facts = ExchangeCapabilityFactsSchema.parse(COINBASE_CAPABILITY_FACTS);
    expect({
      marketImmediateOrCancel: exchangeOrderShapeSupported(facts, 'market', 'immediate_or_cancel'),
      limitGoodTilCancelled: exchangeOrderShapeSupported(facts, 'limit', 'good_til_cancelled'),
      marketGoodTilCancelled: exchangeOrderShapeSupported(facts, 'market', 'good_til_cancelled'),
      limitImmediateOrCancel: exchangeOrderShapeSupported(facts, 'limit', 'immediate_or_cancel'),
    }).toStrictEqual({
      marketImmediateOrCancel: true,
      limitGoodTilCancelled: true,
      marketGoodTilCancelled: false,
      limitImmediateOrCancel: false,
    });
  });

  it('lets version 2 planning plan on the binding only when weak recovery is accepted, and binds recovery strength none', async () => {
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
    const valuation: ValuationBasisReader = {
      basisFor: (request) =>
        Effect.succeed(
          request.asset === 'USD'
            ? { kind: 'control_currency' }
            : {
                kind: 'stablecoin_parity',
                asset: 'USDC',
                connectorId: 'coinbase-advanced-trade',
                rate: '1',
              },
        ),
    };
    const prepare = (controls: CapabilityControlsDocument) => {
      const { binding } = recordingBinding({
        replies: {
          ticker: Effect.succeed({
            bid: parseDecimal('59990'),
            ask: parseDecimal('60010'),
            time: '2026-11-12T16:00:29.000Z',
            tradeId: 86326522,
          }),
          transactionSummary: Effect.succeed({
            makerFeeRate: parseDecimal('0.004'),
            takerFeeRate: parseDecimal('0.006'),
          }),
          product: Effect.succeed({
            baseIncrement: parseDecimal('0.00000001'),
            baseMinSize: parseDecimal('0.000001'),
            priceIncrement: parseDecimal('0.01'),
            status: 'online',
          }),
          previewOrder: Effect.succeed({
            estimatedAveragePrice: parseDecimal('60000'),
            estimatedFee: parseDecimal('0.36'),
            errors: [],
          }),
        },
      });
      return Effect.runPromise(
        planExchangeV2({
          input: ExchangePlanInputV2Schema.parse({
            accountId: marketBuy.accountId,
            baseAsset: 'BTC',
            quoteAsset: 'USD',
            side: 'buy',
            quantity: '0.001',
            orderType: 'limit',
            limitPrice: '60000',
            timeInForce: 'good_til_cancelled',
            bindingId: CONNECTION_ID,
            executionPosture: 'verification_fixture',
          }),
          workspaceId: 'ws_1',
          binding,
          access: readOnlyAccess,
          controls,
          valuation,
        }),
      );
    };
    const refused = await prepare(DEFAULT_CAPABILITY_CONTROLS);
    const accepted = await prepare(openControls);
    if (accepted.kind !== 'prepared')
      throw new Error(`expected a plan, got ${accepted.blocker.code}`);
    const result = accepted.build(NOW_MILLISECONDS);
    if (result.kind !== 'plan') throw new Error(`expected a plan, got ${result.blocker.code}`);
    expect({
      refused: refused.kind === 'blocked' ? refused.blocker.code : refused.kind,
      requiredRecoveryStrength: result.envelope.requiredRecoveryStrength,
      recoveryStrength: result.effectFacts.recoveryStrength,
    }).toStrictEqual({
      refused: 'WEAK_RECOVERY_NOT_ACCEPTED',
      requiredRecoveryStrength: 'none',
      recoveryStrength: 'none',
    });
  });

  it.each([
    [
      'quote',
      (binding: ReturnType<typeof recordingBinding>['binding'], access: never) =>
        binding.quote(access, { accountId: marketBuy.accountId, instrumentId: 'BTC-USD' }),
    ],
    [
      'observe',
      (binding: ReturnType<typeof recordingBinding>['binding'], access: never) =>
        binding.observe(access),
    ],
    [
      'submit',
      (binding: ReturnType<typeof recordingBinding>['binding'], access: never) =>
        binding.submit(access, marketBuy),
    ],
    [
      'cancelWithRequest',
      (binding: ReturnType<typeof recordingBinding>['binding'], access: never) =>
        binding.cancelWithRequest?.(access, {
          orderCorrelationId: ACTION_ID,
          providerOrderRef: ORDER_ID,
          attemptRecordedAt: ATTEMPT_RECORDED_AT,
          instrumentId: 'BTC-USD',
        }),
    ],
    [
      'lookupWithRequest',
      (binding: ReturnType<typeof recordingBinding>['binding'], access: never) =>
        binding.lookupWithRequest?.(access, lookupRequest(ORDER_ID)),
    ],
  ])('refuses %s access issued for another binding before calling Coinbase', (_label, call) => {
    const { binding, calls } = recordingBinding({});
    const foreign = {
      actionId: ACTION_ID,
      bindingId: 'con_ffffffffffffffffffffffffffffffff',
      correlationId: ACTION_ID,
    } as never;
    expect(() => call(binding, foreign)).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
  });
});

describe('Coinbase exchange binding submit', () => {
  it.each([
    ['a market buy, capped at its worst price,', marketBuy, marketBody],
    ['a market sell, floored at its worst price,', marketSell, marketSellBody],
    ['a limit order', limitBuy, limitBody],
  ])(
    'sends %s as the documented create body with the action ID as client order ID and the connection portfolio',
    async (_label, order, body) => {
      const { binding, calls } = recordingBinding({
        replies: {
          createOrder: Effect.succeed({
            kind: 'success',
            orderId: ORDER_ID,
            clientOrderId: ACTION_ID,
          }),
        },
      });
      await Effect.runPromise(binding.submit(submissionAccess, order));
      expect(callsTo(calls, 'createOrder')).toStrictEqual([body]);
    },
  );

  it('records submission_accepted with the Coinbase order ID when the response echoes the action ID', async () => {
    const { binding } = recordingBinding({
      replies: {
        createOrder: Effect.succeed({
          kind: 'success',
          orderId: ORDER_ID,
          clientOrderId: ACTION_ID,
        }),
      },
    });
    const evidence = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('submission_accepted', { orderRef: ORDER_ID, correlationId: ACTION_ID }),
    );
  });

  it.each([
    ['no client order ID', null],
    ['another client order ID', `act_${'2'.repeat(32)}`],
  ])(
    'treats a success that echoes %s as uncertainty client_order_id_not_echoed',
    async (_label, echoed) => {
      const { binding } = recordingBinding({
        replies: {
          createOrder: Effect.succeed({
            kind: 'success',
            orderId: ORDER_ID,
            clientOrderId: echoed,
          }),
        },
      });
      expect(await uncertaintyOf(binding.submit(submissionAccess, marketBuy))).toMatchObject({
        _tag: 'ExecutionUncertain',
        reason: 'client_order_id_not_echoed',
      });
    },
  );

  it('treats an echoed success whose order ID cannot be an order reference as uncertainty order_reference_invalid', async () => {
    const { binding } = recordingBinding({
      replies: {
        createOrder: Effect.succeed({
          kind: 'success',
          orderId: 'not an order id',
          clientOrderId: ACTION_ID,
        }),
      },
    });
    expect(await uncertaintyOf(binding.submit(submissionAccess, marketBuy))).toMatchObject({
      _tag: 'ExecutionUncertain',
      reason: 'order_reference_invalid',
    });
  });

  it('records success false as submission_rejected with the provider reason INSUFFICIENT_FUND as reasonCode insufficient_fund', async () => {
    const { binding } = recordingBinding({
      replies: {
        createOrder: Effect.succeed({ kind: 'failure', failureReason: 'INSUFFICIENT_FUND' }),
      },
    });
    const evidence = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('submission_rejected', { correlationId: ACTION_ID, reason: 'insufficient_fund' }),
    );
  });

  it.each([
    ['UNSUPPORTED_ORDER_CONFIGURATION', 'unsupported_order_configuration'],
    ['Invalid limit-price!', 'invalid_limit_price_'],
    ['9LIVES', 'r_9lives'],
    ['', 'r_'],
    ['É_ACCENTED', 'r___accented'],
    ['A'.repeat(80), 'a'.repeat(64)],
    ['1'.repeat(80), `r_${'1'.repeat(62)}`],
  ])(
    'turns the provider reason %j into a reasonCode that lower-cases, replaces other characters with underscores, prefixes r_ when it does not start with a letter, and keeps 64 characters',
    async (reason, code) => {
      const { binding } = recordingBinding({
        replies: { createOrder: Effect.succeed({ kind: 'failure', failureReason: reason }) },
      });
      const [evidence] = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
      expect(evidence?.payload).toStrictEqual({ correlationId: ACTION_ID, reason: code });
    },
  );

  it('treats a DUPLICATE_CLIENT_ORDER_ID rejection as uncertainty, because an order with that client order ID may exist', async () => {
    const { binding } = recordingBinding({
      replies: {
        createOrder: Effect.succeed({
          kind: 'failure',
          failureReason: 'DUPLICATE_CLIENT_ORDER_ID',
        }),
      },
    });
    expect(await uncertaintyOf(binding.submit(submissionAccess, marketBuy))).toMatchObject({
      _tag: 'ExecutionUncertain',
      reason: 'duplicate_client_order_id',
    });
  });

  it('records submission_rejected not_sent when the transport proves the create was never sent', async () => {
    const { binding } = recordingBinding({
      replies: { createOrder: Effect.fail(requestFailed('not_sent', null)) },
    });
    const evidence = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('submission_rejected', { correlationId: ACTION_ID, reason: 'not_sent' }),
    );
  });

  it.each([
    ['a timeout after the request was written', requestFailed('uncertain', null), 'uncertain'],
    ['an HTTP 401', requestFailed('credential_rejected', 401), 'credential_rejected'],
    ['an HTTP 429', requestFailed('rate_limited', 429), 'rate_limited'],
    ['an HTTP 500', requestFailed('provider_error', 500), 'provider_error'],
    ['an unparseable response', requestFailed('response_invalid', 200), 'response_invalid'],
    [
      'a missing protected secret',
      { _tag: 'ProtectedSecretMissing' } as CoinbaseBindingClientError,
      'protectedsecretmissing',
    ],
  ])(
    'treats %s on create as uncertainty, because the order may have been written',
    async (_label, failure, reason) => {
      const { binding } = recordingBinding({ replies: { createOrder: Effect.fail(failure) } });
      expect(await uncertaintyOf(binding.submit(submissionAccess, marketBuy))).toMatchObject({
        _tag: 'ExecutionUncertain',
        reason,
      });
    },
  );

  it.each([
    ['a limit order with immediate_or_cancel', { ...limitBuy, timeInForce: 'immediate_or_cancel' }],
    ['a market order with good_til_cancelled', { ...marketBuy, timeInForce: 'good_til_cancelled' }],
  ])('rejects %s as order_shape_unsupported without sending a create', async (_label, order) => {
    const { binding, calls } = recordingBinding({});
    const evidence = await Effect.runPromise(
      binding.submit(submissionAccess, order as ExchangeOrderRequest),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('submission_rejected', {
        correlationId: ACTION_ID,
        reason: 'order_shape_unsupported',
      }),
    );
    expect(calls).toStrictEqual([]);
  });

  it('takes the observedAt of submission, cancellation, and observation evidence from the injected clock', async () => {
    const laterIso = '2031-01-02T03:04:05.678Z';
    const later = Date.parse(laterIso);
    const { binding } = recordingBinding({
      clock: () => later,
      replies: {
        createOrder: Effect.succeed({ kind: 'failure', failureReason: 'INSUFFICIENT_FUND' }),
        batchCancel: Effect.succeed({ results: [{ kind: 'success', orderId: ORDER_ID }] }),
        listAccounts: listedAccounts('verification_fixture'),
      },
    });
    const [submitted] = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    const [cancelled] = await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, {
        orderCorrelationId: ACTION_ID,
        providerOrderRef: ORDER_ID,
        attemptRecordedAt: ATTEMPT_RECORDED_AT,
        instrumentId: 'BTC-USD',
      }),
    );
    const observed = await Effect.runPromise(binding.observe(readOnlyAccess));
    expect({
      submitted: submitted?.observedAt,
      cancelled: cancelled?.observedAt,
      observed: observed?.completeBalanceSnapshots?.map(
        (snapshot) => snapshot.provenance.observedAt,
      ),
    }).toStrictEqual({ submitted: laterIso, cancelled: laterIso, observed: [laterIso] });
  });
});

describe('Coinbase exchange binding account (RB-656-1)', () => {
  const OTHER_PORTFOLIO_UUID = '9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d';
  const otherAccount = `coinbase:fixture:${OTHER_PORTFOLIO_UUID}`;
  const acceptedCreate = Effect.succeed({
    kind: 'success',
    orderId: ORDER_ID,
    clientOrderId: ACTION_ID,
  } as const);

  const planningReplies = {
    transactionSummary: Effect.succeed({
      makerFeeRate: parseDecimal('0.004'),
      takerFeeRate: parseDecimal('0.006'),
    }),
    product: Effect.succeed({
      baseIncrement: parseDecimal('0.00000001'),
      baseMinSize: parseDecimal('0.000001'),
      priceIncrement: parseDecimal('0.01'),
      status: 'online',
    }),
  } satisfies Replies;

  const mismatchedAccounts = [
    ['another portfolio on the same rail', otherAccount],
    ['the same portfolio on the live rail', `coinbase:live:${PORTFOLIO_UUID}`],
    ['the portfolio UUID in upper case', `coinbase:fixture:${PORTFOLIO_UUID.toUpperCase()}`],
    ['the bare portfolio UUID', PORTFOLIO_UUID],
    ['a free-text account label', 'acct_main'],
    ['the books account with a trailing space', `${marketBuy.accountId} `],
  ] as const;

  it("sends a sell that names the connection's books account as a SELL against the connection portfolio", async () => {
    const { binding, calls } = recordingBinding({ replies: { createOrder: acceptedCreate } });
    const evidence = await Effect.runPromise(binding.submit(submissionAccess, marketSell));
    expect(evidence[0]?.kind).toBe('submission_accepted');
    expect(callsTo(calls, 'createOrder')).toStrictEqual([marketSellBody]);
  });

  it.each(mismatchedAccounts)(
    'refuses to submit an order naming %s as submission_rejected account_mismatch, before calling Coinbase',
    async (_label, accountId) => {
      const { binding, calls } = recordingBinding({ replies: { createOrder: acceptedCreate } });
      const evidence = await Effect.runPromise(
        binding.submit(submissionAccess, { ...marketBuy, accountId } as ExchangeOrderRequest),
      );
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject(
        evidenceOf('submission_rejected', { correlationId: ACTION_ID, reason: 'account_mismatch' }),
      );
      expect(calls).toStrictEqual([]);
    },
  );

  it("refuses a sell naming another portfolio's account, so naming another account cannot sell from the main portfolio", async () => {
    const { binding, calls } = recordingBinding({ replies: { createOrder: acceptedCreate } });
    const evidence = await Effect.runPromise(
      binding.submit(submissionAccess, {
        ...marketSell,
        accountId: otherAccount,
      } as ExchangeOrderRequest),
    );
    expect(evidence.map((item) => [item.kind, item.payload])).toStrictEqual([
      ['submission_rejected', { correlationId: ACTION_ID, reason: 'account_mismatch' }],
    ]);
    expect(callsTo(calls, 'createOrder')).toStrictEqual([]);
  });

  it('refuses an account mismatch before the order shape check', async () => {
    const { binding, calls } = recordingBinding({});
    const [evidence] = await Effect.runPromise(
      binding.submit(submissionAccess, {
        ...marketBuy,
        accountId: otherAccount,
        timeInForce: 'good_til_cancelled',
      } as ExchangeOrderRequest),
    );
    expect(evidence?.payload).toStrictEqual({
      correlationId: ACTION_ID,
      reason: 'account_mismatch',
    });
    expect(calls).toStrictEqual([]);
  });

  it('matches an upper-case connection portfolio UUID against its lower-case books account', async () => {
    const { binding, calls } = recordingBinding({
      connection: { ...connection, portfolioUuid: PORTFOLIO_UUID.toUpperCase() },
      replies: { createOrder: acceptedCreate },
    });
    const evidence = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    expect(evidence[0]?.kind).toBe('submission_accepted');
    expect(callsTo(calls, 'createOrder')).toHaveLength(1);
  });

  it('names a live-rail connection by its live books account', async () => {
    const { binding, calls } = recordingBinding({
      connection: { ...connection, rail: 'live_rail' },
      replies: { createOrder: acceptedCreate },
    });
    const refused = await Effect.runPromise(binding.submit(submissionAccess, marketBuy));
    const accepted = await Effect.runPromise(
      binding.submit(submissionAccess, {
        ...marketBuy,
        accountId: `coinbase:live:${PORTFOLIO_UUID}`,
      } as ExchangeOrderRequest),
    );
    expect([refused[0]?.payload, accepted[0]?.kind]).toStrictEqual([
      { correlationId: ACTION_ID, reason: 'account_mismatch' },
      'submission_accepted',
    ]);
    expect(callsTo(calls, 'createOrder')).toHaveLength(1);
  });

  it.each(mismatchedAccounts)(
    'returns no provider preview for an order naming %s, without calling Coinbase',
    async (_label, accountId) => {
      const { binding, calls } = recordingBinding({
        replies: {
          previewOrder: Effect.succeed({
            estimatedAveragePrice: parseDecimal('60000'),
            estimatedFee: parseDecimal('0.36'),
            errors: [],
          }),
        },
      });
      expect(
        await Effect.runPromise(
          binding.providerPreview!(readOnlyAccess, {
            ...marketBuy,
            accountId,
          } as ExchangeOrderRequest),
        ),
      ).toBeNull();
      expect(calls).toStrictEqual([]);
    },
  );

  it('blocks a version 2 sell plan through the binding that names another account, before quoting or previewing', async () => {
    const { binding, calls } = recordingBinding({
      replies: planningReplies,
    });
    const preparation = await Effect.runPromise(
      planExchangeV2({
        input: ExchangePlanInputV2Schema.parse({
          accountId: otherAccount,
          baseAsset: 'BTC',
          quoteAsset: 'USD',
          side: 'sell',
          quantity: '0.001',
          orderType: 'market',
          worstPrice: '59000',
          timeInForce: 'immediate_or_cancel',
          bindingId: CONNECTION_ID,
          executionPosture: 'verification_fixture',
        }),
        workspaceId: 'ws_1',
        binding,
        access: readOnlyAccess,
        controls: { ...DEFAULT_CAPABILITY_CONTROLS, weakRecovery: 'accepted' },
        valuation: { basisFor: () => Effect.succeed({ kind: 'control_currency' }) },
      }),
    );
    expect(preparation.kind === 'blocked' ? preparation.blocker.code : preparation.kind).toBe(
      'PLAN_INPUT_INVALID',
    );
    expect(calls.map((call) => call.method).sort()).toStrictEqual([
      'product',
      'transactionSummary',
    ]);
  });

  it('cannot be constructed for a connection whose portfolio is not a canonical UUID', () => {
    expect(() =>
      recordingBinding({ connection: { ...connection, portfolioUuid: 'default-portfolio' } }),
    ).toThrow(TypeError);
  });

  it("names the connection's books account in its planning context", async () => {
    const { binding } = recordingBinding({
      replies: planningReplies,
    });
    const context = await Effect.runPromise(
      binding.planningContext!(readOnlyAccess, { instrumentId: 'BTC-USD' }),
    );
    expect(context?.accountId).toBe(marketBuy.accountId);
  });
});

describe('Coinbase exchange binding quote', () => {
  it('reads the public ticker for the instrument and takes observedAt from the ticker time and sourceSequence from its trade ID', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        ticker: Effect.succeed({
          bid: parseDecimal('6265.15'),
          ask: parseDecimal('6267.71'),
          time: '2020-03-20T00:22:57.833Z',
          tradeId: 86326522,
        }),
      },
    });
    const quote = await Effect.runPromise(
      binding.quote(readOnlyAccess, { accountId: marketBuy.accountId, instrumentId: 'BTC-USD' }),
    );
    expect(quote).toStrictEqual({
      kind: 'quote',
      quote: {
        instrumentId: 'BTC-USD',
        bid: '6265.15',
        ask: '6267.71',
        observedAt: '2020-03-20T00:22:57.833Z',
        sourceSequence: 86326522,
      },
    });
    expect(callsTo(calls, 'ticker')).toStrictEqual(['BTC-USD']);
  });

  it.each([
    ['the ticker read fails', Effect.fail(requestFailed('provider_error', 503)), 'unavailable'],
    [
      'the ticker reports a zero bid',
      Effect.succeed({ bid: '0', ask: '6267.71', time: '2020-03-20T00:22:57.833Z', tradeId: 1 }),
      'malformed',
    ],
    [
      'the ticker reports a negative trade ID',
      Effect.succeed({ bid: '1', ask: '2', time: '2020-03-20T00:22:57.833Z', tradeId: -1 }),
      'malformed',
    ],
  ])('returns no quote when %s', async (_label, ticker, kind) => {
    const { binding } = recordingBinding({
      replies: { ticker: ticker as ReturnType<CoinbaseBindingClient['ticker']> },
    });
    expect(
      await Effect.runPromise(
        binding.quote(readOnlyAccess, { accountId: marketBuy.accountId, instrumentId: 'BTC-USD' }),
      ),
    ).toStrictEqual({ kind });
  });
});

describe('Coinbase exchange binding planning context and provider preview', () => {
  const summary = Effect.succeed({
    makerFeeRate: parseDecimal('0.004'),
    takerFeeRate: parseDecimal('0.006'),
  });
  const product = Effect.succeed({
    baseIncrement: parseDecimal('0.00000001'),
    baseMinSize: parseDecimal('0.000001'),
    priceIncrement: parseDecimal('0.1'),
    status: 'online',
  });

  it('returns the taker fee rate, the product size rules and price increment, and the connection settlement asset and trade permission', async () => {
    const { binding, calls } = recordingBinding({
      connection: { ...connection, settlementAsset: 'USD', canTrade: false },
      replies: { transactionSummary: summary, product },
    });
    const context = await Effect.runPromise(
      binding.planningContext!(readOnlyAccess, { instrumentId: 'BTC-USD' }),
    );
    expect(context).toStrictEqual({
      connectorId: 'coinbase-advanced-trade',
      connectorRevision: 3,
      accountId: 'coinbase:fixture:3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b',
      settlementAsset: 'USD',
      canTrade: false,
      feeRate: '0.006',
      baseIncrement: '0.00000001',
      baseMinimumSize: '0.000001',
      priceIncrement: '0.1',
    });
    expect(callsTo(calls, 'product')).toStrictEqual(['BTC-USD']);
  });

  it.each([
    [
      'the transaction summary read fails',
      { transactionSummary: Effect.fail(requestFailed('rate_limited', 429)), product },
    ],
    [
      'the product read fails',
      { transactionSummary: summary, product: Effect.fail(requestFailed('provider_error', 500)) },
    ],
  ])('returns no planning context when %s', async (_label, replies) => {
    const { binding } = recordingBinding({ replies: replies as Replies });
    expect(
      await Effect.runPromise(
        binding.planningContext!(readOnlyAccess, { instrumentId: 'BTC-USD' }),
      ),
    ).toBeNull();
  });

  it('previews the order body the create would send, without a client order ID, and returns its estimates', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        previewOrder: Effect.succeed({
          estimatedAveragePrice: parseDecimal('60010.5'),
          estimatedFee: parseDecimal('0.36'),
          errors: [],
        }),
      },
    });
    const preview = await Effect.runPromise(binding.providerPreview!(readOnlyAccess, limitBuy));
    expect(preview).toStrictEqual({ estimatedAveragePrice: '60010.5', estimatedFee: '0.36' });
    const { client_order_id: _clientOrderId, ...previewBody } = limitBody;
    expect(callsTo(calls, 'previewOrder')).toStrictEqual([previewBody]);
  });

  it.each([
    ['buy', marketBuy, marketBody],
    ['sell', marketSell, marketSellBody],
  ])(
    'previews a market %s as the same sor_limit_ioc body the create would send, capped at the worst price',
    async (_label, order, body) => {
      const { binding, calls } = recordingBinding({
        replies: {
          previewOrder: Effect.succeed({
            estimatedAveragePrice: parseDecimal('60010.5'),
            estimatedFee: parseDecimal('0.36'),
            errors: [],
          }),
        },
      });
      await Effect.runPromise(binding.providerPreview!(readOnlyAccess, order));
      const { client_order_id: _clientOrderId, ...previewBody } = body;
      expect(callsTo(calls, 'previewOrder')).toStrictEqual([previewBody]);
    },
  );

  it('returns no provider preview when the preview fails', async () => {
    const { binding } = recordingBinding({
      replies: { previewOrder: Effect.fail(requestFailed('provider_error', 500)) },
    });
    expect(await Effect.runPromise(binding.providerPreview!(readOnlyAccess, marketBuy))).toBeNull();
  });
});

describe('Coinbase exchange binding cancel', () => {
  const cancelRequest = (providerOrderRef: string | null) => ({
    orderCorrelationId: ACTION_ID,
    providerOrderRef,
    attemptRecordedAt: ATTEMPT_RECORDED_AT,
    instrumentId: 'BTC-USD',
  });
  const cancelled = (result: unknown) =>
    Effect.succeed({ results: [result] }) as ReturnType<CoinbaseBindingClient['batchCancel']>;

  it('keeps the cancel search window end after its start when the clock reads at or before the window start, five minutes before the attempt, so a stepped-back clock never builds an inverted window', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        searchOrders: Effect.succeed({ kind: 'not_found' }) as ReturnType<
          CoinbaseBindingClient['searchOrders']
        >,
      },
    });

    await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, {
        ...cancelRequest(null),
        attemptRecordedAt: '2026-11-12T16:10:00.000Z',
      }),
    );

    expect(callsTo(calls, 'searchOrders')).toStrictEqual([
      matching.objectContaining({
        startMilliseconds: Date.parse('2026-11-12T16:05:00.000Z'),
        endMilliseconds: Date.parse('2026-11-12T16:05:00.001Z'),
      }),
    ]);
  });

  it('cancels the recorded order ID with batchCancel and records cancellation_pending on a per-order success', async () => {
    const { binding, calls } = recordingBinding({
      replies: { batchCancel: cancelled({ kind: 'success', orderId: ORDER_ID }) },
    });
    const evidence = await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, cancelRequest(ORDER_ID)),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(evidenceOf('cancellation_pending', {}));
    expect(calls).toStrictEqual([{ method: 'batchCancel', input: [ORDER_ID] }]);
  });

  it('searches from five minutes before the attempt until the injected now when no order ID is recorded, then cancels the order it finds', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        searchOrders: Effect.succeed({
          kind: 'found',
          order: {
            orderId: ORDER_ID,
            clientOrderId: ACTION_ID,
            productId: 'BTC-USD',
            side: 'buy',
            status: 'OPEN',
            filledSize: null,
            averageFilledPrice: parseDecimal('0'),
            totalFees: parseDecimal('0'),
            baseSize: parseDecimal('0.001'),
          },
        }),
        batchCancel: cancelled({ kind: 'success', orderId: ORDER_ID }),
      },
    });
    const evidence = await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, cancelRequest(null)),
    );
    expect(evidence[0]).toMatchObject(evidenceOf('cancellation_pending', {}));
    expect(calls).toStrictEqual([
      {
        method: 'searchOrders',
        input: {
          productId: 'BTC-USD',
          startMilliseconds: ATTEMPT_RECORDED_MILLISECONDS - 300_000,
          endMilliseconds: NOW_MILLISECONDS,
          clientOrderId: ACTION_ID,
        },
      },
      { method: 'batchCancel', input: [ORDER_ID] },
    ]);
  });

  it('records cancellation_irreversible when Coinbase reports the order already fully filled', async () => {
    const { binding } = recordingBinding({
      replies: {
        batchCancel: cancelled({
          kind: 'failure',
          orderId: ORDER_ID,
          failureReason: 'ORDER_IS_FULLY_FILLED',
        }),
      },
    });
    const evidence = await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, cancelRequest(ORDER_ID)),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(evidenceOf('cancellation_irreversible', {}));
  });

  it('records cancellation_rejected with the normalized reason for any other per-order failure', async () => {
    const { binding } = recordingBinding({
      replies: {
        batchCancel: cancelled({
          kind: 'failure',
          orderId: ORDER_ID,
          failureReason: 'COMMANDER_REJECTED_CANCEL_ORDER',
        }),
      },
    });
    const evidence = await Effect.runPromise(
      binding.cancelWithRequest!(cancellationAccess, cancelRequest(ORDER_ID)),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('cancellation_rejected', { reason: 'commander_rejected_cancel_order' }),
    );
  });

  it.each([
    ['finds no order', { kind: 'not_found' }, 'order_not_found'],
    ['cannot finish within its page bound', { kind: 'incomplete' }, 'order_search_incomplete'],
  ])(
    'records cancellation_rejected without a batch cancel when the search %s',
    async (_label, result, reason) => {
      const { binding, calls } = recordingBinding({
        replies: {
          searchOrders: Effect.succeed(result) as ReturnType<CoinbaseBindingClient['searchOrders']>,
        },
      });
      const evidence = await Effect.runPromise(
        binding.cancelWithRequest!(cancellationAccess, cancelRequest(null)),
      );
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject(evidenceOf('cancellation_rejected', { reason }));
      expect(callsTo(calls, 'batchCancel')).toStrictEqual([]);
    },
  );

  it('treats a transport failure of the batch cancel as uncertainty, because the cancel may have been written', async () => {
    const { binding } = recordingBinding({
      replies: { batchCancel: Effect.fail(requestFailed('uncertain', null)) },
    });
    expect(
      await uncertaintyOf(binding.cancelWithRequest!(cancellationAccess, cancelRequest(ORDER_ID))),
    ).toMatchObject({ _tag: 'ExecutionUncertain', reason: 'uncertain' });
  });

  it('treats a transport failure of the order search as uncertainty, as the ticket classes every transport failure', async () => {
    const { binding, calls } = recordingBinding({
      replies: { searchOrders: Effect.fail(requestFailed('provider_error', 502)) },
    });
    expect(
      await uncertaintyOf(binding.cancelWithRequest!(cancellationAccess, cancelRequest(null))),
    ).toMatchObject({ _tag: 'ExecutionUncertain', reason: 'provider_error' });
    expect(callsTo(calls, 'batchCancel')).toStrictEqual([]);
  });

  it('treats a batch cancel response without a result for the order as uncertainty', async () => {
    const { binding } = recordingBinding({
      replies: { batchCancel: Effect.succeed({ results: [] }) },
    });
    expect(
      await uncertaintyOf(binding.cancelWithRequest!(cancellationAccess, cancelRequest(ORDER_ID))),
    ).toMatchObject({ _tag: 'ExecutionUncertain', reason: 'cancel_result_missing' });
  });

  it('records cancellation_rejected order_reference_required for a cancel without a request, without calling Coinbase', async () => {
    const { binding, calls } = recordingBinding({});
    const evidence = await Effect.runPromise(
      binding.cancel(cancellationAccess, { orderCorrelationId: ACTION_ID }),
    );
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject(
      evidenceOf('cancellation_rejected', { reason: 'order_reference_required' }),
    );
    expect(calls).toStrictEqual([]);
  });
});

describe('Coinbase exchange binding lookup without a request', () => {
  it('reports lookup unavailable rather than not found, so a missing order never releases exposure', async () => {
    const { binding, calls } = recordingBinding({});
    expect(await Effect.runPromise(binding.lookup(readOnlyAccess, ACTION_ID))).toStrictEqual({
      kind: 'unavailable',
    });
    expect(calls).toStrictEqual([]);
  });
});

const historicalOrder = (
  fields: Partial<CoinbaseHistoricalOrder> = {},
): CoinbaseHistoricalOrder => ({
  orderId: ORDER_ID,
  clientOrderId: ACTION_ID,
  productId: 'BTC-USD',
  side: 'buy',
  status: 'OPEN',
  filledSize: null,
  averageFilledPrice: parseDecimal('0'),
  totalFees: parseDecimal('0'),
  baseSize: parseDecimal('0.001'),
  ...fields,
});

const entryIdOf = (index: number) => `e0f1a2b3-c4d5-4e6f-8a7b-${String(index).padStart(12, '0')}`;
const tradeIdOf = (index: number) => `7c8d9e0f-1a2b-4c3d-9e4f-${String(index).padStart(12, '0')}`;

const fillOf = (index: number, fields: Partial<CoinbaseRegularFill> = {}): CoinbaseRegularFill => ({
  entryId: entryIdOf(index),
  tradeId: tradeIdOf(index),
  tradeType: 'FILL',
  orderId: ORDER_ID,
  size: parseDecimal('0.0001'),
  price: parseDecimal('60000'),
  commission: parseDecimal('0.024'),
  ...fields,
});

const fillsOf = (count: number) => Array.from({ length: count }, (_, index) => fillOf(index + 1));

const lookupRequest = (providerOrderRef: string | null, attemptRecordedAt = ATTEMPT_RECORDED_AT) =>
  ({
    correlationId: ACTION_ID,
    providerOrderRef,
    attemptRecordedAt,
    referenceSource: 'recorded_evidence',
    instrumentId: 'BTC-USD',
  }) as const;

const evidenceSummary = (evidence: readonly ProviderEvidence[]) =>
  evidence.map(({ kind, payload, sourceSequence, observedAt, executionPosture }) => ({
    kind,
    payload,
    sourceSequence,
    observedAt,
    executionPosture,
  }));

const fillEvidence = (index: number, feeAsset = 'USDC') =>
  evidenceOf('fill', {
    orderRef: ORDER_ID,
    fillRef: entryIdOf(index),
    quantity: '0.0001',
    price: '60000',
    fee: '0.024',
    feeAsset,
  });

const lookedUpOrder = {
  clientOrderId: ACTION_ID,
  instrumentId: 'BTC-USD',
  side: 'buy',
  baseSize: '0.001',
};

describe('Coinbase exchange binding lookup with a recorded order ID', () => {
  it('reads the recorded order and its fills and returns found with acceptance, one fill per entry, and the working status', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        historicalOrder: Effect.succeed(historicalOrder({ filledSize: parseDecimal('0.0002') })),
        listFills: Effect.succeed(fillsOf(2)),
      },
    });

    const result = await Effect.runPromise(
      binding.lookupWithRequest!(readOnlyAccess, lookupRequest(ORDER_ID)),
    );

    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
    expect(evidenceSummary(result.evidence)).toStrictEqual([
      evidenceOf('submission_accepted', { orderRef: ORDER_ID, correlationId: ACTION_ID }),
      fillEvidence(1),
      fillEvidence(2),
      evidenceOf('order_status', {
        orderRef: ORDER_ID,
        status: 'working',
        filledQuantity: '0.0002',
        remainingQuantity: '0.0008',
      }),
    ]);
    expect(result.order).toStrictEqual(lookedUpOrder);
    expect(calls).toStrictEqual([
      { method: 'historicalOrder', input: ORDER_ID },
      { method: 'listFills', input: ORDER_ID },
    ]);
  });
});

describe('Coinbase exchange binding lookup by bounded search', () => {
  const foundBySearch = (order: CoinbaseHistoricalOrder = historicalOrder()) =>
    Effect.succeed({ kind: 'found', order }) as ReturnType<CoinbaseBindingClient['searchOrders']>;

  it('searches the plan product from five minutes before the attempt until now, finds the action client order ID, and reads its fills', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        searchOrders: foundBySearch(),
        listFills: Effect.succeed([]),
      },
    });

    const result = await Effect.runPromise(
      binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null)),
    );

    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
    expect(evidenceSummary(result.evidence)).toStrictEqual([
      evidenceOf('submission_accepted', { orderRef: ORDER_ID, correlationId: ACTION_ID }),
      evidenceOf('order_status', {
        orderRef: ORDER_ID,
        status: 'working',
        filledQuantity: '0',
        remainingQuantity: '0.001',
      }),
    ]);
    expect(calls).toStrictEqual([
      {
        method: 'searchOrders',
        input: {
          productId: 'BTC-USD',
          startMilliseconds: Date.parse('2026-11-12T15:55:00.000Z'),
          endMilliseconds: NOW_MILLISECONDS,
          clientOrderId: ACTION_ID,
        },
      },
      { method: 'listFills', input: ORDER_ID },
    ]);
  });

  it('returns not_found outside any idempotency window when the search finds no match, and never creates an order', async () => {
    const { binding, calls } = recordingBinding({
      replies: {
        searchOrders: Effect.succeed({ kind: 'not_found' }) as ReturnType<
          CoinbaseBindingClient['searchOrders']
        >,
      },
    });

    const result = await Effect.runPromise(
      binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null)),
    );

    expect(result).toStrictEqual({ kind: 'not_found', acceptanceClosed: false });
    expect(calls.map((call) => call.method)).toStrictEqual(['searchOrders']);
    expect(callsTo(calls, 'createOrder')).toStrictEqual([]);
  });

  it('makes no request and returns unavailable for a second search of the same action within thirty seconds, and searches again once thirty seconds have passed', async () => {
    let now = NOW_MILLISECONDS;
    const { binding, calls } = recordingBinding({
      clock: () => now,
      replies: {
        searchOrders: Effect.succeed({ kind: 'not_found' }) as ReturnType<
          CoinbaseBindingClient['searchOrders']
        >,
      },
    });
    const lookup = () =>
      Effect.runPromise(binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null)));

    const first = await lookup();
    now = NOW_MILLISECONDS + 29_999;
    const throttled = await lookup();
    now = NOW_MILLISECONDS + 30_000;
    const again = await lookup();

    expect([first.kind, throttled.kind, again.kind]).toStrictEqual([
      'not_found',
      'unavailable',
      'not_found',
    ]);
    expect(callsTo(calls, 'searchOrders')).toStrictEqual([
      matching.objectContaining({ endMilliseconds: NOW_MILLISECONDS }),
      matching.objectContaining({ endMilliseconds: NOW_MILLISECONDS + 30_000 }),
    ]);
  });

  it('keeps the search window end after its start when the clock reads at or before the window start, five minutes before the attempt, so a stepped-back clock never builds an inverted window', async () => {
    const attemptRecordedAt = '2026-11-12T16:10:00.000Z';
    const { binding, calls } = recordingBinding({
      replies: {
        searchOrders: Effect.succeed({ kind: 'not_found' }) as ReturnType<
          CoinbaseBindingClient['searchOrders']
        >,
      },
    });

    await Effect.runPromise(
      binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null, attemptRecordedAt)),
    );

    expect(callsTo(calls, 'searchOrders')).toStrictEqual([
      matching.objectContaining({
        startMilliseconds: Date.parse('2026-11-12T16:05:00.000Z'),
        endMilliseconds: Date.parse('2026-11-12T16:05:00.001Z'),
      }),
    ]);
  });

  it('makes no request after the clock steps back behind the previous search, and searches again thirty seconds after the stepped-back reading, so the throttle holds and a clock correction stalls recovery for at most thirty seconds', async () => {
    let now = NOW_MILLISECONDS;
    const { binding, calls } = recordingBinding({
      clock: () => now,
      replies: {
        searchOrders: Effect.succeed({ kind: 'not_found' }) as ReturnType<
          CoinbaseBindingClient['searchOrders']
        >,
      },
    });
    const lookup = () =>
      Effect.runPromise(binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null)));

    await lookup();
    now = NOW_MILLISECONDS - 60_000;
    const afterStepBack = await lookup();
    now = NOW_MILLISECONDS - 30_001;
    const beforeInterval = await lookup();
    now = NOW_MILLISECONDS - 30_000;
    const afterInterval = await lookup();

    expect([afterStepBack.kind, beforeInterval.kind, afterInterval.kind]).toStrictEqual([
      'unavailable',
      'unavailable',
      'not_found',
    ]);
    expect(callsTo(calls, 'searchOrders')).toStrictEqual([
      matching.objectContaining({ endMilliseconds: NOW_MILLISECONDS }),
      matching.objectContaining({ endMilliseconds: NOW_MILLISECONDS - 30_000 }),
    ]);
  });

  it.each([
    ['an incomplete search', Effect.succeed({ kind: 'incomplete' })],
    ['a transport failure', Effect.fail(requestFailed('uncertain', null))],
    ['a provider failure', Effect.fail(requestFailed('provider_error', 502))],
  ])(
    'returns unavailable for %s, so an unread search never releases exposure',
    async (_label, reply) => {
      const { binding } = recordingBinding({
        replies: { searchOrders: reply as ReturnType<CoinbaseBindingClient['searchOrders']> },
      });

      expect(
        await Effect.runPromise(binding.lookupWithRequest!(readOnlyAccess, lookupRequest(null))),
      ).toStrictEqual({ kind: 'unavailable' });
    },
  );
});

const coinbaseLimitBuyPlan = (binding: ExchangeExecutionBinding): StoredPlan => {
  const envelope = ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'ws_1',
    accountId: marketBuy.accountId,
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '0.001',
    orderType: 'limit',
    limitPrice: '60000',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USDC',
    feeSource: 'binding_schedule',
    feeBound: '0.36',
    feeRate: '0.006',
    completion: { kind: 'exact', quantity: '0.001' },
    executionBinding: {
      bindingId: binding.bindingId,
      revision: binding.revision,
      capabilityDigest: binding.capabilityDigest,
      connectorId: 'coinbase-advanced-trade',
    },
    executionPosture: 'verification_fixture',
    requiredRecoveryStrength: 'none',
    validUntil: '2026-11-12T17:00:00.000Z',
    permittedVariation: { kind: 'within_price_bound' },
    valuation: {
      quote: { kind: 'control_currency' },
      fee: {
        kind: 'stablecoin_parity',
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        rate: '1',
      },
    },
  });
  return StoredPlanSchema.parse({
    id: `pln_${'2'.repeat(32)}`,
    principalKind: 'agent',
    principalId: 'agent_1',
    workspaceId: envelope.workspaceId,
    effectType: 'exchange',
    envelope,
    digest: 'cd'.repeat(32),
    effectFacts: exchangeEffectFactsV2(envelope),
    preview: {},
    executionPosture: envelope.executionPosture,
    validUntil: envelope.validUntil,
    createdAt: '2026-11-12T15:59:00.000Z',
  });
};

const submittedEarlier = exchangeEvidence({
  kind: 'submission_accepted',
  payload: { orderRef: ORDER_ID, correlationId: ACTION_ID },
  sourceSequence: null,
  observedAt: ATTEMPT_RECORDED_AT,
  executionPosture: 'verification_fixture',
});

const lookedUpEvidence = async (replies: Replies, request = lookupRequest(ORDER_ID)) => {
  const { binding, calls } = recordingBinding({ replies });
  const result = await Effect.runPromise(binding.lookupWithRequest!(readOnlyAccess, request));
  return { binding, calls, result };
};

const wireFill = (index: number, fields: Record<string, unknown> = {}) => ({
  entry_id: entryIdOf(index),
  trade_id: tradeIdOf(index),
  order_id: ORDER_ID,
  trade_time: '2026-11-12T16:00:10Z',
  trade_type: 'FILL',
  price: '60000.00',
  size: '0.0001',
  commission: '0.024',
  product_id: 'BTC-USD',
  sequence_timestamp: '2026-11-12T16:00:10Z',
  liquidity_indicator: 'MAKER',
  size_in_quote: false,
  side: 'BUY',
  retail_portfolio_id: PORTFOLIO_UUID,
  ...fields,
});

const fixtureAuthorization = () =>
  makeCoinbaseAuthorization({
    keyName: 'organizations/test-org/apiKeys/test-key',
    signer: () => Effect.succeed(new Uint8Array(64)),
    nowMilliseconds: () => Effect.succeed(NOW_MILLISECONDS),
    nonce: () => '00112233445566778899aabbccddeeff',
  });

const listedFills = (fills: ReadonlyArray<unknown>) => {
  const transport: ProviderHttpTransport = {
    send: () =>
      Effect.succeed({ status: 200, headers: {}, body: JSON.stringify({ fills, cursor: '' }) }),
  };
  const tradeClient = makeCoinbaseTradeClient({
    rail: 'verification_fixture',
    transport,
    authorization: fixtureAuthorization(),
  });
  return tradeClient.listFills(ORDER_ID);
};

describe('Coinbase exchange binding lookup outcomes', () => {
  it('turns an order that fills six of ten and is then cancelled into a partially filled terminal order with six fills and their USDC fees, and confirms the cancel of the remaining four', async () => {
    const { binding, result } = await lookedUpEvidence({
      historicalOrder: Effect.succeed(
        historicalOrder({ status: 'CANCELLED', filledSize: parseDecimal('0.0006') }),
      ),
      listFills: Effect.succeed(fillsOf(6)),
    });
    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

    const outcome = exchangeExecutionPort(binding).interpret(
      coinbaseLimitBuyPlan(binding),
      result.evidence,
    );

    expect(evidenceSummary(result.evidence).slice(-2)).toStrictEqual([
      evidenceOf('order_status', {
        orderRef: ORDER_ID,
        status: 'cancelled',
        filledQuantity: '0.0006',
        remainingQuantity: '0.0004',
      }),
      evidenceOf('cancellation_confirmed', { cancelledQuantity: '0.0004' }),
    ]);
    expect({
      status: outcome.status,
      cancellation: outcome.cancellation,
      exposure: outcome.exposure.kind,
      orderStatus: outcome.books?.order.status,
      fills: outcome.books?.fills
        .map((fill) => ({
          providerFillRef: fill.providerFillRef,
          quantity: fill.quantity,
          fee: fill.fee.amount,
          feeAsset: fill.fee.asset,
        }))
        .sort((left, right) => left.providerFillRef.localeCompare(right.providerFillRef)),
    }).toStrictEqual({
      status: 'partially_succeeded',
      cancellation: 'confirmed',
      exposure: 'resolved',
      orderStatus: 'partially_filled_terminal',
      fills: [1, 2, 3, 4, 5, 6].map((index) => ({
        providerFillRef: entryIdOf(index),
        quantity: '0.0001',
        fee: '0.024',
        feeAsset: 'USDC',
      })),
    });
  });

  it.each([
    ['PENDING', 'working'],
    ['OPEN', 'working'],
    ['QUEUED', 'working'],
    ['CANCEL_QUEUED', 'working'],
    ['EDIT_QUEUED', 'working'],
    ['FILLED', 'filled'],
    ['EXPIRED', 'cancelled'],
    ['FAILED', 'cancelled'],
  ] as const)(
    'reports a Coinbase %s order as status %s without cancellation_confirmed, which only a CANCELLED order earns',
    async (coinbaseStatus, status) => {
      const { result } = await lookedUpEvidence({
        historicalOrder: Effect.succeed(historicalOrder({ status: coinbaseStatus })),
        listFills: Effect.succeed([]),
      });
      if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

      expect(evidenceSummary(result.evidence)).toStrictEqual([
        evidenceOf('submission_accepted', { orderRef: ORDER_ID, correlationId: ACTION_ID }),
        evidenceOf('order_status', {
          orderRef: ORDER_ID,
          status,
          filledQuantity: '0',
          remainingQuantity: '0.001',
        }),
      ]);
    },
  );

  it.each([
    ['CANCELLED', 'confirmed'],
    ['EXPIRED', 'pending'],
    ['FAILED', 'pending'],
    ['OPEN', 'pending'],
    ['FILLED', 'pending'],
  ] as const)(
    'reads a cancel that Stendar recorded as pending as %s -> cancellation %s, so only a CANCELLED venue read confirms it',
    async (coinbaseStatus, cancellation) => {
      const { binding, result } = await lookedUpEvidence({
        historicalOrder: Effect.succeed(historicalOrder({ status: coinbaseStatus })),
        listFills: Effect.succeed([]),
      });
      if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
      const pendingEarlier = exchangeEvidence({
        kind: 'cancellation_pending',
        payload: {},
        sourceSequence: null,
        observedAt: '2026-11-12T16:00:10.000Z',
        executionPosture: 'verification_fixture',
      });

      const outcome = exchangeExecutionPort(binding).interpret(coinbaseLimitBuyPlan(binding), [
        pendingEarlier,
        ...result.evidence,
      ]);

      expect(outcome.cancellation).toBe(cancellation);
    },
  );

  it('returns unavailable for an UNKNOWN_ORDER_STATUS order, so an unreadable state never resolves the action', async () => {
    const { result } = await lookedUpEvidence({
      historicalOrder: Effect.succeed(historicalOrder({ status: 'UNKNOWN_ORDER_STATUS' })),
      listFills: Effect.succeed([]),
    });

    expect(result).toStrictEqual({ kind: 'unavailable' });
  });

  it('keeps exposure for an order with more than 1,000 fills: status uncertain, no recorded fill, and no outcome', async () => {
    const { binding, result } = await lookedUpEvidence({
      historicalOrder: Effect.succeed(
        historicalOrder({ status: 'FILLED', filledSize: parseDecimal('0.001') }),
      ),
      listFills: Effect.fail({
        _tag: 'CoinbaseFillsLimitExceeded',
      } as CoinbaseBindingClientError),
    });
    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

    const outcome = exchangeExecutionPort(binding).interpret(coinbaseLimitBuyPlan(binding), [
      submittedEarlier,
      ...result.evidence,
    ]);

    expect(evidenceSummary(result.evidence)).toStrictEqual([
      evidenceOf('uncertain', { reason: 'fills_limit_exceeded' }),
    ]);
    expect({
      status: outcome.status,
      exposure: outcome.exposure.kind,
      recordedFills: outcome.books?.fills ?? [],
    }).toStrictEqual({ status: 'uncertain', exposure: 'open', recordedFills: [] });
  });

  it.each(['REVERSAL', 'CORRECTION', 'SYNTHETIC'])(
    'returns uncertain adjusted_fill and records no fill when the provider lists a %s with a negative size and commission that repeats a fill trade ID, so the action keeps its exposure',
    async (tradeType) => {
      const { binding, result } = await lookedUpEvidence({
        historicalOrder: Effect.succeed(
          historicalOrder({ status: 'OPEN', filledSize: parseDecimal('0.0001') }),
        ),
        listFills: listedFills([
          wireFill(1),
          wireFill(2, {
            trade_id: tradeIdOf(1),
            trade_type: tradeType,
            size: '-0.0001',
            commission: '-0.024',
          }),
        ]),
      });
      if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

      const outcome = exchangeExecutionPort(binding).interpret(coinbaseLimitBuyPlan(binding), [
        submittedEarlier,
        ...result.evidence,
      ]);

      expect(evidenceSummary(result.evidence)).toStrictEqual([
        evidenceOf('uncertain', { reason: 'adjusted_fill' }),
      ]);
      expect({
        status: outcome.status,
        exposure: outcome.exposure.kind,
        recordedFills: outcome.books?.fills ?? [],
      }).toStrictEqual({ status: 'uncertain', exposure: 'open', recordedFills: [] });
    },
  );

  it('records two fills that share a trade ID but have different entry IDs as two fills with distinct fill references', async () => {
    const { result } = await lookedUpEvidence({
      historicalOrder: Effect.succeed(historicalOrder({ filledSize: parseDecimal('0.0002') })),
      listFills: Effect.succeed([fillOf(1), fillOf(2, { tradeId: tradeIdOf(1) })]),
    });
    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

    expect(evidenceSummary(result.evidence).filter((item) => item.kind === 'fill')).toStrictEqual([
      fillEvidence(1),
      fillEvidence(2),
    ]);
  });

  it.each([
    ['a USDC-settlement connection on BTC-USD', 'USDC', 'BTC-USD', 'USDC'],
    ['a USD-settlement connection on BTC-USD', 'USD', 'BTC-USD', 'USD'],
    ['a USD-settlement connection on BTC-USDC', 'USD', 'BTC-USDC', 'USDC'],
  ] as const)(
    'gives each fill on %s the fee asset %s by the fee-asset rule, because Coinbase reports no commission currency',
    async (_label, settlementAsset, instrumentId, feeAsset) => {
      const { binding } = recordingBinding({
        connection: { ...connection, settlementAsset },
        replies: {
          historicalOrder: Effect.succeed(
            historicalOrder({ productId: instrumentId, filledSize: parseDecimal('0.0001') }),
          ),
          listFills: Effect.succeed([fillOf(1)]),
        },
      });

      const result = await Effect.runPromise(
        binding.lookupWithRequest!(readOnlyAccess, { ...lookupRequest(ORDER_ID), instrumentId }),
      );
      if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);

      expect(evidenceSummary(result.evidence).filter((item) => item.kind === 'fill')).toStrictEqual(
        [fillEvidence(1, feeAsset)],
      );
    },
  );

  it('returns unavailable when Coinbase returns an order ID that cannot be an order reference, instead of failing as a defect', async () => {
    const { result } = await lookedUpEvidence({
      historicalOrder: Effect.succeed(historicalOrder({ orderId: 'order id with spaces' })),
      listFills: Effect.succeed([]),
    });

    expect(result).toStrictEqual({ kind: 'unavailable' });
  });

  it('returns mismatch product through the execution port when the search matches the client order ID on another product, so a misbehaving venue answer records nothing', async () => {
    const { binding } = recordingBinding({
      replies: {
        searchOrders: Effect.succeed({
          kind: 'found',
          order: historicalOrder({ productId: 'ETH-USD' }),
        }) as ReturnType<CoinbaseBindingClient['searchOrders']>,
        listFills: Effect.succeed([]),
      },
    });
    const { instrumentId: _instrumentId, ...portRequest } = lookupRequest(null);

    const result = await Effect.runPromise(
      exchangeExecutionPort(binding).lookupWithRequest!(
        coinbaseLimitBuyPlan(binding),
        readOnlyAccess,
        portRequest,
      ),
    );

    expect(result).toStrictEqual({ kind: 'mismatch', field: 'product' });
  });

  it('returns mismatch client_order_id through the execution port for a cancellation attempt lookup, whose correlation ID is not the order client order ID, so that lookup records no evidence', async () => {
    const { binding } = recordingBinding({
      replies: {
        historicalOrder: Effect.succeed(historicalOrder({ status: 'CANCELLED' })),
        listFills: Effect.succeed([]),
      },
    });

    const result = await Effect.runPromise(
      exchangeExecutionPort(binding).lookupWithRequest!(
        coinbaseLimitBuyPlan(binding),
        readOnlyAccess,
        {
          correlationId: CANCELLATION_CORRELATION_ID,
          providerOrderRef: ORDER_ID,
          attemptRecordedAt: ATTEMPT_RECORDED_AT,
          referenceSource: 'recorded_evidence',
        },
      ),
    );

    expect(result).toStrictEqual({ kind: 'mismatch', field: 'client_order_id' });
  });

  it.each([
    ['the order read', { historicalOrder: Effect.fail(requestFailed('provider_error', 502)) }],
    [
      'the fills listing',
      {
        historicalOrder: Effect.succeed(historicalOrder()),
        listFills: Effect.fail(requestFailed('uncertain', null)),
      },
    ],
  ] as const)(
    'returns unavailable without evidence when %s fails, so an unread order never releases exposure',
    async (_label, replies) => {
      const { result } = await lookedUpEvidence(replies as Replies);

      expect(result).toStrictEqual({ kind: 'unavailable' });
    },
  );
});

const accountsPageBody = JSON.stringify({
  accounts: [
    {
      uuid: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      name: 'USD Wallet',
      currency: 'USD',
      available_balance: { value: '1250.50', currency: 'USD' },
      hold: { value: '0', currency: 'USD' },
      retail_portfolio_id: PORTFOLIO_UUID,
    },
    {
      uuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      name: 'BTC Wallet',
      currency: 'BTC',
      available_balance: { value: '0.015', currency: 'BTC' },
      hold: { value: '0.001', currency: 'BTC' },
      retail_portfolio_id: PORTFOLIO_UUID,
    },
  ],
  has_next: false,
  cursor: '',
  size: 2,
});

const listedAccounts = (rail: 'live_rail' | 'verification_fixture') => {
  const transport: ProviderHttpTransport = {
    send: () => Effect.succeed({ status: 200, headers: {}, body: accountsPageBody }),
  };
  const readClient = makeCoinbaseReadClient({
    rail,
    transport,
    authorization: fixtureAuthorization(),
  });
  return readClient.listAccounts({ portfolioUuid: PORTFOLIO_UUID }) as Effect.Effect<
    CoinbaseAccountListing,
    CoinbaseBindingClientError
  >;
};

describe('Coinbase exchange binding observe', () => {
  it('returns the balance batch for the connection portfolio, with the connection ID as binding ID and the injected now as observedAt', async () => {
    const { binding, calls } = recordingBinding({
      replies: { listAccounts: listedAccounts('verification_fixture') },
    });
    const accountId = `coinbase:fixture:${PORTFOLIO_UUID}`;
    const provenance = { bindingId: CONNECTION_ID, sourceSequence: null, observedAt: NOW };
    expect(await Effect.runPromise(binding.observe(readOnlyAccess))).toStrictEqual({
      accounts: [],
      instruments: [],
      cash: [],
      holdings: [],
      balances: [
        {
          accountId,
          asset: 'BTC',
          available: '0.015',
          held: '0.001',
          executionPosture: 'verification_fixture',
          provenance,
        },
        {
          accountId,
          asset: 'USD',
          available: '1250.5',
          held: '0',
          executionPosture: 'verification_fixture',
          provenance,
        },
      ],
      completeBalanceSnapshots: [
        { accountId, executionPosture: 'verification_fixture', provenance },
      ],
    });
    expect(callsTo(calls, 'listAccounts')).toStrictEqual([{ portfolioUuid: PORTFOLIO_UUID }]);
  });

  it('returns no batch when the account listing fails', async () => {
    const { binding } = recordingBinding({
      replies: { listAccounts: Effect.fail(requestFailed('credential_rejected', 401)) },
    });
    expect(await Effect.runPromise(binding.observe(readOnlyAccess))).toBeNull();
  });

  it('refuses a listing read on another rail than the connection, so a balance never lands under the wrong posture', async () => {
    const { binding } = recordingBinding({
      replies: { listAccounts: listedAccounts('live_rail') },
    });
    const exit = await Effect.runPromiseExit(binding.observe(readOnlyAccess));
    expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  });
});

describe('Coinbase market orders capped at the plan worst price, from plan to interpretation', () => {
  const openControls: CapabilityControlsDocument = {
    liveExecutionEnabled: true,
    allowLiveTrading: true,
    liveOrderTypes: ['market'],
    instruments: { kind: 'any' },
    limits: {
      perOrderNotional: { kind: 'value', notional: parseDecimal('1000') },
      rollingNotional: { kind: 'unbounded' },
      rollingOrderCount: { kind: 'unbounded' },
    },
    weakRecovery: 'accepted',
    worstPriceMargin: parseDecimal('0.01'),
  };
  const valuation: ValuationBasisReader = {
    basisFor: (request) =>
      Effect.succeed(
        request.asset === 'USD'
          ? { kind: 'control_currency' }
          : {
              kind: 'stablecoin_parity',
              asset: 'USDC',
              connectorId: 'coinbase-advanced-trade',
              rate: '1',
            },
      ),
  };
  const plannedBinding = (lookupReplies: Replies) =>
    recordingBinding({
      replies: {
        ...lookupReplies,
        ticker: Effect.succeed({
          bid: parseDecimal('59990'),
          ask: parseDecimal('60010'),
          time: '2026-11-12T16:00:29.000Z',
          tradeId: 86326522,
        }),
        transactionSummary: Effect.succeed({
          makerFeeRate: parseDecimal('0.004'),
          takerFeeRate: parseDecimal('0.006'),
        }),
        product: Effect.succeed({
          baseIncrement: parseDecimal('0.00000001'),
          baseMinSize: parseDecimal('0.000001'),
          priceIncrement: parseDecimal('0.01'),
          status: 'online',
        }),
        previewOrder: Effect.succeed({
          estimatedAveragePrice: parseDecimal('60000'),
          estimatedFee: parseDecimal('0.36'),
          errors: [],
        }),
        createOrder: Effect.succeed({
          kind: 'success',
          orderId: ORDER_ID,
          clientOrderId: ACTION_ID,
        }),
      },
    });

  const planMarket = async (
    side: 'buy' | 'sell',
    worstPrice: string,
    lookupReplies: Replies = {},
  ) => {
    const { binding, calls } = plannedBinding(lookupReplies);
    const prepared = await Effect.runPromise(
      planExchangeV2({
        input: ExchangePlanInputV2Schema.parse({
          accountId: marketBuy.accountId,
          baseAsset: 'BTC',
          quoteAsset: 'USD',
          side,
          quantity: '0.001',
          orderType: 'market',
          worstPrice,
          timeInForce: 'immediate_or_cancel',
          bindingId: CONNECTION_ID,
          executionPosture: 'verification_fixture',
        }),
        workspaceId: 'ws_1',
        binding,
        access: readOnlyAccess,
        controls: openControls,
        valuation,
      }),
    );
    if (prepared.kind !== 'prepared') {
      throw new Error(`expected a plan, got ${prepared.blocker.code}`);
    }
    const result = prepared.build(NOW_MILLISECONDS);
    if (result.kind !== 'plan') throw new Error(`expected a plan, got ${result.blocker.code}`);
    return { binding, calls, envelope: result.envelope, effectFacts: result.effectFacts };
  };

  type Planned = Awaited<ReturnType<typeof planMarket>>;

  const storedPlanOf = (envelope: ExchangeEnvelopeV2, effectFacts: Planned['effectFacts']) =>
    StoredPlanSchema.parse({
      id: `pln_${'4'.repeat(32)}`,
      principalKind: 'agent',
      principalId: 'agent-1',
      workspaceId: envelope.workspaceId,
      effectType: 'exchange',
      envelope,
      digest: 'ef'.repeat(32),
      effectFacts,
      preview: {},
      executionPosture: 'verification_fixture',
      validUntil: envelope.validUntil,
      createdAt: '2026-11-12T16:00:00.000Z',
    });

  const lookedUpCappedBuy = async (order: CoinbaseHistoricalOrder, fills: CoinbaseFill[]) => {
    const planned = await planMarket('buy', '61000', {
      historicalOrder: Effect.succeed(order),
      listFills: Effect.succeed(fills),
    });
    const result = await Effect.runPromise(
      planned.binding.lookupWithRequest!(readOnlyAccess, lookupRequest(ORDER_ID)),
    );
    if (result.kind !== 'found') throw new Error(`expected found, got ${result.kind}`);
    const interpret = (evidence: readonly ProviderEvidence[]) =>
      exchangeExecutionPort(planned.binding).interpret(
        storedPlanOf(planned.envelope, planned.effectFacts),
        evidence,
      );
    return { evidence: result.evidence, interpret };
  };

  const timed = <Kind extends ProviderEvidence['kind']>(
    kind: Kind,
    second: number,
    payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
  ) =>
    exchangeEvidence({
      kind,
      payload,
      sourceSequence: null,
      observedAt: `2026-11-12T16:01:${String(second).padStart(2, '0')}.000Z`,
      executionPosture: 'verification_fixture',
    });

  const fillAt = (envelope: ExchangeEnvelopeV2, second: number, quantity: string, price: string) =>
    timed('fill', second, {
      orderRef: ORDER_ID,
      fillRef: `${ORDER_ID}-f${second}`,
      quantity,
      price,
      fee: '0.2',
      feeAsset: envelope.feeAsset,
    });

  const statusAt = (
    second: number,
    status: 'filled' | 'partially_filled_terminal' | 'cancelled',
    filledQuantity: string,
    remainingQuantity: string,
  ) =>
    timed('order_status', second, {
      orderRef: ORDER_ID,
      status,
      filledQuantity,
      remainingQuantity,
    });

  const submitAndInterpret = async (
    planned: Planned,
    after: (envelope: ExchangeEnvelopeV2) => readonly ProviderEvidence[],
  ) => {
    const { binding, envelope, effectFacts } = planned;
    const submitted = await Effect.runPromise(
      binding.submit(submissionAccess, exchangeOrderRequestV2(envelope)),
    );
    return interpretExchangeEvidence({
      plan: storedPlanOf(envelope, effectFacts),
      envelope,
      evidence: [...submitted, ...after(envelope)],
      facts: {
        ordering: binding.capabilityFacts.ordering,
        maximumFillsPerOrder: binding.capabilityFacts.maximumFillsPerOrder,
      },
    });
  };

  it.each([
    ['buy', '61000'],
    ['sell', '59000.5'],
  ] as const)(
    'sends a planned market %s as sor_limit_ioc whose limit_price is the plan worst price, so Coinbase cancels any remainder past it',
    async (side, worstPrice) => {
      const planned = await planMarket(side, worstPrice);
      expect(planned.envelope.orderType).toBe('market');
      expect(planned.envelope.worstPrice).toBe(worstPrice);
      await Effect.runPromise(
        planned.binding.submit(submissionAccess, exchangeOrderRequestV2(planned.envelope)),
      );
      expect(callsTo(planned.calls, 'createOrder')).toStrictEqual([
        {
          client_order_id: ACTION_ID,
          product_id: 'BTC-USD',
          side: side === 'buy' ? 'BUY' : 'SELL',
          order_configuration: { sor_limit_ioc: { base_size: '0.001', limit_price: worstPrice } },
          retail_portfolio_id: PORTFOLIO_UUID,
        },
      ]);
    },
  );

  it.each([
    ['buy', '61000', '61000'],
    ['sell', '59000.5', '59000.5'],
  ] as const)(
    'reads a %s filled in full exactly at the worst price as succeeded',
    async (side, worstPrice, price) => {
      const interpretation = await submitAndInterpret(
        await planMarket(side, worstPrice),
        (envelope) => [fillAt(envelope, 2, '0.001', price), statusAt(3, 'filled', '0.001', '0')],
      );
      expect(interpretation.status).toBe('succeeded');
      expect(interpretation.financialResult?.filledQuantity).toBe('0.001');
      expect(interpretation.exposure.kind).toBe('resolved');
    },
  );

  it('reads a partial fill whose remainder Coinbase cancelled at the cap as partially succeeded, with the unfilled rest released', async () => {
    const interpretation = await submitAndInterpret(
      await planMarket('buy', '61000'),
      (envelope) => [
        fillAt(envelope, 2, '0.0006', '60990'),
        statusAt(3, 'partially_filled_terminal', '0.0006', '0.0004'),
      ],
    );
    expect(interpretation.status).toBe('partially_succeeded');
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '0.0006',
      unfilledQuantity: '0.0004',
      incurredFees: '0.2',
    });
    expect(interpretation.objectiveMet).toBe(false);
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '36.794',
      actualCount: 1,
    });
  });

  it('reads an order that Coinbase cancelled at the cap with no fill as nothing filled, with exposure released at zero', async () => {
    const interpretation = await submitAndInterpret(await planMarket('sell', '59000.5'), () => [
      statusAt(2, 'cancelled', '0', '0.001'),
    ]);
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '0',
      unfilledQuantity: '0.001',
      incurredFees: '0',
    });
    expect(interpretation.objectiveMet).toBe(false);
    expect(interpretation.exposure).toStrictEqual({
      kind: 'resolved',
      actualNotional: '0',
      actualCount: 0,
    });
  });

  it.each([
    ['buy filled above', 'buy', '61000', '61000.01'],
    ['sell filled below', 'sell', '59000.5', '59000.49'],
  ] as const)(
    'treats a %s the worst price as uncertainty and keeps exposure open, so a fill past the cap is never booked as authorized',
    async (_label, side, worstPrice, price) => {
      const interpretation = await submitAndInterpret(
        await planMarket(side, worstPrice),
        (envelope) => [fillAt(envelope, 2, '0.001', price), statusAt(3, 'filled', '0.001', '0')],
      );
      expect(interpretation.status).toBe('uncertain');
      expect(interpretation.exposure).toStrictEqual({ kind: 'open' });
    },
  );

  it.each([
    ['with', true, 'confirmed'],
    ['without', false, 'none'],
  ] as const)(
    'reads a looked-up capped buy that Coinbase cancelled after six of ten fills at or below the cap as partially succeeded %s its cancellation evidence, so the venue cancel of the remainder never contests the partial fill',
    async (_label, keepCancellation, cancellation) => {
      const { evidence, interpret } = await lookedUpCappedBuy(
        historicalOrder({ status: 'CANCELLED', filledSize: parseDecimal('0.0006') }),
        fillsOf(6).map((fill, index) =>
          index === 0 ? { ...fill, price: parseDecimal('61000') } : fill,
        ),
      );
      const outcome = interpret(
        keepCancellation
          ? evidence
          : evidence.filter((item) => item.kind !== 'cancellation_confirmed'),
      );
      expect({
        status: outcome.status,
        financialResult: outcome.financialResult,
        cancellation: outcome.cancellation,
        exposure: outcome.exposure.kind,
        orderStatus: outcome.books?.order.status,
      }).toStrictEqual({
        status: 'partially_succeeded',
        cancellation,
        financialResult: {
          filledQuantity: '0.0006',
          unfilledQuantity: '0.0004',
          incurredFees: '0.144',
        },
        exposure: 'resolved',
        orderStatus: 'partially_filled_terminal',
      });
    },
  );

  it('reads a looked-up capped buy that Coinbase cancelled with no fill as nothing filled, with exposure released at zero', async () => {
    const { evidence, interpret } = await lookedUpCappedBuy(
      historicalOrder({ status: 'CANCELLED', filledSize: parseDecimal('0') }),
      [],
    );
    const outcome = interpret(evidence);
    expect({
      status: outcome.status,
      financialResult: outcome.financialResult,
      exposure: outcome.exposure,
      orderStatus: outcome.books?.order.status,
    }).toStrictEqual({
      status: 'cancelled_before_fill',
      financialResult: { filledQuantity: '0', unfilledQuantity: '0.001', incurredFees: '0' },
      exposure: { kind: 'resolved', actualNotional: '0', actualCount: 0 },
      orderStatus: 'cancelled',
    });
  });

  it.each([
    ['at the cap as succeeded with exposure resolved', '61000', 'succeeded', 'resolved'],
    ['one tick above the cap as uncertain with exposure open', '61000.01', 'uncertain', 'open'],
  ] as const)(
    'reads a looked-up capped buy filled in full with one fill %s',
    async (_label, price, status, exposure) => {
      const { evidence, interpret } = await lookedUpCappedBuy(
        historicalOrder({ status: 'FILLED', filledSize: parseDecimal('0.001') }),
        fillsOf(10).map((fill, index) =>
          index === 0 ? { ...fill, price: parseDecimal(price) } : fill,
        ),
      );
      const outcome = interpret(evidence);
      expect({ status: outcome.status, exposure: outcome.exposure.kind }).toStrictEqual({
        status,
        exposure,
      });
    },
  );
});
