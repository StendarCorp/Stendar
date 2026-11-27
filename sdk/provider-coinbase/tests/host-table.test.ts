import { EXECUTION_POSTURES } from '@stendar/control/contracts';
import {
  COINBASE_CONNECTOR_DEFINITION,
  coinbaseBooksAccountId,
  coinbaseHostFor,
  type CoinbaseHostRole,
} from '@stendar/provider-coinbase';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const roles: readonly CoinbaseHostRole[] = ['brokerage', 'public_market_data'];

describe('Coinbase host table', () => {
  it('resolves the live and verification fixture rails to exactly their documented hosts and path prefixes', () => {
    expect(coinbaseHostFor('live_rail', 'brokerage')).toEqual({
      host: 'api.coinbase.com',
      pathPrefix: '/api/v3/brokerage',
    });
    expect(coinbaseHostFor('live_rail', 'public_market_data')).toEqual({
      host: 'api.exchange.coinbase.com',
      pathPrefix: '',
    });
    expect(coinbaseHostFor('verification_fixture', 'brokerage')).toEqual({
      host: 'coinbase.verification.invalid',
      pathPrefix: '/api/v3/brokerage',
    });
    expect(coinbaseHostFor('verification_fixture', 'public_market_data')).toEqual({
      host: 'coinbase.verification.invalid',
      pathPrefix: '/market-data',
    });
  });

  it.each(['paper_mode', 'local_simulation'] as const)(
    'resolves no Coinbase host for the %s rail in either role',
    (rail) => {
      for (const role of roles) {
        expect(coinbaseHostFor(rail, role)).toBeNull();
      }
    },
  );

  it('never resolves or declares the fixture host or a sandbox host for the live rail', () => {
    const declaredLiveHosts =
      COINBASE_CONNECTOR_DEFINITION.rails
        .find((rail) => rail.rail === 'live_rail')
        ?.hosts.map((host) => host.host) ?? [];
    const resolvedLiveHosts = roles.map((role) => coinbaseHostFor('live_rail', role)?.host);

    expect(declaredLiveHosts).not.toEqual([]);
    for (const host of [...declaredLiveHosts, ...resolvedLiveHosts]) {
      expect(host).toEqual(matching.any(String));
      expect(host).not.toBe('coinbase.verification.invalid');
      expect(host).not.toMatch(/sandbox/u);
    }
  });

  it('never resolves or declares the Coinbase sandbox host for any rail', () => {
    const declaredHosts = COINBASE_CONNECTOR_DEFINITION.rails.flatMap((rail) =>
      rail.hosts.map((host) => host.host),
    );
    const resolvedHosts = EXECUTION_POSTURES.flatMap((rail) =>
      roles.map((role) => coinbaseHostFor(rail, role)?.host),
    );

    expect([...declaredHosts, ...resolvedHosts]).not.toContain('api-sandbox.coinbase.com');
  });
});

describe('Coinbase books account IDs', () => {
  const portfolioUuid = '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40';

  it('names a live or fixture portfolio by its rail and lowercase canonical UUID', () => {
    expect(coinbaseBooksAccountId('live_rail', portfolioUuid)).toBe(
      'coinbase:live:0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40',
    );
    expect(coinbaseBooksAccountId('verification_fixture', portfolioUuid)).toBe(
      'coinbase:fixture:0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40',
    );
    expect(coinbaseBooksAccountId('live_rail', '0B5C6E2A-41F7-4C9D-8E3A-7D2F9A1B6C40')).toBe(
      'coinbase:live:0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40',
    );
  });

  it.each([
    ['an empty value', ''],
    ['a non-UUID label', 'default-portfolio'],
    ['an unhyphenated UUID', '0b5c6e2a41f74c9d8e3a7d2f9a1b6c40'],
    ['a misplaced hyphen', '0b5c6e2a4-1f7-4c9d-8e3a-7d2f9a1b6c40'],
    ['a non-hex digit', '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c4g'],
    ['a short final group', '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c4'],
    ['a long final group', '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c400'],
    ['braces', '{0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40}'],
    ['a URN prefix', 'urn:uuid:0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40'],
    ['surrounding whitespace', ' 0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40 '],
    ['a trailing newline', '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40\n'],
    ['an appended account ID segment', '0b5c6e2a-41f7-4c9d-8e3a-7d2f9a1b6c40:other'],
    ['mixed letter case', '0B5C6E2A-41f7-4c9d-8e3a-7d2f9a1b6c40'],
  ])('throws TypeError for a portfolio UUID with %s on either rail', (_case, value) => {
    expect(() => coinbaseBooksAccountId('live_rail', value)).toThrow(TypeError);
    expect(() => coinbaseBooksAccountId('verification_fixture', value)).toThrow(TypeError);
  });
});
