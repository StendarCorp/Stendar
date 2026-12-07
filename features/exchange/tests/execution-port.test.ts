import {
  ExecutionUncertain,
  StoredPlanSchema,
  type ActionScopedAccess,
  type LookupResult,
  type ProviderEvidence,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import { parseDecimal, type ExecutionPosture } from '@stendar/control/contracts';
import * as contractEntrypoint from '@stendar/feature-exchange';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  ExchangeQuoteSchema,
  exchangeEffectFactsV2,
  exchangeEvidence,
  type ExchangeEnvelopeV2,
  type ExchangeExecutionBinding,
  type ExchangeQuote,
  type ExchangeQuoteRead,
} from '@stendar/feature-exchange';
import * as assemblyEntrypoint from '@stendar/feature-exchange/assembly';
import { exchangeExecutionPort } from '@stendar/feature-exchange/assembly';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

const bindingId = 'binding_1';
const capabilityDigest = 'ab'.repeat(32);
const actionIdText = `act_${'1'.repeat(32)}`;

const marketBuyFields = {
  schemaVersion: 2,
  workspaceId: 'ws_1',
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'market',
  limitPrice: null,
  worstPrice: '1.02',
  timeInForce: 'immediate_or_cancel',
  feeAsset: 'USD',
  feeSource: 'binding_schedule',
  feeBound: '0.25',
  feeRate: null,
  completion: { kind: 'exact', quantity: '10' },
  executionBinding: { bindingId, revision: 1, capabilityDigest, connectorId: null },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'conclusive_lookup',
  validUntil: '2026-10-07T17:00:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
};

