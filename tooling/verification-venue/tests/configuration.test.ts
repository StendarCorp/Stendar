import { createHash } from 'node:crypto';
import { ExchangeCapabilityFactsSchema, exchangeCapabilityDigest } from '@stendar/feature-exchange';
import {
  VerificationVenueConfigurationSchema,
  venueCapabilityFacts,
  verificationVenueConfigurationDigest,
} from '@stendar/verification-venue';
import { describe, expect, it } from 'vitest';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const venueAccount = {
  accountId: 'venue-account-1',
  cash: [{ asset: 'USD', amount: '1000' }],
  holdings: [{ asset: 'VTK', quantity: '5' }],
};

const venueInstrument = { baseAsset: 'VTK', quoteAsset: 'USD', bid: '0.99', ask: '1.01' };

const minimalConfiguration = {
  revision: 'verification-venue-config.v1',
  accounts: [venueAccount],
  instruments: [venueInstrument],
  feePerFill: '0.05',
  maximumFillsPerOrder: 4,
};

const minimalConfigurationCanonicalJson =
  '{"accounts":[{"accountId":"venue-account-1","cash":[{"amount":"1000","asset":"USD"}],' +
  '"holdings":[{"asset":"VTK","quantity":"5"}]}],"bindingId":"verification-venue",' +
  '"bindingRevision":1,"deduplicationWindowMilliseconds":600000,"faults":[],' +
  '"feePerFill":"0.05",' +
  '"instruments":[{"ask":"1.01","baseAsset":"VTK","bid":"0.99","quoteAsset":"USD"}],' +
  '"maximumFillsPerOrder":4,"revision":"verification-venue-config.v1"}';

const accountNumbered = (index: number) => ({
  accountId: `venue-account-${index}`,
  cash: [],
  holdings: [],
});

const instrumentNumbered = (index: number) => ({
  ...venueInstrument,
  baseAsset: `T${index.toString().padStart(2, '0')}`,
});

const parse = (configuration: unknown) => VerificationVenueConfigurationSchema.parse(configuration);

describe('verification venue configuration', () => {
  it('parses omitted binding identity, binding revision, and deduplication window to their declared defaults', () => {
    const configuration = parse(minimalConfiguration);

    expect(configuration.bindingId).toBe('verification-venue');
    expect(configuration.bindingRevision).toBe(1);
    expect(configuration.deduplicationWindowMilliseconds).toBe(600_000);
  });

  it.each([
    ['an unknown top-level field', { ...minimalConfiguration, scenario: [] }, []],
    [
      'an unknown account field',
      { ...minimalConfiguration, accounts: [{ ...venueAccount, nickname: 'main' }] },
      ['accounts', 0],
    ],
    [
      'an unknown instrument field',
      { ...minimalConfiguration, instruments: [{ ...venueInstrument, spread: '0.02' }] },
      ['instruments', 0],
    ],
    [
      'a quote asset other than USD',
      { ...minimalConfiguration, instruments: [{ ...venueInstrument, quoteAsset: 'EUR' }] },
      ['instruments', 0, 'quoteAsset'],
    ],
    [
      'a bid above the ask',
      { ...minimalConfiguration, instruments: [{ ...venueInstrument, bid: '1.02' }] },
      ['instruments', 0, 'bid'],
    ],
    [
      'a duplicate instrument',
      {
        ...minimalConfiguration,
        instruments: [venueInstrument, { ...venueInstrument, bid: '0.5' }],
      },
      ['instruments'],
    ],
    [
      'a zero bid',
      { ...minimalConfiguration, instruments: [{ ...venueInstrument, bid: '0' }] },
      ['instruments', 0, 'bid'],
    ],
    [
      'a duplicate cash asset within one account',
      {
        ...minimalConfiguration,
        accounts: [
          {
            ...venueAccount,
            cash: [
              { asset: 'USD', amount: '1' },
              { asset: 'USD', amount: '2' },
            ],
          },
        ],
      },
      ['accounts', 0, 'cash'],
    ],
    [
      'a duplicate holding asset within one account',
      {
        ...minimalConfiguration,
        accounts: [
          {
            ...venueAccount,
            holdings: [
              { asset: 'VTK', quantity: '1' },
              { asset: 'VTK', quantity: '2' },
            ],
          },
        ],
      },
      ['accounts', 0, 'holdings'],
    ],
    [
      'a duplicate account ID',
      { ...minimalConfiguration, accounts: [venueAccount, venueAccount] },
      ['accounts'],
    ],
    [
      'a negative cash amount',
      {
        ...minimalConfiguration,
        accounts: [{ ...venueAccount, cash: [{ asset: 'USD', amount: '-1' }] }],
      },
      ['accounts', 0, 'cash', 0, 'amount'],
    ],
    [
      'a noncanonical holding quantity',
      {
        ...minimalConfiguration,
        accounts: [{ ...venueAccount, holdings: [{ asset: 'VTK', quantity: '5.0' }] }],
      },
      ['accounts', 0, 'holdings', 0, 'quantity'],
    ],
    [
      'another configuration revision',
      { ...minimalConfiguration, revision: 'verification-venue-config.v2' },
      ['revision'],
    ],
    [
      'a binding ID outside the declared pattern',
      { ...minimalConfiguration, bindingId: 'Verification_Venue' },
      ['bindingId'],
    ],
    [
      'a zero binding revision',
      { ...minimalConfiguration, bindingRevision: 0 },
      ['bindingRevision'],
    ],
    [
      'a fractional deduplication window',
      { ...minimalConfiguration, deduplicationWindowMilliseconds: 1.5 },
      ['deduplicationWindowMilliseconds'],
    ],
    ['no accounts', { ...minimalConfiguration, accounts: [] }, ['accounts']],
    [
      'nine accounts',
      {
        ...minimalConfiguration,
        accounts: Array.from({ length: 9 }, (_, i) => accountNumbered(i)),
      },
      ['accounts'],
    ],
    ['no instruments', { ...minimalConfiguration, instruments: [] }, ['instruments']],
    [
      'thirty-three instruments',
      {
        ...minimalConfiguration,
        instruments: Array.from({ length: 33 }, (_, i) => instrumentNumbered(i)),
      },
      ['instruments'],
    ],
    ['a negative fee per fill', { ...minimalConfiguration, feePerFill: '-0.01' }, ['feePerFill']],
    [
      'zero fills per order',
      { ...minimalConfiguration, maximumFillsPerOrder: 0 },
      ['maximumFillsPerOrder'],
    ],
    [
      'seventeen fills per order',
      { ...minimalConfiguration, maximumFillsPerOrder: 17 },
      ['maximumFillsPerOrder'],
    ],
  ])('rejects a configuration with %s at its declared path', (_case, configuration, path) => {
    const result = VerificationVenueConfigurationSchema.safeParse(configuration);

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(path);
  });

  it('accepts the declared boundaries: a bid equal to the ask, eight accounts, thirty-two instruments, sixteen fills per order, and a zero fee', () => {
    const result = VerificationVenueConfigurationSchema.safeParse({
      ...minimalConfiguration,
      accounts: Array.from({ length: 8 }, (_, i) => accountNumbered(i)),
      instruments: Array.from({ length: 32 }, (_, i) => ({
        ...instrumentNumbered(i),
        bid: '1',
        ask: '1',
      })),
      feePerFill: '0',
      maximumFillsPerOrder: 16,
    });

    expect(result.success).toBe(true);
  });

  it('digests the canonical JSON of the parsed configuration with defaults applied', () => {
    const omitted = verificationVenueConfigurationDigest(parse(minimalConfiguration));
    const explicit = verificationVenueConfigurationDigest(
      parse({
        ...minimalConfiguration,
        bindingId: 'verification-venue',
        bindingRevision: 1,
        deduplicationWindowMilliseconds: 600_000,
      }),
    );

    expect(omitted).toBe(sha256(minimalConfigurationCanonicalJson));
    expect(explicit).toBe(omitted);
  });
});

