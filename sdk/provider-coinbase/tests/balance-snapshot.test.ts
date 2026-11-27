import {
  BalanceAssetSchema,
  BooksProvenanceSchema,
  ObservationBatchSchema,
} from '@stendar/control/books';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProviderHttpRequest, ProviderHttpTransport } from '@stendar/control/resources';
import { Effect } from 'effect';
import { assert, beforeAll, describe, expect, it } from 'vitest';
import {
  CoinbaseAccountsPageSchema,
  coinbaseBalanceSnapshotBatch,
  type CoinbaseAccountListing,
  type CoinbaseRail,
} from '@stendar/provider-coinbase';
import {
  makeCoinbaseAuthorization,
  makeCoinbaseReadClient,
} from '@stendar/provider-coinbase/assembly';
import { matching } from '../../../tests/matchers.js';

const PORTFOLIO_UUID = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const BINDING_ID = 'con_0123456789abcdef0123456789abcdef';
const OBSERVED_AT = '2026-10-30T18:15:00.000Z';
const FIXTURE_ACCOUNT_ID = `coinbase:fixture:${PORTFOLIO_UUID}`;
const PROVENANCE = { bindingId: BINDING_ID, sourceSequence: null, observedAt: OBSERVED_AT };

interface ListedAccount {
  readonly accountUuid: string;
  readonly currency: string;
  readonly available: string;
  readonly hold: string;
}

const wireAccount = (listed: ListedAccount, portfolioUuid: string) => ({
  uuid: listed.accountUuid,
  currency: listed.currency,
  available_balance: { value: listed.available, currency: listed.currency },
  hold: { value: listed.hold, currency: listed.currency },
  retail_portfolio_id: portfolioUuid,
});

const testAuthorization = makeCoinbaseAuthorization({
  keyName: 'organizations/test-org/apiKeys/test-key',
  signer: () => Effect.succeed(new Uint8Array(64)),
  nowMilliseconds: () => Effect.succeed(1_700_000_000_123),
  nonce: () => '00112233445566778899aabbccddeeff',
});

const accountsPageReply = (input: {
  readonly pages: ReadonlyArray<ReadonlyArray<ListedAccount>>;
  readonly index: number;
  readonly portfolioUuid: string;
}) => {
  const page = input.pages[input.index];
  if (page === undefined) return Effect.die(`no accounts page recorded at ${input.index}`);
  const hasNext = input.index < input.pages.length - 1;
  return Effect.succeed({
    status: 200,
    headers: {},
    body: JSON.stringify({
      accounts: page.map((listed) => wireAccount(listed, input.portfolioUuid.toLowerCase())),
      has_next: hasNext,
      cursor: hasNext ? `cursor-${input.index + 1}` : '',
    }),
  });
};

const listAccounts = (input: {
  readonly pages: ReadonlyArray<ReadonlyArray<ListedAccount>>;
  readonly rail?: CoinbaseRail;
  readonly portfolioUuid?: string;
}): Promise<CoinbaseAccountListing> => {
  const portfolioUuid = input.portfolioUuid ?? PORTFOLIO_UUID;
  let pagesSent = 0;
  const transport: ProviderHttpTransport = {
    send: () =>
      Effect.suspend(() =>
        accountsPageReply({ pages: input.pages, index: pagesSent++, portfolioUuid }),
      ),
  };
  const client = makeCoinbaseReadClient({
    rail: input.rail ?? 'verification_fixture',
    transport,
    authorization: testAuthorization,
  });
  return Effect.runPromise(client.listAccounts({ portfolioUuid }));
};

const fixtureBatch = (listing: CoinbaseAccountListing) =>
  coinbaseBalanceSnapshotBatch({ bindingId: BINDING_ID, listing, observedAt: OBSERVED_AT });

const LISTING_ORIGIN_MESSAGE = 'a Coinbase balance snapshot listing must come from listAccounts';

const fixtureBatchOutcome = (
  listing: CoinbaseAccountListing,
): { readonly batch: unknown; readonly thrown: unknown } => {
  try {
    return { batch: fixtureBatch(listing), thrown: undefined };
  } catch (error) {
    return { batch: undefined, thrown: error };
  }
};

