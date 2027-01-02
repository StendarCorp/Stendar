import { compareDecimal, multiplyDecimal, parseDecimal } from '@stendar/control/contracts';
import { exchangeInstrumentId, type ExchangePreviewV2 } from '@stendar/feature-exchange';
import {
  exchangePlanContract,
  exchangeQuoteReadContract,
  plansWithItsPreview,
} from '@stendar/feature-exchange/assembly';
import { clientOperation } from '../operation.js';
import { sameValue } from './comparisons.js';

interface Planned {
  readonly preview: ExchangePreviewV2;
}

interface Pair {
  readonly baseAsset: string;
  readonly quoteAsset: string;
}

interface Reference {
  readonly control?: { readonly kind: string; readonly bindingId?: string } | undefined;
}

const plansPair = (_asset: string, { preview }: Planned, pair: Pair): boolean =>
  preview.instrumentId === exchangeInstrumentId(pair);

const quotesPair = (
  _asset: string,
  { instrumentId }: { readonly instrumentId: string },
  pair: Pair,
): boolean => instrumentId === exchangeInstrumentId(pair);

const boundedByCaller = (price: string | undefined, { preview }: Planned): boolean =>
  price === undefined || (preview.priceBoundSetBy === 'caller' && preview.priceBound === price);

const costsAtMost = (amount: string, { quantity, priceBound }: ExchangePreviewV2): boolean =>
  compareDecimal(multiplyDecimal(quantity, priceBound, 'ceiling'), parseDecimal(amount)) <= 0;

const refersTo = (bindingId: string, references: readonly Reference[]): boolean =>
  references.every(
    ({ control }) => control?.bindingId === undefined || control.bindingId === bindingId,
  );

export const exchangeOperations = {
  plan: clientOperation(exchangePlanContract, {
    planned: {
      asked: {
        accountId: 'not-repeated',
        bindingId: (bindingId, { preview, readiness }) =>
          preview.bindingId === bindingId &&
          refersTo(bindingId, [...preview.readiness, ...readiness]),
        baseAsset: plansPair,
        quoteAsset: plansPair,
        side: (side, { preview }) => preview.side === side,
        orderType: (orderType, { preview }, asked) =>
          preview.orderType === orderType &&
          (orderType === 'limit' || 'worstPrice' in asked || preview.priceBoundSetBy === 'stendar'),
        limitPrice: boundedByCaller,
        worstPrice: boundedByCaller,
        quantity: (quantity, { preview }) =>
          quantity === undefined || preview.quantity === quantity,
        quoteNotional: (amount, { preview }) =>
          preview.display.requestedQuoteNotional === (amount ?? null) &&
          (amount === undefined || costsAtMost(amount, preview)),
        completion: (completion, { preview }) =>
          sameValue(
            preview.completion,
            completion ?? { kind: 'exact', quantity: preview.quantity },
          ),
        executionPosture: (posture, { preview }) => preview.executionPosture === posture,
        timeInForce: 'not-repeated',
        validityMilliseconds: 'counts-from-the-daemon-clock',
      },
      itself: plansWithItsPreview,
    },
    blocked: {
      asked: {
        accountId: 'not-repeated',
        bindingId: (bindingId, { blocker, readiness }) =>
          refersTo(bindingId, [blocker, ...(readiness ?? [])]),
        baseAsset: 'not-repeated',
        quoteAsset: 'not-repeated',
        side: 'not-repeated',
        orderType: 'not-repeated',
        limitPrice: 'not-repeated',
        worstPrice: 'not-repeated',
        quantity: 'not-repeated',
        quoteNotional: 'not-repeated',
        completion: 'not-repeated',
        executionPosture: 'not-repeated',
        timeInForce: 'not-repeated',
        validityMilliseconds: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
    clock_uncertain: 'names-no-subject',
  }),
  readQuote: clientOperation(exchangeQuoteReadContract, {
    quote: {
      asked: {
        bindingId: 'not-repeated',
        accountId: 'not-repeated',
        baseAsset: quotesPair,
        quoteAsset: quotesPair,
      },
      itself: 'states-no-fact-twice',
    },
    blocked: {
      asked: {
        bindingId: (bindingId, { blocker }) => refersTo(bindingId, [blocker]),
        accountId: 'not-repeated',
        baseAsset: 'not-repeated',
        quoteAsset: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
  }),
} as const;