describe('verification venue capability facts', () => {
  it('declares correlation-bound idempotency, conclusive lookup, both order types and sides, and the configured fee and fill bound', () => {
    const facts = venueCapabilityFacts(
      parse({ ...minimalConfiguration, deduplicationWindowMilliseconds: 120_000 }),
    );

    expect(ExchangeCapabilityFactsSchema.safeParse(facts).success).toBe(true);
    expect(facts).toEqual({
      idempotency: { kind: 'correlation_binding', windowMilliseconds: 120_000 },
      lookup: 'conclusive',
      ordering: 'source_sequence',
      recoveryStrength: 'conclusive_lookup',
      orderTypes: ['limit', 'market'],
      sides: ['buy', 'sell'],
      timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
      feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.05' },
      maximumFillsPerOrder: 4,
    });
  });

  it('keeps the capability digest the default venue facts had before the exchange facts gained order shapes, timestamp ordering, and notional fees', () => {
    expect(exchangeCapabilityDigest(venueCapabilityFacts(parse(minimalConfiguration)))).toBe(
      '979ed35cf99e046d4ebd8a8458f578c37f41be4e3710814286387dd513bd9435',
    );
  });

  it('changes the capability digest when the deduplication window or the fee per fill changes', () => {
    const digestOf = (overrides: Record<string, unknown>) =>
      exchangeCapabilityDigest(
        venueCapabilityFacts(parse({ ...minimalConfiguration, ...overrides })),
      );
    const baseline = digestOf({});

    expect(digestOf({ deduplicationWindowMilliseconds: 60_000 })).not.toBe(baseline);
    expect(digestOf({ feePerFill: '0.06' })).not.toBe(baseline);
  });

  it('keeps the capability digest when only quotes or balances change', () => {
    const digestOf = (overrides: Record<string, unknown>) =>
      exchangeCapabilityDigest(
        venueCapabilityFacts(parse({ ...minimalConfiguration, ...overrides })),
      );

    expect(digestOf({ instruments: [{ ...venueInstrument, bid: '0.5', ask: '2' }] })).toBe(
      digestOf({}),
    );
    expect(
      digestOf({ accounts: [{ ...venueAccount, cash: [{ asset: 'USD', amount: '1' }] }] }),
    ).toBe(digestOf({}));
  });
});