const REJECTED_AS_NOT_FROM_LIST_ACCOUNTS = {
  batch: undefined,
  thrown: new TypeError(LISTING_ORIGIN_MESSAGE),
};

const TWO_ACCOUNT_PAGE: ReadonlyArray<ListedAccount> = [
  {
    accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
    currency: 'BTC',
    available: '0.015',
    hold: '0.001',
  },
  {
    accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
    currency: 'USDC',
    available: '300',
    hold: '0',
  },
];

const OTHER_PORTFOLIO_UUID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

const isListingShaped = (value: unknown): value is CoinbaseAccountListing =>
  value !== null &&
  typeof value === 'object' &&
  'rail' in value &&
  'portfolioUuid' in value &&
  'accounts' in value &&
  Array.isArray(value.accounts);

const withAccounts = <Listing extends CoinbaseAccountListing>(
  listing: Listing,
  accounts: Listing['accounts'],
): Listing => ({ ...listing, accounts });

const acceptsUnlessTypeError = (map: () => unknown): boolean => {
  try {
    map();
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
};

describe('Coinbase balance snapshot batch', () => {
  it('maps BTC, ETH, and USDC accounts on the fixture rail to no books account row, one verification_fixture balance per currency ordered by asset under coinbase:fixture:<uuid>, and one complete-snapshot marker, and the batch parses as an ObservationBatch', async () => {
    const batch = fixtureBatch(
      await listAccounts({
        pages: [
          [
            {
              accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
              currency: 'USDC',
              available: '300',
              hold: '0',
            },
            {
              accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
              currency: 'BTC',
              available: '0.015',
              hold: '0.001',
            },
            {
              accountUuid: 'd4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a',
              currency: 'ETH',
              available: '1.25',
              hold: '0.5',
            },
          ],
        ],
      }),
    );
    expect(batch).toEqual({
      accounts: [],
      instruments: [],
      cash: [],
      holdings: [],
      balances: [
        {
          accountId: FIXTURE_ACCOUNT_ID,
          asset: 'BTC',
          available: '0.015',
          held: '0.001',
          executionPosture: 'verification_fixture',
          provenance: PROVENANCE,
        },
        {
          accountId: FIXTURE_ACCOUNT_ID,
          asset: 'ETH',
          available: '1.25',
          held: '0.5',
          executionPosture: 'verification_fixture',
          provenance: PROVENANCE,
        },
        {
          accountId: FIXTURE_ACCOUNT_ID,
          asset: 'USDC',
          available: '300',
          held: '0',
          executionPosture: 'verification_fixture',
          provenance: PROVENANCE,
        },
      ],
      completeBalanceSnapshots: [
        {
          accountId: FIXTURE_ACCOUNT_ID,
          executionPosture: 'verification_fixture',
          provenance: PROVENANCE,
        },
      ],
    });
    expect(ObservationBatchSchema.parse(batch)).toEqual(batch);
  });

  it('maps two accounts in the same currency to one balance whose available and held amounts are the exact decimal sums, so 0.1 plus 0.2 is 0.3', async () => {
    const batch = fixtureBatch(
      await listAccounts({
        pages: [
          [
            {
              accountUuid: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
              currency: 'USDC',
              available: '0.1',
              hold: '0.000001',
            },
            {
              accountUuid: 'f6a7b8c9-d0e1-4f2a-9b3c-4d5e6f7a8b9c',
              currency: 'USDC',
              available: '0.2',
              hold: '0.7',
            },
          ],
        ],
      }),
    );
    expect(batch.balances).toEqual([
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'USDC',
        available: '0.3',
        held: '0.700001',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
    ]);
    expect(ObservationBatchSchema.parse(batch)).toEqual(batch);
  });

  it('maps an empty account list to no balances and one complete-snapshot marker for the portfolio, the batch that tells books to zero every previously non-zero asset', async () => {
    const batch = fixtureBatch(await listAccounts({ pages: [[]] }));
    expect(batch).toEqual({
      accounts: [],
      instruments: [],
      cash: [],
      holdings: [],
      balances: [],
      completeBalanceSnapshots: [
        {
          accountId: FIXTURE_ACCOUNT_ID,
          executionPosture: 'verification_fixture',
          provenance: PROVENANCE,
        },
      ],
    });
    expect(ObservationBatchSchema.parse(batch)).toEqual(batch);
  });

  it('maps a listAccounts listing that spans two pages to one balance per currency summed across both pages', async () => {
    const batch = fixtureBatch(
      await listAccounts({
        pages: [
          [
            {
              accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
              currency: 'BTC',
              available: '0.015',
              hold: '0.001',
            },
            {
              accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
              currency: 'USDC',
              available: '300',
              hold: '0',
            },
          ],
          [
            {
              accountUuid: 'd4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f7a',
              currency: 'ETH',
              available: '1.25',
              hold: '0.5',
            },
            {
              accountUuid: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
              currency: 'BTC',
              available: '0.005',
              hold: '0',
            },
          ],
        ],
      }),
    );
    expect(batch.balances).toEqual([
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'BTC',
        available: '0.02',
        held: '0.001',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'ETH',
        available: '1.25',
        held: '0.5',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'USDC',
        available: '300',
        held: '0',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
    ]);
    expect(batch.completeBalanceSnapshots).toEqual([
      {
        accountId: FIXTURE_ACCOUNT_ID,
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
    ]);
    expect(ObservationBatchSchema.parse(batch)).toEqual(batch);
  });

  it('keys the balances by the lowercase books account ID when listAccounts records the portfolio UUID in uppercase', async () => {
    const batch = coinbaseBalanceSnapshotBatch({
      bindingId: BINDING_ID,
      listing: await listAccounts({
        rail: 'live_rail',
        portfolioUuid: PORTFOLIO_UUID.toUpperCase(),
        pages: [
          [
            {
              accountUuid: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
              currency: 'BTC',
              available: '0.015',
              hold: '0.001',
            },
          ],
        ],
      }),
      observedAt: OBSERVED_AT,
    });
    const liveAccountId = `coinbase:live:${PORTFOLIO_UUID}`;
    expect(batch.balances).toEqual([
      {
        accountId: liveAccountId,
        asset: 'BTC',
        available: '0.015',
        held: '0.001',
        executionPosture: 'live_rail',
        provenance: PROVENANCE,
      },
    ]);
    expect(batch.completeBalanceSnapshots).toEqual([
      { accountId: liveAccountId, executionPosture: 'live_rail', provenance: PROVENANCE },
    ]);
    expect(ObservationBatchSchema.parse(batch)).toEqual(batch);
  });

  it('maps a listing read on the fixture rail as verification_fixture under coinbase:fixture:<uuid>, even when the call object also names live_rail, because the posture comes from the rail the listing was read on', async () => {
    const call = {
      rail: 'live_rail',
      bindingId: BINDING_ID,
      listing: await listAccounts({ rail: 'verification_fixture', pages: [TWO_ACCOUNT_PAGE] }),
      observedAt: OBSERVED_AT,
    } as const;
    const batch = coinbaseBalanceSnapshotBatch(call);
    expect(batch.balances).toEqual([
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'BTC',
        available: '0.015',
        held: '0.001',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
      {
        accountId: FIXTURE_ACCOUNT_ID,
        asset: 'USDC',
        available: '300',
        held: '0',
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
    ]);
    expect(batch.completeBalanceSnapshots).toEqual([
      {
        accountId: FIXTURE_ACCOUNT_ID,
        executionPosture: 'verification_fixture',
        provenance: PROVENANCE,
      },
    ]);
  });

  it('accepts exactly the currencies that the books balance asset rule accepts in the accounts response schema, the parse every listAccounts listing passes', () => {
    const samples = [
      'X',
      '7',
      'BTC',
      '1INCH',
      'ABCDEFGHIJKLMNOP',
      'ABCDEFGHIJKLMNOPQ',
      'usdc',
      'Usdc',
      '',
      'USD-C',
      'US D',
      'USD.C',
    ];
    const verdicts = samples.map((currency) => {
      return {
        currency,
        books: BalanceAssetSchema.safeParse(currency).success,
        accountsSchema: CoinbaseAccountsPageSchema.safeParse({
          accounts: [
            wireAccount(
              {
                accountUuid: 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f',
                currency,
                available: '1',
                hold: '0',
              },
              PORTFOLIO_UUID,
            ),
          ],
          has_next: false,
        }).success,
      };
    });
    expect(new Set(verdicts.map(({ books }) => books))).toEqual(new Set([true, false]));
    for (const verdict of verdicts) {
      expect(verdict, JSON.stringify(verdict.currency)).toEqual({
        currency: verdict.currency,
        books: verdict.books,
        accountsSchema: verdict.books,
      });
    }
  });

  it('throws TypeError when observedAt is not an ISO timestamp with an offset', async () => {
    const listing = await listAccounts({ pages: [[]] });
    for (const observedAt of ['2026-10-30T18:15:00', '2026-10-30', 'yesterday', '']) {
      expect(
        () => coinbaseBalanceSnapshotBatch({ bindingId: BINDING_ID, listing, observedAt }),
        JSON.stringify(observedAt),
      ).toThrow(TypeError);
    }
  });

  it('accepts exactly the observation times that the books provenance rule accepts', async () => {
    const listing = await listAccounts({ pages: [[]] });
    const samples = [
      '2026-10-30T18:15:00.000Z',
      '2026-10-30T18:15:00Z',
      '2026-10-30T13:15:00-05:00',
      '2026-10-30T18:15:00.123456+00:00',
      '2026-10-30T18:15:00',
      '2026-10-30',
      '2026-13-30T18:15:00Z',
      'yesterday',
      '',
    ];
    const verdicts = samples.map((observedAt) => ({
      observedAt,
      books: BooksProvenanceSchema.safeParse({
        bindingId: BINDING_ID,
        sourceSequence: null,
        observedAt,
      }).success,
      mapping: acceptsUnlessTypeError(() =>
        coinbaseBalanceSnapshotBatch({ bindingId: BINDING_ID, listing, observedAt }),
      ),
    }));
    expect(new Set(verdicts.map(({ books }) => books))).toEqual(new Set([true, false]));
    for (const verdict of verdicts) {
      expect(verdict, JSON.stringify(verdict.observedAt)).toEqual({
        observedAt: verdict.observedAt,
        books: verdict.books,
        mapping: verdict.books,
      });
    }
  });

  it('fails closed with the decimal OUT_OF_RANGE error when a per-currency sum passes the largest canonical decimal, and returns no batch', async () => {
    const listing = await listAccounts({
      pages: [
        [
          {
            accountUuid: 'e5f6a7b8-c9d0-4e1f-8a2b-3c4d5e6f7a8b',
            currency: 'USDC',
            available: '999999999999999999',
            hold: '0',
          },
          {
            accountUuid: 'f6a7b8c9-d0e1-4f2a-9b3c-4d5e6f7a8b9c',
            currency: 'USDC',
            available: '1',
            hold: '0',
          },
        ],
      ],
    });
    expect(() => fixtureBatch(listing)).toThrow(
      matching.objectContaining({ name: 'DecimalContractError', code: 'OUT_OF_RANGE' }),
    );
  });
});

describe('Coinbase balance snapshot batch for a listing that listAccounts did not create', () => {
  it('throws TypeError and returns no batch for a listing-shaped value asserted to be a listing, even when its portfolio and every account would pass the accounts response parse', () => {
    expect(
      fixtureBatchOutcome({
        rail: 'verification_fixture',
        portfolioUuid: PORTFOLIO_UUID,
        accounts: TWO_ACCOUNT_PAGE.map((listed) => ({ ...listed, portfolioUuid: PORTFOLIO_UUID })),
      } as unknown as CoinbaseAccountListing),
    ).toStrictEqual(REJECTED_AS_NOT_FROM_LIST_ACCOUNTS);
  });

  it('throws TypeError and returns no batch for a listAccounts listing copied with Object.assign under another portfolio UUID, so one portfolio cannot be published as the complete snapshot of another', async () => {
    const listing = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    expect(
      fixtureBatchOutcome(Object.assign({}, listing, { portfolioUuid: OTHER_PORTFOLIO_UUID })),
    ).toStrictEqual(REJECTED_AS_NOT_FROM_LIST_ACCOUNTS);
  });

  it('throws TypeError and returns no batch for a listAccounts listing spread through a generic type parameter with only its first account, so a partial listing cannot be published as a complete snapshot', async () => {
    const listing = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    expect(fixtureBatchOutcome(withAccounts(listing, listing.accounts.slice(0, 1)))).toStrictEqual(
      REJECTED_AS_NOT_FROM_LIST_ACCOUNTS,
    );
  });

  it('throws TypeError and returns no batch for a listing-shaped value parsed from JSON', async () => {
    const listing = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    const parsed: unknown = JSON.parse(JSON.stringify(listing));
    assert(isListingShaped(parsed));
    expect(fixtureBatchOutcome(parsed)).toStrictEqual(REJECTED_AS_NOT_FROM_LIST_ACCOUNTS);
  });

  it('throws TypeError and returns no batch for a frozen copy of a listAccounts listing, so freezing a copy does not make it a listing', async () => {
    const listing = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    const copy = Object.assign({}, listing);
    Object.freeze(copy);
    expect(Object.isFrozen(copy)).toBe(true);
    expect(fixtureBatchOutcome(copy)).toStrictEqual(REJECTED_AS_NOT_FROM_LIST_ACCOUNTS);
  });
});

const TWO_ACCOUNT_FIXTURE_BATCH = {
  accounts: [],
  instruments: [],
  cash: [],
  holdings: [],
  balances: [
    {
      accountId: FIXTURE_ACCOUNT_ID,
      asset: 'BTC',
      available: '0.015',
      held: '0.001',
      executionPosture: 'verification_fixture',
      provenance: PROVENANCE,
    },
    {
      accountId: FIXTURE_ACCOUNT_ID,
      asset: 'USDC',
      available: '300',
      held: '0',
      executionPosture: 'verification_fixture',
      provenance: PROVENANCE,
    },
  ],
  completeBalanceSnapshots: [
    {
      accountId: FIXTURE_ACCOUNT_ID,
      executionPosture: 'verification_fixture',
      provenance: PROVENANCE,
    },
  ],
};

describe('Coinbase balance snapshot batch for inputs that change after they are read', () => {
  it('sends every accounts page to the fixture rail and host and maps the listing as verification_fixture under coinbase:fixture:<uuid> when the caller reassigns the read client config rail to live_rail while the read is in flight, because a read client keeps the rail it was built with', async () => {
    const pages = [TWO_ACCOUNT_PAGE.slice(0, 1), TWO_ACCOUNT_PAGE.slice(1)];
    const destinations: ProviderHttpRequest['destination'][] = [];
    const config: Omit<Parameters<typeof makeCoinbaseReadClient>[0], 'rail'> & {
      rail: CoinbaseRail;
    } = {
      rail: 'verification_fixture',
      transport: {
        send: (request) =>
          Effect.suspend(() => {
            const index = destinations.push(request.destination) - 1;
            config.rail = 'live_rail';
            return accountsPageReply({ pages, index, portfolioUuid: PORTFOLIO_UUID });
          }),
      },
      authorization: testAuthorization,
    };
    const listing = await Effect.runPromise(
      makeCoinbaseReadClient(config).listAccounts({ portfolioUuid: PORTFOLIO_UUID }),
    );
    expect(config.rail).toBe('live_rail');
    expect({ destinations, batch: fixtureBatch(listing) }).toEqual({
      destinations: [
        {
          kind: 'connector_rail',
          rail: 'verification_fixture',
          host: 'coinbase.verification.invalid',
        },
        {
          kind: 'connector_rail',
          rail: 'verification_fixture',
          host: 'coinbase.verification.invalid',
        },
      ],
      batch: TWO_ACCOUNT_FIXTURE_BATCH,
    });
  });

  it('maps only the listing that passed the origin check when the input listing getter returns a listAccounts listing on its first read and an Object.assign copy for another live portfolio with no accounts after that, so a copy cannot become an empty complete snapshot of another portfolio', async () => {
    const listed = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    const copy: CoinbaseAccountListing = Object.assign({}, listed, {
      portfolioUuid: OTHER_PORTFOLIO_UUID,
      rail: 'live_rail',
      accounts: [],
    });
    let listingReads = 0;
    const input = {
      bindingId: BINDING_ID,
      get listing(): CoinbaseAccountListing {
        listingReads += 1;
        return listingReads === 1 ? listed : copy;
      },
      observedAt: OBSERVED_AT,
    };
    expect(coinbaseBalanceSnapshotBatch(input)).toEqual(TWO_ACCOUNT_FIXTURE_BATCH);
  });

  it('records the observedAt that passed the offset timestamp check in the batch provenance when the input observedAt getter returns an offset ISO timestamp on its first read and a value without an offset after that', async () => {
    const listing = await listAccounts({ pages: [TWO_ACCOUNT_PAGE] });
    let observedAtReads = 0;
    const input = {
      bindingId: BINDING_ID,
      listing,
      get observedAt(): string {
        observedAtReads += 1;
        return observedAtReads === 1 ? OBSERVED_AT : 'yesterday';
      },
    };
    expect(coinbaseBalanceSnapshotBatch(input)).toEqual(TWO_ACCOUNT_FIXTURE_BATCH);
  });
});

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compileFailDirectory = resolve(packageRoot, 'tests/fixtures/complete-listing-compile-fail');
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorOn = (input: {
  readonly fixture: string;
  readonly lineText: string;
  readonly code: string;
}): string => {
  const line =
    readFileSync(resolve(compileFailDirectory, input.fixture), 'utf8')
      .split('\n')
      .findIndex((text) => text.includes(input.lineText)) + 1;
  expect(line, input.lineText).toBeGreaterThan(0);
  return (
    compilerOutput
      .split('\n')
      .find(
        (output) =>
          output.includes(`${input.fixture}(${line},`) && output.includes(`error ${input.code}:`),
      ) ?? ''
  );
};

const MISSING_LISTING_BRAND =
  /Property 'coinbaseAccountListing' is missing in type '[^']*' but required in type 'CoinbaseAccountListing'/u;

const MISSING_LISTING_BRAND_AND_RAIL =
  /is missing the following properties from type 'CoinbaseAccountListing': rail, coinbaseAccountListing$/u;

describe('Coinbase balance snapshot listing type contract', () => {
  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, 'node_modules/typescript/bin/tsc'),
        '-p',
        resolve(compileFailDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('rejects mapping a listing under a separate portfolio UUID, so a listing of one portfolio cannot become a complete snapshot of another', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'listing-mapped-as-another-portfolio.ts',
        lineText: "portfolioUuid: '9a8b7c6d",
        code: 'TS2353',
      }),
    ).toContain("'portfolioUuid' does not exist in type");
  });

  it('rejects a listing spread under another portfolio UUID, so relabelling a listing cannot make it a complete snapshot of another portfolio', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'listing-mapped-as-another-portfolio.ts',
        lineText: 'listing: { ...listingOfOnePortfolio, portfolioUuid:',
        code: 'TS2741',
      }),
    ).toMatch(MISSING_LISTING_BRAND);
  });

  it('rejects a listing-shaped literal that wraps a plain CoinbaseAccount array, so only a listAccounts listing can reach the mapping', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'plain-account-array.ts',
        lineText: 'listing: {',
        code: 'TS2739',
      }),
    ).toMatch(MISSING_LISTING_BRAND_AND_RAIL);
  });

  it("rejects firstAccountsPage's accounts as the snapshot listing, so a first page alone cannot be published as a complete snapshot", () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'first-page-accounts.ts',
        lineText: 'listing: { portfolioUuid:',
        code: 'TS2739',
      }),
    ).toMatch(MISSING_LISTING_BRAND_AND_RAIL);
  });

  it("rejects a complete listing spread with firstAccountsPage's accounts, so a first page cannot borrow a listing's brand", () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'first-page-accounts.ts',
        lineText: 'listing: { ...completeListing, accounts: firstPage.accounts }',
        code: 'TS2741',
      }),
    ).toMatch(MISSING_LISTING_BRAND);
  });
});
