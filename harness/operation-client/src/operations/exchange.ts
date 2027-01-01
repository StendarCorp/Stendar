import { exchangeInstrumentId } from '@stendar/feature-exchange';
import {
  exchangePlanContract,
  exchangeQuoteReadContract,
} from '@stendar/feature-exchange/assembly';
import { clientOperation } from '../operation.js';
import { sameValue } from './comparisons.js';

export const exchangeOperations = {
  plan: clientOperation(exchangePlanContract, {
    planned: (asked, { preview }) =>
      preview.bindingId === asked.bindingId &&
      preview.instrumentId === exchangeInstrumentId(asked) &&
      preview.side === asked.side &&
      preview.orderType === asked.orderType &&
      preview.executionPosture === asked.executionPosture &&
      (!('quantity' in asked) || preview.quantity === asked.quantity) &&
      sameValue(
        preview.completion,
        asked.completion ?? { kind: 'exact', quantity: preview.quantity },
      ),
    blocked: 'names-no-subject',
    clock_uncertain: 'names-no-subject',
  }),
  readQuote: clientOperation(exchangeQuoteReadContract, {
    quote: (asked, { instrumentId }) => instrumentId === exchangeInstrumentId(asked),
    blocked: 'names-no-subject',
  }),
} as const;
