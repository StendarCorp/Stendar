import type {
  LiveControlFacts,
  LiveControlFactsReader,
} from '@stendar/control/authority/capability-controls';
import { compareDecimal } from '@stendar/control/contracts';
import { ExchangeEnvelopeV2Schema, exchangeWorstCaseNotionalV2 } from './envelope-v2.js';
import { EXCHANGE_EFFECT_TYPE, exchangeInstrumentId } from './envelope.js';

export { exchangeDecisionMaterial } from './decision-material.js';
export { exchangeExecutionPort } from './execution-port.js';
export {
  createExchangeOperations,
  exchangeOperationScopeSources,
  exchangePlanContract,
  exchangeQuoteReadContract,
  plansWithItsPreview,
} from './operations.js';
export type { ExchangeOperationsDependencies } from './operations.js';

const withoutLiveFacts = (plan: Parameters<LiveControlFactsReader>[0]): null => {
  if (plan.executionPosture === 'live_rail') {
    throw new TypeError(`live plan ${plan.id} carries no connection-backed live-control facts`);
  }
  return null;
};

export const makeExchangeLiveControlFacts =
  (input: {
    readonly owningWorkspaceOf: (bindingId: string) => string | null;
  }): LiveControlFactsReader =>
  (plan) => {
    if (plan.effectType !== EXCHANGE_EFFECT_TYPE) return null;
    const parsed = ExchangeEnvelopeV2Schema.safeParse(plan.envelope);
    if (!parsed.success) {
      throw new TypeError(`plan ${plan.id} carries no valid exchange envelope`, {
        cause: parsed.error,
      });
    }
    const envelope = parsed.data;
    const { connectorId } = envelope.executionBinding;
    if (connectorId === null) return withoutLiveFacts(plan);
    if (
      plan.effectFacts.bindingId !== envelope.executionBinding.bindingId ||
      compareDecimal(plan.effectFacts.worstCaseNotional, exchangeWorstCaseNotionalV2(envelope)) !==
        0
    ) {
      throw new TypeError(`plan ${plan.id} effect facts disagree with its envelope`);
    }
    const facts: LiveControlFacts = {
      bindingId: plan.effectFacts.bindingId,
      bindingWorkspaceId: input.owningWorkspaceOf(plan.effectFacts.bindingId),
      connectorId,
      orderType: envelope.orderType,
      instrumentId: exchangeInstrumentId(envelope),
      quoteAsset: envelope.quoteAsset,
      feeAsset: envelope.feeAsset,
      worstCaseNotional: plan.effectFacts.worstCaseNotional,
      requiredRecoveryStrength: envelope.requiredRecoveryStrength,
      valuation: envelope.valuation,
    };
    return facts;
  };
export {
  COINBASE_CAPABILITY_FACTS,
  makeCoinbaseExchangeBinding,
} from './bindings/coinbase-advanced-trade/index.js';
export type {
  CoinbaseBindingClient,
  CoinbaseBindingClientError,
} from './bindings/coinbase-advanced-trade/index.js';
