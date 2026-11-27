import {
  coinbaseBalanceSnapshotBatch,
  type CoinbaseAccountListing,
} from '@stendar/provider-coinbase';

declare const listingOfOnePortfolio: CoinbaseAccountListing;

coinbaseBalanceSnapshotBatch({
  bindingId: 'con_0123456789abcdef0123456789abcdef',
  portfolioUuid: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
  listing: listingOfOnePortfolio,
  observedAt: '2026-10-30T18:15:00.000Z',
});

coinbaseBalanceSnapshotBatch({
  bindingId: 'con_0123456789abcdef0123456789abcdef',
  listing: { ...listingOfOnePortfolio, portfolioUuid: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' },
  observedAt: '2026-10-30T18:15:00.000Z',
});
