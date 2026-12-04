import { describe, expect, it } from 'vitest';
import {
  COINBASE_PAGERS,
  coinbaseAccountsRequest,
  coinbaseFillsRequest,
  coinbaseOrderSearchRequest,
  type CoinbaseBrokerageGetRequest,
  type CoinbasePagerName,
} from '@stendar/provider-coinbase';

const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const ORDER_ID = 'd4e5f6a7-b8c9-4d0e-8f1a-2b3c4d5e6f70';

const firstPage: Record<CoinbasePagerName, CoinbaseBrokerageGetRequest> = {
  accounts: coinbaseAccountsRequest({ portfolioUuid: PORTFOLIO_UUID, cursor: null }),
  orderSearch: coinbaseOrderSearchRequest({
    productId: 'BTC-USD',
    startMilliseconds: 1_700_000_000_000,
    endMilliseconds: 1_700_000_060_000,
    cursor: null,
  }),
  fills: coinbaseFillsRequest({ orderId: ORDER_ID, cursor: null }),
};

const pageSizesAsked = (request: CoinbaseBrokerageGetRequest): readonly string[] =>
  request.query.filter(([name]) => name === 'limit').map(([, value]) => value);

const pagerNames = Object.keys(COINBASE_PAGERS) as readonly CoinbasePagerName[];

describe('Coinbase cursor pagers', () => {
  it.each(pagerNames)(
    'pins one explicit page size on the %s request and reads enough pages for the record cap to refuse first',
    (pager) => {
      const bound = COINBASE_PAGERS[pager];
      expect(pageSizesAsked(firstPage[pager])).toEqual([String(bound.pageSize)]);
      expect(bound.maximumPages * bound.pageSize).toBeGreaterThan(bound.maximumRecords);
    },
  );

  it('keeps the same pinned page size on a later page as on the first', () => {
    const later: Record<CoinbasePagerName, CoinbaseBrokerageGetRequest> = {
      accounts: coinbaseAccountsRequest({ portfolioUuid: PORTFOLIO_UUID, cursor: 'next' }),
      orderSearch: coinbaseOrderSearchRequest({
        productId: 'BTC-USD',
        startMilliseconds: 1_700_000_000_000,
        endMilliseconds: 1_700_000_060_000,
        cursor: 'next',
      }),
      fills: coinbaseFillsRequest({ orderId: ORDER_ID, cursor: 'next' }),
    };
    for (const pager of pagerNames) {
      expect(pageSizesAsked(later[pager]), pager).toEqual(pageSizesAsked(firstPage[pager]));
    }
  });
});
