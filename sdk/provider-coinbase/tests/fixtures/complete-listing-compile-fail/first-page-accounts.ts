import {
  coinbaseBalanceSnapshotBatch,
  type CoinbaseAccountListing,
  type CoinbaseAccountsPage,
} from '@stendar/provider-coinbase';

declare const firstPage: CoinbaseAccountsPage;
declare const completeListing: CoinbaseAccountListing;

coinbaseBalanceSnapshotBatch({
  bindingId: 'con_0123456789abcdef0123456789abcdef',
  listing: { portfolioUuid: '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b', accounts: firstPage.accounts },
  observedAt: '2026-10-30T18:15:00.000Z',
});

coinbaseBalanceSnapshotBatch({
  bindingId: 'con_0123456789abcdef0123456789abcdef',
  listing: { ...completeListing, accounts: firstPage.accounts },
  observedAt: '2026-10-30T18:15:00.000Z',
});
