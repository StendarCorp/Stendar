import {
  ExecutionUncertain,
  ProviderEvidenceSchema,
  type EffectExecutionPort,
  type LookupMismatchField,
  type LookupResult,
  type LookupResultV2,
  type PreparationResult,
  type ProviderEvidence,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  addDecimal,
  canonicalJsonStringify,
  compareDecimal,
  maxDecimal,
  type Decimal,
  type ExecutionPosture,
} from '@stendar/control/contracts';
import { Effect } from 'effect';
import {
  exchangeOrderRequestV2,
  parseExchangeEvidence,
  type ExchangeExecutionBinding,
  type ExchangeLookupResultV2,
  type ExchangeQuote,
} from './binding.js';
import {
  ExchangeEnvelopeV2Schema,
  exchangeEffectFactsV2,
  exchangeEnvelopeNotionalBound,
  exchangeNotionalBound,
  exchangeRateFeeBound,
  exchangeWorstCaseNotionalV2,
  type ExchangeEnvelopeV2,
} from './envelope-v2.js';
import { EXCHANGE_EFFECT_TYPE, exchangeInstrumentId, exchangePriceBound } from './envelope.js';
import { interpretExchangeEvidence } from './interpretation.js';

const ready: PreparationResult = { kind: 'ready' };
const stale: PreparationResult = { kind: 'stale', cause: 'plan_out_of_envelope' };
const unavailable: PreparationResult & LookupResult = { kind: 'unavailable' };

const exchangeEnvelopeOf = (plan: StoredPlan): ExchangeEnvelopeV2 => {
  if (plan.effectType !== EXCHANGE_EFFECT_TYPE) {
    throw new TypeError('the exchange execution port received a plan of another effect type');
  }
  const parsed = ExchangeEnvelopeV2Schema.safeParse(plan.envelope);
  if (!parsed.success) {
    throw new TypeError(
      'the exchange execution port received a plan without an exchange envelope',
      {
        cause: parsed.error,
      },
    );
  }
  return parsed.data;
};

const envelopeMatchesAuthorizedFacts = (envelope: ExchangeEnvelopeV2, plan: StoredPlan): boolean =>
  canonicalJsonStringify(exchangeEffectFactsV2(envelope)) ===
  canonicalJsonStringify(plan.effectFacts);

const bindingCanRefreshFeeConnector = (
  envelope: ExchangeEnvelopeV2,
  binding: ExchangeExecutionBinding,
): boolean =>
  binding.planningContext !== undefined || envelope.executionBinding.connectorId === null;

const boundToBinding = (envelope: ExchangeEnvelopeV2, binding: ExchangeExecutionBinding): boolean =>
  envelope.executionBinding.bindingId === binding.bindingId &&
  envelope.executionBinding.revision === binding.revision &&
  envelope.executionBinding.capabilityDigest === binding.capabilityDigest &&
  envelope.executionPosture === binding.executionPosture &&
  bindingCanRefreshFeeConnector(envelope, binding);

const authorizedEnvelope = (plan: StoredPlan): ExchangeEnvelopeV2 => {
  const envelope = exchangeEnvelopeOf(plan);
  if (!envelopeMatchesAuthorizedFacts(envelope, plan)) {
    throw new TypeError(
      'the exchange execution port received an envelope that does not match the plan effect facts',
    );
  }
  return envelope;
};

const quoteWithinPriceBound = (envelope: ExchangeEnvelopeV2, quote: ExchangeQuote): boolean => {
  if (envelope.orderType === 'limit') return true;
  return envelope.side === 'buy'
    ? compareDecimal(quote.ask, envelope.worstPrice) <= 0
    : compareDecimal(quote.bid, envelope.worstPrice) >= 0;
};

const preparationNotional = (envelope: ExchangeEnvelopeV2, quote: ExchangeQuote): Decimal =>
  envelope.side === 'buy'
    ? exchangeEnvelopeNotionalBound(envelope)
    : exchangeNotionalBound(envelope.quantity, maxDecimal(exchangePriceBound(envelope), quote.bid));

