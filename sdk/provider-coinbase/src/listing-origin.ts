import type { CoinbaseAccount, CoinbaseAccountListing, CoinbaseRail } from './index.js';

const listedByReadClient = new WeakSet<object>();

export const recordReadClientListing = (input: {
  readonly rail: CoinbaseRail;
  readonly portfolioUuid: string;
  readonly accounts: ReadonlyArray<CoinbaseAccount>;
}): CoinbaseAccountListing => {
  const listing = Object.freeze({
    rail: input.rail,
    portfolioUuid: input.portfolioUuid,
    accounts: Object.freeze(input.accounts.map((account) => Object.freeze({ ...account }))),
  });
  listedByReadClient.add(listing);
  if (!isListedByReadClient(listing)) {
    throw new TypeError('the account listing was not recorded as read');
  }
  return listing;
};

export function isListedByReadClient(listing: object): listing is CoinbaseAccountListing {
  return listedByReadClient.has(listing);
}
