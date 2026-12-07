import {
  DecisionMaterialSchema,
  type DecisionMaterial,
  type DecisionMaterialBuilder,
} from '@stendar/control/authority/proposals';
import { CONTROL_CURRENCY } from '@stendar/control/contracts';
import { z } from 'zod';
import {
  ExchangeEnvelopeV2Schema,
  exchangeWorstCaseNotionalV2,
  type ExchangeEnvelopeV2,
} from './envelope-v2.js';
import {
  ExchangePriceBoundSourceSchema,
  STABLECOIN_PARITY_TURN_OFF_COMMAND,
  exchangePriceBoundSourceText,
} from './planning-v2.js';
import { EXCHANGE_EFFECT_TYPE, exchangeInstrumentId, exchangePriceBound } from './envelope.js';

const sideTitle: Readonly<Record<ExchangeEnvelopeV2['side'], string>> = {
  buy: 'Buy',
  sell: 'Sell',
};

const priceBoundLabel: Readonly<Record<ExchangeEnvelopeV2['orderType'], string>> = {
  limit: 'Limit price',
  market: 'Worst price',
};

const approvalConsequences =
  'Approving once lets local-runtime submit this exact order before the approval expires. Worst-case notional is reserved before submission. Nothing is submitted if the plan expires, policy denies it, or an emergency stop applies.';

const verificationVenueConsequence =
  ' This plan uses the verification venue. Its results are not live or paper evidence.';

const parityDisclosure = `Stendar values USDC at one US dollar for this order. Turn this off with ${STABLECOIN_PARITY_TURN_OFF_COMMAND}.`;

type MaterialLine = DecisionMaterial['lines'][number];

const PreviewPriceBoundSourceSchema = z.object({
  priceBoundSource: ExchangePriceBoundSourceSchema.optional(),
});

const priceBoundSourceLines = (envelope: ExchangeEnvelopeV2, preview: unknown): MaterialLine[] => {
  const { priceBoundSource } = PreviewPriceBoundSourceSchema.parse(preview);
  const value =
    priceBoundSource === undefined
      ? null
      : exchangePriceBoundSourceText({
          side: envelope.side,
          quoteAsset: envelope.quoteAsset,
          source: priceBoundSource,
        });
  return value === null ? [] : [{ label: 'Worst price set by', value, disclosureClass: 'terms' }];
};

const usesParity = (envelope: ExchangeEnvelopeV2): boolean =>
  envelope.valuation.quote.kind === 'stablecoin_parity' ||
  envelope.valuation.fee.kind === 'stablecoin_parity';

const valuationLines = (envelope: ExchangeEnvelopeV2): MaterialLine[] => [
  ...(envelope.feeRate === null
    ? []
    : [{ label: 'Fee rate', value: envelope.feeRate, disclosureClass: 'terms' as const }]),
  {
    label: 'Valuation',
    value: `quote ${envelope.valuation.quote.kind}, fee ${envelope.valuation.fee.kind}`,
    disclosureClass: 'terms',
  },
  ...(usesParity(envelope)
    ? [{ label: 'USDC valuation', value: parityDisclosure, disclosureClass: 'terms' as const }]
    : []),
];

const completionValue = (completion: ExchangeEnvelopeV2['completion']): string => {
  switch (completion.kind) {
    case 'exact':
      return `exactly ${completion.quantity}`;
    case 'minimum':
      return `at least ${completion.minimumQuantity}`;
  }
};

export const exchangeDecisionMaterial: DecisionMaterialBuilder = (source): DecisionMaterial => {
  if (source.effectType !== EXCHANGE_EFFECT_TYPE) {
    throw new TypeError('exchange decision material requires an exchange effect');
  }
  const envelope = ExchangeEnvelopeV2Schema.parse(source.envelope);
  const instrumentId = exchangeInstrumentId(envelope);
  const postureConsequences =
    envelope.executionPosture === 'verification_fixture'
      ? `${approvalConsequences}${verificationVenueConsequence}`
      : approvalConsequences;
  return DecisionMaterialSchema.parse({
    revision: 'decision-material.v1',
    effectType: EXCHANGE_EFFECT_TYPE,
    title: `${sideTitle[envelope.side]} ${envelope.quantity} ${instrumentId}`,
    lines: [
      { label: 'Account', value: envelope.accountId, disclosureClass: 'identifier' },
      { label: 'Instrument', value: instrumentId, disclosureClass: 'terms' },
      { label: 'Side', value: envelope.side, disclosureClass: 'terms' },
      { label: 'Quantity', value: envelope.quantity, disclosureClass: 'terms' },
      { label: 'Order type', value: envelope.orderType, disclosureClass: 'terms' },
      {
        label: priceBoundLabel[envelope.orderType],
        value: `${exchangePriceBound(envelope)} ${envelope.quoteAsset}`,
        disclosureClass: 'terms',
      },
      ...priceBoundSourceLines(envelope, source.preview),
      { label: 'Time in force', value: envelope.timeInForce, disclosureClass: 'terms' },
      {
        label: 'Completion',
        value: completionValue(envelope.completion),
        disclosureClass: 'terms',
      },
      {
        label: 'Fee bound',
        value: `${envelope.feeBound} ${envelope.feeAsset}`,
        disclosureClass: 'terms',
      },
      ...valuationLines(envelope),
      {
        label: 'Worst-case notional',
        value: `${exchangeWorstCaseNotionalV2(envelope)} ${CONTROL_CURRENCY}`,
        disclosureClass: 'terms',
      },
      {
        label: 'Execution binding',
        value: `${envelope.executionBinding.bindingId} revision ${envelope.executionBinding.revision}`,
        disclosureClass: 'identifier',
      },
      { label: 'Execution posture', value: envelope.executionPosture, disclosureClass: 'terms' },
      { label: 'Plan valid until', value: envelope.validUntil, disclosureClass: 'terms' },
    ],
    consequences: usesParity(envelope)
      ? `${postureConsequences} ${parityDisclosure}`
      : postureConsequences,
    feeExplanation: `Fees follow the execution binding's fee schedule and are at most ${envelope.feeBound} ${envelope.feeAsset} for this order. Each fee is recorded once as an incurred cost linked to its fill.`,
    expiresAt: source.validUntil,
  });
};
