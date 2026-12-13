import { coinbaseHostFor } from '@stendar/provider-coinbase';
import { describe, expect, it } from 'vitest';

import {
  coinbaseLoopbackHosts,
  fakeCoinbaseLiveHosts,
  fakeCoinbaseLoopbackAddress,
  fakeCoinbaseRoute,
} from '../src/fake-coinbase/routing.js';

const brokerageHost = coinbaseHostFor('live_rail', 'brokerage');
const marketDataHost = coinbaseHostFor('live_rail', 'public_market_data');

describe('Fake Coinbase wire routing', () => {
  it('answers the live hosts the Coinbase connector declares', () => {
    expect([...fakeCoinbaseLiveHosts].sort()).toStrictEqual(
      [brokerageHost.host, marketDataHost.host].sort(),
    );
  });

  it('carries a brokerage path to the fixture brokerage path', () => {
    expect(
      fakeCoinbaseRoute({
        host: brokerageHost.host,
        path: `${brokerageHost.pathPrefix}/key_permissions`,
      }),
    ).toStrictEqual({
      kind: 'routed',
      role: 'brokerage',
      path: `${coinbaseHostFor('verification_fixture', 'brokerage').pathPrefix}/key_permissions`,
    });
  });

  it('carries a market-data path to the fixture market-data path', () => {
    expect(
      fakeCoinbaseRoute({ host: marketDataHost.host, path: '/products/BTC-USD/ticker' }),
    ).toStrictEqual({
      kind: 'routed',
      role: 'public_market_data',
      path: `${coinbaseHostFor('verification_fixture', 'public_market_data').pathPrefix}/products/BTC-USD/ticker`,
    });
  });

  it('refuses a host the Coinbase connector does not declare', () => {
    const route = fakeCoinbaseRoute({ host: 'api.example.com', path: '/products/BTC-USD/ticker' });

    expect(route.kind).toBe('unroutable');
    expect(route.kind === 'unroutable' ? route.detail : '').toContain('api.example.com');
  });

  it('refuses a brokerage host path outside the declared prefix', () => {
    const route = fakeCoinbaseRoute({ host: brokerageHost.host, path: '/v2/accounts' });

    expect(route.kind).toBe('unroutable');
    expect(route.kind === 'unroutable' ? route.detail : '').toContain('/v2/accounts');
  });
});

describe('Fake Coinbase hosts file', () => {
  it('points every live host at the address of this run and keeps the other entries', () => {
    const written = coinbaseLoopbackHosts('127.0.0.1 localhost\n::1 ip6-localhost\n', '127.9.8.7');

    expect(written).toBe(
      `127.0.0.1 localhost\n::1 ip6-localhost\n${fakeCoinbaseLiveHosts
        .map((host) => `127.9.8.7 ${host}`)
        .join('\n')}\n`,
    );
  });

  it('drops an entry that already names a live host so the address of this run is the only match', () => {
    const written = coinbaseLoopbackHosts(
      `127.0.0.1 localhost\n203.0.113.7 ${brokerageHost.host} alias\n`,
      '127.9.8.7',
    );

    expect(written.split('\n').filter((line) => line.includes(brokerageHost.host))).toStrictEqual([
      `127.9.8.7 ${brokerageHost.host}`,
    ]);
  });
});

describe('the loopback address one run of the fake Coinbase exchange binds', () => {
  it('lies in 127.0.0.0/8, outside the 127.0.x.y block that holds the loopback address of the machine, and on no network or broadcast address', () => {
    for (const address of Array.from({ length: 64 }, () => fakeCoinbaseLoopbackAddress())) {
      const [first, second, third, fourth] = address.split('.').map(Number);
      expect({ first, parts: address.split('.').length }).toEqual({ first: 127, parts: 4 });
      expect(second).toBeGreaterThan(0);
      expect(second).toBeLessThan(256);
      expect(third).toBeGreaterThanOrEqual(0);
      expect(third).toBeLessThan(256);
      expect(fourth).toBeGreaterThan(0);
      expect(fourth).toBeLessThan(255);
    }
  });
});