const withinPlannedBounds = ({
  envelope,
  notional,
  fee,
}: {
  readonly envelope: ExchangeEnvelopeV2;
  readonly notional: Decimal;
  readonly fee: Decimal;
}): PreparationResult =>
  compareDecimal(fee, envelope.feeBound) === 1 ||
  compareDecimal(addDecimal(notional, fee), exchangeWorstCaseNotionalV2(envelope)) === 1
    ? stale
    : ready;

const preparationAfterFeeRefresh = ({
  envelope,
  binding,
  access,
  instrumentId,
  notional,
}: {
  readonly envelope: ExchangeEnvelopeV2;
  readonly binding: ExchangeExecutionBinding;
  readonly access: ReadOnlyAccess;
  readonly instrumentId: string;
  readonly notional: Decimal;
}): Effect.Effect<PreparationResult> => {
  const planningContext = binding.planningContext?.bind(binding);
  if (envelope.feeRate === null || planningContext === undefined) {
    if (envelope.side === 'buy') return Effect.succeed(ready);
    const fee =
      envelope.feeRate === null
        ? envelope.feeBound
        : exchangeRateFeeBound(notional, envelope.feeRate);
    return Effect.succeed(withinPlannedBounds({ envelope, notional, fee }));
  }
  return Effect.map(planningContext(access, { instrumentId }), (context) => {
    if (context === null) return unavailable;
    if (context.connectorId !== envelope.executionBinding.connectorId) return stale;
    return withinPlannedBounds({
      envelope,
      notional,
      fee: exchangeRateFeeBound(notional, context.feeRate),
    });
  });
};

const exchangeEvidenceFault = (item: ProviderEvidence): 'evidence_invalid' | null => {
  try {
    parseExchangeEvidence(item);
    return null;
  } catch (error) {
    if (error instanceof TypeError) return 'evidence_invalid';
    throw error;
  }
};

const evidenceFault = (
  evidence: readonly ProviderEvidence[],
  posture: ExecutionPosture,
): 'evidence_invalid' | 'posture_mismatch' | null => {
  for (const item of evidence) {
    const parsed = ProviderEvidenceSchema.safeParse(item);
    if (!parsed.success) return 'evidence_invalid';
    const fault = exchangeEvidenceFault(parsed.data);
    if (fault !== null) return fault;
    if (item.executionPosture !== posture) return 'posture_mismatch';
  }
  return null;
};

const fencedEvidence =
  (plan: StoredPlan) =>
  (
    evidence: readonly ProviderEvidence[],
  ): Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain> => {
    const fault = evidenceFault(evidence, plan.executionPosture);
    return fault === null
      ? Effect.succeed(evidence)
      : Effect.fail(new ExecutionUncertain({ reason: fault }));
  };

type FoundOrder = NonNullable<Extract<ExchangeLookupResultV2, { kind: 'found' }>['order']>;

const firstOrderMismatch = (
  order: FoundOrder,
  envelope: ExchangeEnvelopeV2,
  correlationId: string,
): LookupMismatchField | null => {
  if (order.clientOrderId !== correlationId) return 'client_order_id';
  if (order.instrumentId !== exchangeInstrumentId(envelope)) return 'product';
  if (order.side !== envelope.side) return 'side';
  if (order.baseSize !== envelope.quantity) return 'size';
  return null;
};

const lookedUpResult = (
  plan: StoredPlan,
  envelope: ExchangeEnvelopeV2,
  correlationId: string,
  result: ExchangeLookupResultV2,
): LookupResultV2 => {
  switch (result.kind) {
    case 'found': {
      const field =
        result.order === undefined
          ? null
          : firstOrderMismatch(result.order, envelope, correlationId);
      if (field !== null) return { kind: 'mismatch', field };
      return evidenceFault(result.evidence, plan.executionPosture) === null
        ? { kind: 'found', evidence: result.evidence }
        : unavailable;
    }
    case 'not_found':
      return { kind: 'not_found', acceptanceClosed: result.acceptanceClosed };
    case 'unavailable':
      return unavailable;
    case 'mismatch':
      return { kind: 'mismatch', field: result.field };
  }
};

