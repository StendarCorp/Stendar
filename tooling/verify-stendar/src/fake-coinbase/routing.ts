import { coinbaseHostFor, type CoinbaseHostRole } from '@stendar/provider-coinbase';

const servedRoles = [
  'brokerage',
  'public_market_data',
] as const satisfies readonly CoinbaseHostRole[];

interface FakeCoinbaseHost {
  readonly role: CoinbaseHostRole;
  readonly liveHost: string;
  readonly livePathPrefix: string;
  readonly fixturePathPrefix: string;
}

const fakeCoinbaseHosts: readonly FakeCoinbaseHost[] = servedRoles.map((role) => {
  const live = coinbaseHostFor('live_rail', role);
  const fixture = coinbaseHostFor('verification_fixture', role);
  return {
    role,
    liveHost: live.host,
    livePathPrefix: live.pathPrefix,
    fixturePathPrefix: fixture.pathPrefix,
  };
});

export const fakeCoinbaseLiveHosts: readonly string[] = [
  ...new Set(fakeCoinbaseHosts.map((entry) => entry.liveHost)),
];

export type FakeCoinbaseRoute =
  | { readonly kind: 'routed'; readonly role: CoinbaseHostRole; readonly path: string }
  | { readonly kind: 'unroutable'; readonly detail: string };

export const fakeCoinbaseRoute = (input: {
  readonly host: string;
  readonly path: string;
}): FakeCoinbaseRoute => {
  const host = input.host.toLowerCase();
  const served = fakeCoinbaseHosts.filter((entry) => entry.liveHost === host);
  if (served.length === 0) {
    return {
      kind: 'unroutable',
      detail: `${input.host} is not a Coinbase live host: the fake exchange answers ${fakeCoinbaseLiveHosts.join(' and ')}`,
    };
  }
  const matched = served.find((entry) => input.path.startsWith(entry.livePathPrefix));
  if (matched === undefined) {
    return {
      kind: 'unroutable',
      detail: `${input.path} is outside every path the Coinbase connector declares for ${host}`,
    };
  }
  return {
    kind: 'routed',
    role: matched.role,
    path: `${matched.fixturePathPrefix}${input.path.slice(matched.livePathPrefix.length)}`,
  };
};

const loopbackByte = (range: number, least: number): number =>
  least + Math.floor(Math.random() * (range - least));

export const fakeCoinbaseLoopbackAddress = (): string =>
  `127.${String(loopbackByte(256, 1))}.${String(loopbackByte(256, 0))}.${String(loopbackByte(255, 1))}`;

export const coinbaseLoopbackHosts = (systemHosts: string, address: string): string => {
  const kept = systemHosts
    .split('\n')
    .filter(
      (line) =>
        !line
          .replace(/#.*$/u, '')
          .split(/\s+/u)
          .some((field) => fakeCoinbaseLiveHosts.includes(field.toLowerCase())),
    )
    .join('\n')
    .replace(/\n+$/u, '');
  const redirected = fakeCoinbaseLiveHosts.map((host) => `${address} ${host}`).join('\n');
  return `${kept === '' ? kept : `${kept}\n`}${redirected}\n`;
};