const envelopeWith = (overrides: Record<string, unknown> = {}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({ ...marketBuyFields, ...overrides });

const marketBuy = envelopeWith();
const marketSell = envelopeWith({ side: 'sell', worstPrice: '0.98', sellValuationBid: '1' });
const limitBuy = envelopeWith({ orderType: 'limit', limitPrice: '1', worstPrice: null });

const planFor = (envelope: ExchangeEnvelopeV2, fields: Record<string, unknown> = {}): StoredPlan =>
  StoredPlanSchema.parse({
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
    createdAt: '2026-10-07T16:45:00.000Z',
    ...fields,
  });

const quoteRead = (quote: ExchangeQuote | null): ExchangeQuoteRead =>
  quote === null ? { kind: 'unavailable' } : { kind: 'quote', quote };

const quoteOf = (bid: string, ask: string, instrumentId = 'VTK-USD'): ExchangeQuote =>
  ExchangeQuoteSchema.parse({
    instrumentId,
    bid,
    ask,
    observedAt: '2026-10-07T16:50:00.000Z',
    sourceSequence: 3,
  });

const readOnlyAccess = { bindingId } as unknown as ReadOnlyAccess;
const submissionAccess = {
  actionId: actionIdText,
  bindingId,
  correlationId: actionIdText,
} as unknown as ActionScopedAccess;
const cancellationAccess = {
  actionId: actionIdText,
  bindingId,
  correlationId: `${actionIdText}:1`,
} as unknown as ActionScopedAccess;

const accepted = (executionPosture: ExecutionPosture = 'verification_fixture') =>
  exchangeEvidence({
    kind: 'submission_accepted',
    payload: { orderRef: 'v-1', correlationId: actionIdText },
    sourceSequence: 1,
    observedAt: '2026-10-07T16:50:01.000Z',
    executionPosture,
  });

const cancellationPending = exchangeEvidence({
  kind: 'cancellation_pending',
  payload: {},
  sourceSequence: 4,
  observedAt: '2026-10-07T16:50:04.000Z',
  executionPosture: 'verification_fixture',
});

const payloadMismatch: ProviderEvidence = { ...accepted(), payload: { orderRef: 'v-1' } };

interface BindingCall {
  readonly method: 'quote' | 'observe' | 'submit' | 'lookup' | 'cancel';
  readonly access: ReadOnlyAccess | ActionScopedAccess;
  readonly request: unknown;
}

interface BindingWorld {
  readonly ordering: 'source_sequence' | 'provider_timestamp';
  readonly maximumFillsPerOrder: number;
  readonly revision: number;
  readonly capabilityDigest: string;
  readonly executionPosture: ExecutionPosture;
  readonly quote: ExchangeQuote | null;
  readonly submitted: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  readonly cancelled: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
  readonly lookup: LookupResult;
}

const recordingBinding = (world: Partial<BindingWorld> = {}) => {
  const calls: BindingCall[] = [];
  const recorded = <Value, Failure>(call: BindingCall, value: Effect.Effect<Value, Failure>) =>
    Effect.suspend(() => {
      calls.push(call);
      return value;
    });
  const binding: ExchangeExecutionBinding = {
    bindingId,
    revision: world.revision ?? 1,
    capabilityFacts: ExchangeCapabilityFactsSchema.parse({
      idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
      lookup: 'conclusive',
      ordering: world.ordering ?? 'source_sequence',
      recoveryStrength: 'conclusive_lookup',
      orderTypes: ['limit', 'market'],
      sides: ['buy', 'sell'],
      timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
      feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
      maximumFillsPerOrder: world.maximumFillsPerOrder ?? 25,
    }),
    capabilityDigest: world.capabilityDigest ?? capabilityDigest,
    executionPosture: world.executionPosture ?? 'verification_fixture',
    quote: (access, request) =>
      recorded(
        { method: 'quote', access, request },
        Effect.succeed(quoteRead(world.quote === undefined ? quoteOf('1', '1.01') : world.quote)),
      ),
    observe: (access) =>
      recorded({ method: 'observe', access, request: null }, Effect.succeed(null)),
    submit: (access, order) =>
      recorded(
        { method: 'submit', access, request: order },
        world.submitted ?? Effect.succeed([accepted()]),
      ),
    lookup: (access, correlationId) =>
      recorded(
        { method: 'lookup', access, request: correlationId },
        Effect.succeed(world.lookup ?? { kind: 'found', evidence: [accepted()] }),
      ),
    cancel: (access, request) =>
      recorded(
        { method: 'cancel', access, request },
        world.cancelled ?? Effect.succeed([cancellationPending]),
      ),
  };
  return { binding, calls };
};

const prepare = (envelope: ExchangeEnvelopeV2, world: Partial<BindingWorld> = {}) => {
  const { binding, calls } = recordingBinding(world);
  return Effect.runPromise(
    exchangeExecutionPort(binding).prepare(planFor(envelope), readOnlyAccess),
  ).then((result) => ({ result, calls }));
};

const uncertainty = <A>(program: Effect.Effect<A, ExecutionUncertain>) =>
  Effect.runPromise(Effect.flip(program));

const staleOutOfEnvelope = { kind: 'stale', cause: 'plan_out_of_envelope' };

describe('exchange execution port preparation', () => {
  it('returns stale with plan_out_of_envelope when the binding revision differs from the plan, before reading a quote', async () => {
    const { result, calls } = await prepare(marketBuy, { revision: 2, quote: null });

    expect(result).toStrictEqual(staleOutOfEnvelope);
    expect(calls).toStrictEqual([]);
  });

  it('returns stale with plan_out_of_envelope when the binding capability digest differs from the plan', async () => {
    const { result } = await prepare(marketBuy, { capabilityDigest: 'ef'.repeat(32) });

    expect(result).toStrictEqual(staleOutOfEnvelope);
  });

  it('returns stale with plan_out_of_envelope when the binding identity differs from the plan', async () => {
    const { result } = await prepare(
      envelopeWith({
        executionBinding: {
          bindingId: 'binding_2',
          revision: 1,
          capabilityDigest,
          connectorId: null,
        },
      }),
    );

    expect(result).toStrictEqual(staleOutOfEnvelope);
  });

  it('returns stale with plan_out_of_envelope when the binding execution posture differs from the plan, before reading a quote', async () => {
    const { result, calls } = await prepare(marketBuy, {
      executionPosture: 'live_rail',
      quote: null,
    });

    expect(result).toStrictEqual(staleOutOfEnvelope);
    expect(calls).toStrictEqual([]);
  });

  it('reads the quote for the envelope account and instrument with the read-only access it received', async () => {
    const { calls } = await prepare(marketBuy);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('quote');
    expect(calls[0]?.access).toBe(readOnlyAccess);
    expect(calls[0]?.request).toStrictEqual({ accountId: 'acct_1', instrumentId: 'VTK-USD' });
  });

  it('returns unavailable when the binding has no quote', async () => {
    const { result } = await prepare(marketBuy, { quote: null });

    expect(result).toStrictEqual({ kind: 'unavailable' });
  });

  it('returns unavailable when the quote names another instrument than the envelope', async () => {
    const { result } = await prepare(marketBuy, { quote: quoteOf('1', '1.01', 'XYZ-USD') });

    expect(result).toStrictEqual({ kind: 'unavailable' });
  });

  it('keeps a market buy ready while the ask stays at or below the worst price and stale above it', async () => {
    const atOneOhOne = await prepare(marketBuy, { quote: quoteOf('1', '1.01') });
    const atTheBound = await prepare(marketBuy, { quote: quoteOf('1', '1.02') });
    const atOneOhThree = await prepare(marketBuy, { quote: quoteOf('1', '1.03') });

    expect(atOneOhOne.result).toStrictEqual({ kind: 'ready' });
    expect(atTheBound.result).toStrictEqual({ kind: 'ready' });
    expect(atOneOhThree.result).toStrictEqual(staleOutOfEnvelope);
  });

  it('keeps a market sell ready while the bid stays at or above the worst price and stale below it', async () => {
    const atNinetyNine = await prepare(marketSell, { quote: quoteOf('0.99', '1') });
    const atTheBound = await prepare(marketSell, { quote: quoteOf('0.98', '1') });
    const atNinetySeven = await prepare(marketSell, { quote: quoteOf('0.97', '1') });

    expect(atNinetyNine.result).toStrictEqual({ kind: 'ready' });
    expect(atTheBound.result).toStrictEqual({ kind: 'ready' });
    expect(atNinetySeven.result).toStrictEqual(staleOutOfEnvelope);
  });

  it('keeps a limit sell ready at or below the bid it was valued at, and stale once quantity times the current bid plus the fee exceeds its worst case', async () => {
    const limitSell = envelopeWith({
      side: 'sell',
      orderType: 'limit',
      limitPrice: '0.9',
      worstPrice: null,
      timeInForce: 'good_til_cancelled',
      sellValuationBid: '1',
    });

    const belowLimit = await prepare(limitSell, { quote: quoteOf('0.5', '0.51') });
    const atValuedBid = await prepare(limitSell, { quote: quoteOf('1', '1.01') });
    const aboveValuedBid = await prepare(limitSell, { quote: quoteOf('1.01', '1.02') });

    expect(belowLimit.result).toStrictEqual({ kind: 'ready' });
    expect(atValuedBid.result).toStrictEqual({ kind: 'ready' });
    expect(aboveValuedBid.result).toStrictEqual(staleOutOfEnvelope);
  });

  it('returns stale for a market sell whose bid rose above the bid it was valued at', async () => {
    const { result } = await prepare(marketSell, { quote: quoteOf('1.01', '1.02') });

    expect(result).toStrictEqual(staleOutOfEnvelope);
  });

  it('keeps a limit buy ready whatever the quote, because the limit price bounds execution', async () => {
    const { result } = await prepare(limitBuy, { quote: quoteOf('4.9', '5') });

    expect(result).toStrictEqual({ kind: 'ready' });
  });

  it('refuses a plan of another effect type or with a malformed envelope as a composition fault without calling the binding', () => {
    const { binding, calls } = recordingBinding();
    const port = exchangeExecutionPort(binding);
    const transferPlan = planFor(marketBuy, {
      effectType: 'transfer',
      effectFacts: { ...exchangeEffectFactsV2(marketBuy), effectType: 'transfer' },
    });
    const malformedPlan = planFor(marketBuy, { envelope: { ...marketBuy, worstPrice: null } });

    for (const plan of [transferPlan, malformedPlan]) {
      expect(() => port.prepare(plan, readOnlyAccess)).toThrow(TypeError);
      expect(() => port.submit(plan, submissionAccess)).toThrow(TypeError);
      expect(() => port.cancel(plan, cancellationAccess)).toThrow(TypeError);
      expect(() => port.lookup(plan, readOnlyAccess, actionIdText)).toThrow(TypeError);
      expect(() => port.interpret(plan, [])).toThrow(TypeError);
    }
    expect(calls).toStrictEqual([]);
  });
});

describe('exchange execution port effect-fact fence', () => {
  const understatedFactsPlan = (): StoredPlan =>
    planFor(marketBuy, {
      effectFacts: {
        ...exchangeEffectFactsV2(marketBuy),
        accountId: 'acct_other',
        side: 'sell',
        worstCaseNotional: '1',
      },
    });

  const fixturePlanOnLiveRail = (): StoredPlan =>
    planFor(envelopeWith({ executionPosture: 'live_rail' }), {
      executionPosture: 'verification_fixture',
      effectFacts: exchangeEffectFactsV2(marketBuy),
    });

  const preparationFor = async (plan: StoredPlan, world: Partial<BindingWorld> = {}) => {
    const { binding, calls } = recordingBinding(world);
    const port = exchangeExecutionPort(binding);
    const preparation = await Effect.runPromise(port.prepare(plan, readOnlyAccess));
    return { port, calls, preparation };
  };

  it('treats recorded facts that name another account, the opposite side, and a one-unit notional as outside the market-buy envelope before any quote, submission, cancellation, lookup, or interpretation', async () => {
    const plan = understatedFactsPlan();
    const { port, calls, preparation } = await preparationFor(plan);

    expect(preparation).toStrictEqual(staleOutOfEnvelope);
    expect(calls).toStrictEqual([]);
    expect(() => port.submit(plan, submissionAccess)).toThrow(TypeError);
    expect(() => port.cancel(plan, cancellationAccess)).toThrow(TypeError);
    expect(() => port.lookup(plan, readOnlyAccess, actionIdText)).toThrow(TypeError);
    expect(() => port.interpret(plan, [])).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
  });

  it('treats a verification_fixture plan whose envelope and binding are live_rail as outside the authorized envelope before any quote, submission, cancellation, lookup, or interpretation', async () => {
    const plan = fixturePlanOnLiveRail();
    const { port, calls, preparation } = await preparationFor(plan, {
      executionPosture: 'live_rail',
    });

    expect(preparation).toStrictEqual(staleOutOfEnvelope);
    expect(calls).toStrictEqual([]);
    expect(() => port.submit(plan, submissionAccess)).toThrow(TypeError);
    expect(() => port.cancel(plan, cancellationAccess)).toThrow(TypeError);
    expect(() => port.lookup(plan, readOnlyAccess, actionIdText)).toThrow(TypeError);
    expect(() => port.interpret(plan, [])).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
  });
});

describe('exchange execution port submission and cancellation', () => {
  it('submits the envelope order under the kernel-minted access unchanged and returns the binding evidence', async () => {
    const { binding, calls } = recordingBinding();

    const evidence = await Effect.runPromise(
      exchangeExecutionPort(binding).submit(planFor(marketBuy), submissionAccess),
    );

    expect(evidence).toStrictEqual([accepted()]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('submit');
    expect(calls[0]?.access).toBe(submissionAccess);
    expect(calls[0]?.request).toStrictEqual({
      accountId: 'acct_1',
      instrumentId: 'VTK-USD',
      side: 'buy',
      quantity: '10',
      orderType: 'market',
      limitPrice: null,
      worstPrice: '1.02',
      timeInForce: 'immediate_or_cancel',
    });
  });

  it('cancels the order whose correlation ID is the action ID under the kernel-minted access', async () => {
    const { binding, calls } = recordingBinding();

    const evidence = await Effect.runPromise(
      exchangeExecutionPort(binding).cancel(planFor(marketBuy), cancellationAccess),
    );

    expect(evidence).toStrictEqual([cancellationPending]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('cancel');
    expect(calls[0]?.access).toBe(cancellationAccess);
    expect(calls[0]?.request).toStrictEqual({ orderCorrelationId: actionIdText });
  });

  it('fails submission and cancellation as ExecutionUncertain posture_mismatch when the binding returns live_rail evidence for a verification_fixture plan', async () => {
    const { binding } = recordingBinding({
      submitted: Effect.succeed([accepted('live_rail')]),
      cancelled: Effect.succeed([cancellationPending, accepted('live_rail')]),
    });
    const port = exchangeExecutionPort(binding);

    const submission = await uncertainty(port.submit(planFor(marketBuy), submissionAccess));
    const cancellation = await uncertainty(port.cancel(planFor(marketBuy), cancellationAccess));

    expect(submission).toBeInstanceOf(ExecutionUncertain);
    expect(submission.reason).toBe('posture_mismatch');
    expect(cancellation).toBeInstanceOf(ExecutionUncertain);
    expect(cancellation.reason).toBe('posture_mismatch');
  });

  it('fails submission and cancellation as ExecutionUncertain evidence_invalid when an item breaks the exchange evidence contract', async () => {
    const { binding } = recordingBinding({
      submitted: Effect.succeed([payloadMismatch]),
      cancelled: Effect.succeed([cancellationPending, { ...cancellationPending, digest: 'x' }]),
    });
    const port = exchangeExecutionPort(binding);

    const submission = await uncertainty(port.submit(planFor(marketBuy), submissionAccess));
    const cancellation = await uncertainty(port.cancel(planFor(marketBuy), cancellationAccess));

    expect(submission).toBeInstanceOf(ExecutionUncertain);
    expect(submission.reason).toBe('evidence_invalid');
    expect(cancellation).toBeInstanceOf(ExecutionUncertain);
    expect(cancellation.reason).toBe('evidence_invalid');
  });

  it('keeps the binding uncertainty when submission itself is uncertain', async () => {
    const lostResponse = new ExecutionUncertain({ reason: 'response_lost' });
    const { binding } = recordingBinding({ submitted: Effect.fail(lostResponse) });

    const failure = await uncertainty(
      exchangeExecutionPort(binding).submit(planFor(marketBuy), submissionAccess),
    );

    expect(failure).toBe(lostResponse);
  });
});

describe('exchange execution port reconciliation', () => {
  const lookup = (result: LookupResult) => {
    const { binding, calls } = recordingBinding({ lookup: result });
    return Effect.runPromise(
      exchangeExecutionPort(binding).lookup(planFor(marketBuy), readOnlyAccess, actionIdText),
    ).then((mapped) => ({ mapped, calls }));
  };

  it('looks up the correlation ID with the read-only access and maps found, not_found, and unavailable one to one', async () => {
    const found = await lookup({ kind: 'found', evidence: [accepted()] });
    const notFound = await lookup({ kind: 'not_found', acceptanceClosed: true });
    const unavailable = await lookup({ kind: 'unavailable' });

    expect(found.mapped).toStrictEqual({ kind: 'found', evidence: [accepted()] });
    expect(notFound.mapped).toStrictEqual({ kind: 'not_found', acceptanceClosed: true });
    expect(unavailable.mapped).toStrictEqual({ kind: 'unavailable' });
    expect(found.calls).toHaveLength(1);
    expect(found.calls[0]?.method).toBe('lookup');
    expect(found.calls[0]?.access).toBe(readOnlyAccess);
    expect(found.calls[0]?.request).toBe(actionIdText);
  });

  it('returns unavailable when found evidence carries another posture than the plan', async () => {
    const { mapped } = await lookup({ kind: 'found', evidence: [accepted('live_rail')] });

    expect(mapped).toStrictEqual({ kind: 'unavailable' });
  });

  it('returns unavailable when found evidence breaks the exchange evidence contract', async () => {
    const { mapped } = await lookup({ kind: 'found', evidence: [accepted(), payloadMismatch] });

    expect(mapped).toStrictEqual({ kind: 'unavailable' });
  });

  it('interprets evidence against the envelope stored in the plan', () => {
    const { binding } = recordingBinding();
    const rejected = exchangeEvidence({
      kind: 'submission_rejected',
      payload: { correlationId: actionIdText, reason: 'insufficient_cash' },
      sourceSequence: 1,
      observedAt: '2026-10-07T16:50:01.000Z',
      executionPosture: 'verification_fixture',
    });

    const interpretation = exchangeExecutionPort(binding).interpret(planFor(marketBuy), [rejected]);

    expect(interpretation.status).toBe('failed_before_acceptance');
    expect(interpretation.financialResult).toStrictEqual({
      filledQuantity: '0',
      unfilledQuantity: '10',
      incurredFees: '0',
    });
    expect(interpretation.books?.order).toMatchObject({
      accountId: 'acct_1',
      instrumentId: 'VTK-USD',
      orderType: 'market',
      worstPrice: '1.02',
    });
  });
});

type RequestLookupResult = Effect.Success<
  ReturnType<NonNullable<ExchangeExecutionBinding['lookupWithRequest']>>
>;

interface RequestBindingWorld extends Partial<BindingWorld> {
  readonly lookedUp: RequestLookupResult;
  readonly cancelledWithRequest: Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;
}

interface RequestBindingCall {
  readonly method: 'lookupWithRequest' | 'cancelWithRequest';
  readonly access: ReadOnlyAccess | ActionScopedAccess;
  readonly request: unknown;
}

const requestBinding = (world: Partial<RequestBindingWorld> = {}) => {
  const { binding: base, calls: baseCalls } = recordingBinding(world);
  const calls: RequestBindingCall[] = [];
  const binding: ExchangeExecutionBinding = {
    ...base,
    lookupWithRequest: (access, request) =>
      Effect.suspend(() => {
        calls.push({ method: 'lookupWithRequest', access, request });
        return Effect.succeed(world.lookedUp ?? { kind: 'found', evidence: [accepted()] });
      }),
    cancelWithRequest: (access, request) =>
      Effect.suspend(() => {
        calls.push({ method: 'cancelWithRequest', access, request });
        return world.cancelledWithRequest ?? Effect.succeed([cancellationPending]);
      }),
  };
  return { binding, calls, baseCalls };
};

const recordedReferenceRequest = {
  correlationId: actionIdText,
  providerOrderRef: 'v-1',
  attemptRecordedAt: '2026-10-07T16:50:00.000Z',
  referenceSource: 'recorded_evidence',
} as const;

const btcSell = envelopeWith({
  baseAsset: 'BTC',
  side: 'sell',
  worstPrice: '0.98',
  sellValuationBid: '1',
});

describe('exchange execution port lookup and cancel requests', () => {
  const lookupWithRequest = (
    lookedUp: RequestLookupResult,
    envelope: ExchangeEnvelopeV2 = marketBuy,
  ) => {
    const { binding, calls, baseCalls } = requestBinding({ lookedUp });
    const port = exchangeExecutionPort(binding);
    if (port.lookupWithRequest === undefined) {
      throw new Error('expected the port to carry lookupWithRequest');
    }
    return Effect.runPromise(
      port.lookupWithRequest(planFor(envelope), readOnlyAccess, recordedReferenceRequest),
    ).then((mapped) => ({ mapped, calls, baseCalls }));
  };

  it('passes the lookup request with the plan instrument ID to the binding lookupWithRequest under the read-only access, never calling the bare lookup', async () => {
    const { calls, baseCalls } = await lookupWithRequest(
      { kind: 'found', evidence: [accepted()] },
      btcSell,
    );

    expect(calls).toStrictEqual([
      {
        method: 'lookupWithRequest',
        access: readOnlyAccess,
        request: { ...recordedReferenceRequest, instrumentId: 'BTC-USD' },
      },
    ]);
    expect(calls[0]?.access).toBe(readOnlyAccess);
    expect(baseCalls).toStrictEqual([]);
  });

  it('maps found, not_found, unavailable, and mismatch from lookupWithRequest one to one and keeps only the evidence of a found order', async () => {
    const found = await lookupWithRequest({
      kind: 'found',
      evidence: [accepted()],
      order: { clientOrderId: actionIdText, instrumentId: 'VTK-USD', side: 'buy', baseSize: '10' },
    });
    const notFound = await lookupWithRequest({ kind: 'not_found', acceptanceClosed: false });
    const unavailable = await lookupWithRequest({ kind: 'unavailable' });
    const mismatch = await lookupWithRequest({ kind: 'mismatch', field: 'size' });

    expect(found.mapped).toStrictEqual({ kind: 'found', evidence: [accepted()] });
    expect(notFound.mapped).toStrictEqual({ kind: 'not_found', acceptanceClosed: false });
    expect(unavailable.mapped).toStrictEqual({ kind: 'unavailable' });
    expect(mismatch.mapped).toStrictEqual({ kind: 'mismatch', field: 'size' });
  });

  const matchingOrder = {
    clientOrderId: actionIdText,
    instrumentId: 'VTK-USD',
    side: 'buy',
    baseSize: '10',
  } as const;

  it.each([
    ['client_order_id', { clientOrderId: `act_${'9'.repeat(32)}` }],
    ['product', { instrumentId: 'VTK-USDC' }],
    ['side', { side: 'sell' }],
    ['size', { baseSize: '9' }],
  ] as const)(
    'returns mismatch naming %s when the found order differs from the plan there, so a venue answer for another order records nothing',
    async (field, difference) => {
      const { mapped } = await lookupWithRequest({
        kind: 'found',
        evidence: [accepted()],
        order: { ...matchingOrder, ...difference },
      });

      expect(mapped).toStrictEqual({ kind: 'mismatch', field });
    },
  );

  it('names the first differing field in the order client order ID, product, side, size when several differ', async () => {
    const productAndSize = await lookupWithRequest({
      kind: 'found',
      evidence: [accepted()],
      order: { ...matchingOrder, instrumentId: 'BTC-USD', side: 'sell', baseSize: '9' },
    });
    const sideAndSize = await lookupWithRequest({
      kind: 'found',
      evidence: [accepted()],
      order: { ...matchingOrder, side: 'sell', baseSize: '9' },
    });

    expect([productAndSize.mapped, sideAndSize.mapped]).toStrictEqual([
      { kind: 'mismatch', field: 'product' },
      { kind: 'mismatch', field: 'side' },
    ]);
  });

  it('returns unavailable when lookupWithRequest finds evidence with another posture than the plan or evidence that breaks the exchange evidence contract', async () => {
    const otherPosture = await lookupWithRequest({
      kind: 'found',
      evidence: [accepted('live_rail')],
    });
    const brokenContract = await lookupWithRequest({
      kind: 'found',
      evidence: [accepted(), payloadMismatch],
    });

    expect(otherPosture.mapped).toStrictEqual({ kind: 'unavailable' });
    expect(brokenContract.mapped).toStrictEqual({ kind: 'unavailable' });
  });

  it('cancels the action order through cancelWithRequest with the recorded reference, the submission attempt time, and the plan instrument ID under the kernel-minted access, never calling the bare cancel', async () => {
    const { binding, calls, baseCalls } = requestBinding();
    const port = exchangeExecutionPort(binding);
    if (port.cancelWithRequest === undefined) {
      throw new Error('expected the port to carry cancelWithRequest');
    }

    const evidence = await Effect.runPromise(
      port.cancelWithRequest(planFor(btcSell), cancellationAccess, {
        providerOrderRef: null,
        attemptRecordedAt: '2026-10-07T16:50:00.000Z',
      }),
    );

    expect(evidence).toStrictEqual([cancellationPending]);
    expect(calls).toStrictEqual([
      {
        method: 'cancelWithRequest',
        access: cancellationAccess,
        request: {
          orderCorrelationId: actionIdText,
          providerOrderRef: null,
          attemptRecordedAt: '2026-10-07T16:50:00.000Z',
          instrumentId: 'BTC-USD',
        },
      },
    ]);
    expect(calls[0]?.access).toBe(cancellationAccess);
    expect(baseCalls).toStrictEqual([]);
  });

  it('fails cancelWithRequest as ExecutionUncertain posture_mismatch or evidence_invalid when the binding returns evidence outside the plan posture or the exchange evidence contract, and keeps its own uncertainty', async () => {
    const lostResponse = new ExecutionUncertain({ reason: 'response_lost' });
    const cancelFor = (cancelledWithRequest: RequestBindingWorld['cancelledWithRequest']) => {
      const port = exchangeExecutionPort(requestBinding({ cancelledWithRequest }).binding);
      if (port.cancelWithRequest === undefined) {
        throw new Error('expected the port to carry cancelWithRequest');
      }
      return uncertainty(
        port.cancelWithRequest(planFor(marketBuy), cancellationAccess, {
          providerOrderRef: 'v-1',
          attemptRecordedAt: '2026-10-07T16:50:00.000Z',
        }),
      );
    };

    const otherPosture = await cancelFor(
      Effect.succeed([cancellationPending, accepted('live_rail')]),
    );
    const brokenContract = await cancelFor(
      Effect.succeed([{ ...cancellationPending, digest: 'x' }]),
    );
    const lost = await cancelFor(Effect.fail(lostResponse));

    expect(otherPosture.reason).toBe('posture_mismatch');
    expect(brokenContract.reason).toBe('evidence_invalid');
    expect(lost).toBe(lostResponse);
  });

  it('refuses lookupWithRequest and cancelWithRequest for a plan whose recorded facts leave the envelope as a composition fault without calling the binding', () => {
    const { binding, calls, baseCalls } = requestBinding();
    const port = exchangeExecutionPort(binding);
    const plan = planFor(marketBuy, {
      effectFacts: { ...exchangeEffectFactsV2(marketBuy), side: 'sell' },
    });

    expect(() => port.lookupWithRequest?.(plan, readOnlyAccess, recordedReferenceRequest)).toThrow(
      TypeError,
    );
    expect(() =>
      port.cancelWithRequest?.(plan, cancellationAccess, {
        providerOrderRef: 'v-1',
        attemptRecordedAt: '2026-10-07T16:50:00.000Z',
      }),
    ).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
    expect(baseCalls).toStrictEqual([]);
  });

  it('gives a binding without the request members, like the verification venue, a port without lookupWithRequest or cancelWithRequest, so coordination keeps the bare lookup and cancel', () => {
    const port = exchangeExecutionPort(recordingBinding().binding);

    expect('lookupWithRequest' in port).toBe(false);
    expect('cancelWithRequest' in port).toBe(false);
  });
});

const evidenceAt = (
  second: number,
  sourceSequence: number | null,
  item:
    | { readonly kind: 'fill'; readonly fillRef: string; readonly quantity: string }
    | { readonly kind: 'order_status'; readonly status: 'working' | 'filled' },
) =>
  item.kind === 'fill'
    ? exchangeEvidence({
        kind: 'fill',
        payload: {
          orderRef: 'v-1',
          fillRef: item.fillRef,
          quantity: item.quantity,
          price: '1',
          fee: '0.01',
          feeAsset: 'USD',
        },
        sourceSequence,
        observedAt: `2026-10-07T16:50:0${second}.000Z`,
        executionPosture: 'verification_fixture',
      })
    : exchangeEvidence({
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status: item.status,
          filledQuantity: item.status === 'filled' ? '10' : '0',
          remainingQuantity: item.status === 'filled' ? '0' : '10',
        },
        sourceSequence,
        observedAt: `2026-10-07T16:50:0${second}.000Z`,
        executionPosture: 'verification_fixture',
      });

describe('exchange execution port interpretation facts', () => {
  it('interprets with the binding maximum fills per order, so more distinct fills than the binding allows stay unresolved', () => {
    const evidence = [
      accepted(),
      evidenceAt(2, 2, { kind: 'fill', fillRef: 'v-1-f1', quantity: '5' }),
      evidenceAt(3, 3, { kind: 'fill', fillRef: 'v-1-f2', quantity: '5' }),
      evidenceAt(4, 4, { kind: 'order_status', status: 'filled' }),
    ];
    const interpretWith = (maximumFillsPerOrder: number) =>
      exchangeExecutionPort(recordingBinding({ maximumFillsPerOrder }).binding).interpret(
        planFor(marketBuy),
        evidence,
      );

    expect(interpretWith(1).status).toBe('uncertain');
    expect(interpretWith(1).exposure).toStrictEqual({ kind: 'open' });
    expect(interpretWith(2).status).toBe('succeeded');
  });

  it('interprets with the binding ordering, so null-sequence statuses resolve by observation time only under provider-timestamp ordering', () => {
    const evidence = [
      accepted(),
      evidenceAt(2, null, { kind: 'fill', fillRef: 'v-1-f1', quantity: '10' }),
      evidenceAt(3, null, { kind: 'order_status', status: 'working' }),
      evidenceAt(4, null, { kind: 'order_status', status: 'filled' }),
    ];
    const interpretWith = (ordering: 'source_sequence' | 'provider_timestamp') =>
      exchangeExecutionPort(recordingBinding({ ordering }).binding).interpret(
        planFor(marketBuy),
        evidence,
      );

    expect(interpretWith('provider_timestamp').status).toBe('succeeded');
    expect(interpretWith('source_sequence').status).toBe('uncertain');
  });
});

describe('exchange execution port entrypoints', () => {
  it('is exported from the assembly entrypoint only and serves the exchange effect type for its binding', () => {
    const { binding } = recordingBinding();
    const port = exchangeExecutionPort(binding);

    expect('exchangeExecutionPort' in contractEntrypoint).toBe(false);
    expect('exchangeExecutionPort' in assemblyEntrypoint).toBe(true);
    expect(port.effectType).toBe('exchange');
    expect(port.bindingId).toBe(bindingId);
  });
});

const connectionBindingId = `con_${'a'.repeat(32)}`;
const coinbaseConnectorId = 'coinbase-advanced-trade';

const btcLimitBuyV2Fields = {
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
    connectorId: coinbaseConnectorId,
  },
  executionPosture: 'verification_fixture',
  requiredRecoveryStrength: 'none',
  validUntil: '2026-10-07T17:00:00.000Z',
  permittedVariation: { kind: 'within_price_bound' },
  valuation: {
    quote: { kind: 'control_currency' },
    fee: {
      kind: 'stablecoin_parity',
      asset: 'USDC',
      connectorId: coinbaseConnectorId,
      rate: '1',
    },
  },
};

const versionTwoEnvelopeWith = (overrides: Record<string, unknown> = {}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({ ...btcLimitBuyV2Fields, ...overrides });

const versionTwoPlanFor = (
  envelope: ExchangeEnvelopeV2,
  fields: Record<string, unknown> = {},
): StoredPlan =>
  StoredPlanSchema.parse({
    id: `pln_${'3'.repeat(32)}`,
    principalKind: 'agent',
    principalId: 'agent_1',
    workspaceId: envelope.workspaceId,
    effectType: 'exchange',
    envelope,
    digest: 'ef'.repeat(32),
    effectFacts: exchangeEffectFactsV2(envelope),
    preview: {},
    executionPosture: envelope.executionPosture,
    validUntil: envelope.validUntil,
    createdAt: '2026-10-07T16:45:00.000Z',
    ...fields,
  });

interface ConnectionContextWorld {
  readonly feeRate: string;
  readonly connectorId: string;
  readonly context: 'present' | 'absent';
}

const connectionBinding = (
  context: Partial<ConnectionContextWorld> | 'no_planning_context' = {},
  world: Partial<BindingWorld> = {},
) => {
  const { binding: base, calls } = recordingBinding({
    quote: quoteOf('59990', '60010', 'BTC-USD'),
    revision: 3,
    ...world,
  });
  const contextCalls: { readonly access: ReadOnlyAccess; readonly request: unknown }[] = [];
  const binding: ExchangeExecutionBinding = {
    ...base,
    bindingId: connectionBindingId,
    ...(context === 'no_planning_context'
      ? {}
      : {
          planningContext: (access, request) =>
            Effect.sync(() => {
              contextCalls.push({ access, request });
              return context.context === 'absent'
                ? null
                : {
                    connectorId: context.connectorId ?? coinbaseConnectorId,
                    connectorRevision: 3,
                    accountId: 'acct_1',
                    settlementAsset: 'USDC' as const,
                    canTrade: true,
                    feeRate: parseDecimal(context.feeRate ?? '0.006'),
                    baseIncrement: parseDecimal('0.00000001'),
                    baseMinimumSize: parseDecimal('0.00000001'),
                    priceIncrement: parseDecimal('0.01'),
                  };
            }),
        }),
  };
  return { binding, calls, contextCalls };
};

const prepareVersionTwo = async (
  envelope: ExchangeEnvelopeV2,
  context: Partial<ConnectionContextWorld> | 'no_planning_context' = {},
  world: Partial<BindingWorld> = {},
) => {
  const { binding, calls, contextCalls } = connectionBinding(context, world);
  const result = await Effect.runPromise(
    exchangeExecutionPort(binding).prepare(versionTwoPlanFor(envelope), readOnlyAccess),
  );
  return { result, calls, contextCalls };
};

describe('exchange execution port preparation of version 2 plans', () => {
  const btcLimitBuy = versionTwoEnvelopeWith();

  it('prepares the 0.01 at 60000 limit buy ready when the refreshed fee rate 0.006 keeps the fee at the 3.6 bound, and stale with plan_out_of_envelope at 0.0061, because the fee becomes 3.66', async () => {
    const atBound = await prepareVersionTwo(btcLimitBuy, { feeRate: '0.006' });
    const aboveBound = await prepareVersionTwo(btcLimitBuy, { feeRate: '0.0061' });

    expect(atBound.result).toStrictEqual({ kind: 'ready' });
    expect(aboveBound.result).toStrictEqual(staleOutOfEnvelope);
  });

  it('refreshes the fee rate for the plan instrument under the read-only access after the quote is within bound', async () => {
    const { contextCalls, calls } = await prepareVersionTwo(btcLimitBuy);

    expect(calls.map((call) => call.method)).toStrictEqual(['quote']);
    expect(contextCalls).toStrictEqual([
      { access: readOnlyAccess, request: { instrumentId: 'BTC-USD' } },
    ]);
  });

  it('returns unavailable when the refreshed planning context cannot be read', async () => {
    const { result } = await prepareVersionTwo(btcLimitBuy, { context: 'absent' });

    expect(result).toStrictEqual({ kind: 'unavailable' });
  });

  it('returns stale with plan_out_of_envelope when the refreshed planning context names another connector than the plan', async () => {
    const { result } = await prepareVersionTwo(btcLimitBuy, { connectorId: 'other-connector' });

    expect(result).toStrictEqual(staleOutOfEnvelope);
  });

  it('returns stale with plan_out_of_envelope for a quote outside the price bound without refreshing the fee rate', async () => {
    const marketBuy = versionTwoEnvelopeWith({
      orderType: 'market',
      limitPrice: null,
      worstPrice: '60000',
      timeInForce: 'immediate_or_cancel',
    });

    const { result, contextCalls } = await prepareVersionTwo(
      marketBuy,
      {},
      {
        quote: quoteOf('60000', '60001', 'BTC-USD'),
      },
    );

    expect(result).toStrictEqual(staleOutOfEnvelope);
    expect(contextCalls).toStrictEqual([]);
  });

  it('skips the fee-rate refresh for a plan without a fee rate, so a flat-fee plan prepares ready by its quote alone', async () => {
    const flatFee = versionTwoEnvelopeWith({ feeRate: null });

    const { result, contextCalls } = await prepareVersionTwo(flatFee, { feeRate: '0.5' });

    expect(result).toStrictEqual({ kind: 'ready' });
    expect(contextCalls).toStrictEqual([]);
  });

  it('returns stale with plan_out_of_envelope for a plan naming a connector on a binding without a planning context, before reading a quote', async () => {
    const { result, calls } = await prepareVersionTwo(btcLimitBuy, 'no_planning_context');

    expect(result).toStrictEqual(staleOutOfEnvelope);
    expect(calls).toStrictEqual([]);
  });

  it('prices the refreshed fee of a limit sell on the current bid, so a sell above its limit stays inside its fee bound only while the bid stays at or below the bid it was valued at', async () => {
    const btcLimitSell = versionTwoEnvelopeWith({
      side: 'sell',
      limitPrice: '59000',
      feeBound: '3.5994',
      sellValuationBid: '59990',
    });

    const atValuedBid = await prepareVersionTwo(btcLimitSell);
    const aboveValuedBid = await prepareVersionTwo(
      btcLimitSell,
      {},
      { quote: quoteOf('60500', '60510', 'BTC-USD') },
    );
    const higherRateLowerBid = await prepareVersionTwo(
      btcLimitSell,
      { feeRate: '0.0061' },
      { quote: quoteOf('59000', '59010', 'BTC-USD') },
    );
    const higherRateAtValuedBid = await prepareVersionTwo(btcLimitSell, { feeRate: '0.0061' });

    expect(atValuedBid.result).toStrictEqual({ kind: 'ready' });
    expect(aboveValuedBid.result).toStrictEqual(staleOutOfEnvelope);
    expect(higherRateLowerBid.result).toStrictEqual({ kind: 'ready' });
    expect(higherRateAtValuedBid.result).toStrictEqual(staleOutOfEnvelope);
  });

  it('prepares a static plan without a connector ready on a binding without a planning context', async () => {
    const staticPlan = versionTwoEnvelopeWith({
      feeRate: null,
      executionBinding: { ...btcLimitBuyV2Fields.executionBinding, connectorId: null },
    });

    const { result } = await prepareVersionTwo(staticPlan, 'no_planning_context');

    expect(result).toStrictEqual({ kind: 'ready' });
  });
});

describe('exchange execution port submission and interpretation of version 2 plans', () => {
  const btcLimitBuy = versionTwoEnvelopeWith();

  it('submits the order request that exchangeOrderRequestV2 maps from the version 2 envelope under the kernel-minted access', async () => {
    const { binding, calls } = connectionBinding();

    await Effect.runPromise(
      exchangeExecutionPort(binding).submit(versionTwoPlanFor(btcLimitBuy), submissionAccess),
    );

    expect(calls).toStrictEqual([
      {
        method: 'submit',
        access: submissionAccess,
        request: {
          accountId: 'acct_1',
          instrumentId: 'BTC-USD',
          side: 'buy',
          quantity: '0.01',
          orderType: 'limit',
          limitPrice: '60000',
          worstPrice: null,
          timeInForce: 'good_til_cancelled',
        },
      },
    ]);
  });

  it('interprets version 2 evidence through the binding facts, so null-sequence statuses resolve by observation time only under provider-timestamp ordering', () => {
    const fillAt = (second: number, status: 'working' | 'filled') => [
      exchangeEvidence({
        kind: 'order_status',
        payload: {
          orderRef: 'v-1',
          status,
          filledQuantity: status === 'filled' ? '0.01' : '0',
          remainingQuantity: status === 'filled' ? '0' : '0.01',
        },
        sourceSequence: null,
        observedAt: `2026-10-07T16:50:0${second}.000Z`,
        executionPosture: 'verification_fixture',
      }),
    ];
    const evidence = [
      accepted(),
      exchangeEvidence({
        kind: 'fill',
        payload: {
          orderRef: 'v-1',
          fillRef: 'v-1-f1',
          quantity: '0.01',
          price: '60000',
          fee: '3.6',
          feeAsset: 'USDC',
        },
        sourceSequence: null,
        observedAt: '2026-10-07T16:50:02.000Z',
        executionPosture: 'verification_fixture',
      }),
      ...fillAt(3, 'working'),
      ...fillAt(4, 'filled'),
    ];
    const interpretWith = (ordering: 'source_sequence' | 'provider_timestamp') =>
      exchangeExecutionPort(connectionBinding({}, { ordering }).binding).interpret(
        versionTwoPlanFor(btcLimitBuy),
        evidence,
      );

    expect(interpretWith('provider_timestamp').status).toBe('succeeded');
    expect(interpretWith('source_sequence').status).toBe('uncertain');
  });

  it('treats a version 2 plan whose stored effect facts differ from exchangeEffectFactsV2 of its envelope as stale before any quote, and refuses its submission, cancellation, lookup, and interpretation', async () => {
    const plan = versionTwoPlanFor(btcLimitBuy, {
      effectFacts: { ...exchangeEffectFactsV2(btcLimitBuy), worstCaseNotional: '600' },
    });
    const { binding, calls, contextCalls } = connectionBinding();
    const port = exchangeExecutionPort(binding);

    const preparation = await Effect.runPromise(port.prepare(plan, readOnlyAccess));

    expect(preparation).toStrictEqual(staleOutOfEnvelope);
    expect(() => port.submit(plan, submissionAccess)).toThrow(TypeError);
    expect(() => port.cancel(plan, cancellationAccess)).toThrow(TypeError);
    expect(() => port.lookup(plan, readOnlyAccess, actionIdText)).toThrow(TypeError);
    expect(() => port.interpret(plan, [])).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
    expect(contextCalls).toStrictEqual([]);
  });
});

describe('exchange execution port without version 1', () => {
  it('refuses a stored envelope without schemaVersion 2, the retired version 1 shape, as a composition fault without calling the binding', () => {
    const { binding, calls } = recordingBinding();
    const port = exchangeExecutionPort(binding);
    const versionTwo = versionTwoEnvelopeWith({
      baseAsset: 'VTK',
      quantity: '10',
      limitPrice: '1',
      feeAsset: 'USD',
      feeBound: '0.25',
      feeRate: null,
      completion: { kind: 'exact', quantity: '10' },
      executionBinding: { bindingId, revision: 1, capabilityDigest, connectorId: null },
      requiredRecoveryStrength: 'conclusive_lookup',
      valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
    });
    const {
      schemaVersion: _schemaVersion,
      feeRate: _feeRate,
      valuation: _valuation,
      ...shared
    } = versionTwo;
    const versionOnePlan = versionTwoPlanFor(versionTwo, {
      envelope: {
        ...shared,
        executionBinding: { bindingId, revision: 1, capabilityDigest },
      },
    });

    expect(() => port.prepare(versionOnePlan, readOnlyAccess)).toThrow(TypeError);
    expect(() => port.submit(versionOnePlan, submissionAccess)).toThrow(TypeError);
    expect(() => port.cancel(versionOnePlan, cancellationAccess)).toThrow(TypeError);
    expect(() => port.lookup(versionOnePlan, readOnlyAccess, actionIdText)).toThrow(TypeError);
    expect(() => port.interpret(versionOnePlan, [])).toThrow(TypeError);
    expect(calls).toStrictEqual([]);
  });
});