const requestMembers = (
  binding: ExchangeExecutionBinding,
): Pick<EffectExecutionPort, 'lookupWithRequest' | 'cancelWithRequest'> => {
  const lookupWithRequest = binding.lookupWithRequest?.bind(binding);
  const cancelWithRequest = binding.cancelWithRequest?.bind(binding);
  return {
    ...(lookupWithRequest === undefined
      ? {}
      : {
          lookupWithRequest: (plan: StoredPlan, access, request) => {
            const envelope = authorizedEnvelope(plan);
            const instrumentId = exchangeInstrumentId(envelope);
            return Effect.map(
              lookupWithRequest(access, {
                correlationId: request.correlationId,
                providerOrderRef: request.providerOrderRef,
                attemptRecordedAt: request.attemptRecordedAt,
                referenceSource: request.referenceSource,
                instrumentId,
              }),
              (result) => lookedUpResult(plan, envelope, request.correlationId, result),
            );
          },
        }),
    ...(cancelWithRequest === undefined
      ? {}
      : {
          cancelWithRequest: (plan: StoredPlan, access, request) => {
            const instrumentId = exchangeInstrumentId(authorizedEnvelope(plan));
            return Effect.flatMap(
              cancelWithRequest(access, {
                orderCorrelationId: access.actionId,
                providerOrderRef: request.providerOrderRef,
                attemptRecordedAt: request.attemptRecordedAt,
                instrumentId,
              }),
              fencedEvidence(plan),
            );
          },
        }),
  };
};

export const exchangeExecutionPort = (binding: ExchangeExecutionBinding): EffectExecutionPort => ({
  effectType: EXCHANGE_EFFECT_TYPE,
  bindingId: binding.bindingId,
  prepare: (plan, access) => {
    const envelope = exchangeEnvelopeOf(plan);
    if (!envelopeMatchesAuthorizedFacts(envelope, plan) || !boundToBinding(envelope, binding)) {
      return Effect.succeed(stale);
    }
    const instrumentId = exchangeInstrumentId(envelope);
    return Effect.flatMap(
      binding.quote(access, { accountId: envelope.accountId, instrumentId }),
      (read) => {
        if (read.kind !== 'quote' || read.quote.instrumentId !== instrumentId)
          return Effect.succeed(unavailable);
        const quote = read.quote;
        if (!quoteWithinPriceBound(envelope, quote)) return Effect.succeed(stale);
        return preparationAfterFeeRefresh({
          envelope,
          binding,
          access,
          instrumentId,
          notional: preparationNotional(envelope, quote),
        });
      },
    );
  },
  submit: (plan, access) =>
    Effect.flatMap(
      binding.submit(access, exchangeOrderRequestV2(authorizedEnvelope(plan))),
      fencedEvidence(plan),
    ),
  cancel: (plan, access) => {
    authorizedEnvelope(plan);
    return Effect.flatMap(
      binding.cancel(access, { orderCorrelationId: access.actionId }),
      fencedEvidence(plan),
    );
  },
  lookup: (plan, access, correlationId) => {
    authorizedEnvelope(plan);
    return Effect.map(binding.lookup(access, correlationId), (result): LookupResult => {
      switch (result.kind) {
        case 'found':
          return evidenceFault(result.evidence, plan.executionPosture) === null
            ? { kind: 'found', evidence: result.evidence }
            : unavailable;
        case 'not_found':
          return { kind: 'not_found', acceptanceClosed: result.acceptanceClosed };
        case 'unavailable':
          return unavailable;
      }
    });
  },
  ...requestMembers(binding),
  observe: (access) => binding.observe(access),
  interpret: (plan, evidence) =>
    interpretExchangeEvidence({
      plan,
      envelope: authorizedEnvelope(plan),
      evidence,
      facts: {
        ordering: binding.capabilityFacts.ordering,
        maximumFillsPerOrder: binding.capabilityFacts.maximumFillsPerOrder,
      },
    }),
});
