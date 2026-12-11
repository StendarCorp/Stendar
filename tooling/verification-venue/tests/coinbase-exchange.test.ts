import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CoinbaseFixtureConfigurationSchema,
  openCoinbaseExchange,
  readCoinbaseFixtureRecord,
  type CoinbaseExchange,
  type CoinbaseExchangeRequest,
  type CoinbaseFixtureConfigurationInput,
} from '@stendar/verification-venue/coinbase';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

const exchangeNow = new Date('2026-10-20T12:00:00.000Z');
const exchangeNowSeconds = exchangeNow.getTime() / 1000;
const portfolioUuid = '3f8e1c2a-7b4d-4e6f-9a1b-2c3d4e5f6a7b';
const keyPermissionsPath = '/api/v3/brokerage/key_permissions';
const addressedHost = 'api.coinbase.com';
const anotherHost = 'api.exchange.coinbase.com';

interface ExchangeKey {
  readonly keyName: string;
  readonly publicKeyPem: string;
  readonly privateKey: KeyObject;
}

const generateExchangeKey = (): ExchangeKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
};

const base64UrlJson = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const signedToken = (key: ExchangeKey, uri: string): string => {
  const header = base64UrlJson({
    alg: 'ES256',
    kid: key.keyName,
    nonce: randomBytes(16).toString('hex'),
    typ: 'JWT',
  });
  const claims = base64UrlJson({
    iss: 'cdp',
    sub: key.keyName,
    nbf: exchangeNowSeconds,
    exp: exchangeNowSeconds + 120,
    uri,
  });
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${header}.${claims}.${signature.toString('base64url')}`;
};

const exchangeRequest = (input: {
  readonly key: ExchangeKey;
  readonly host: string;
  readonly signedHost?: string;
  readonly path?: string;
}): CoinbaseExchangeRequest => {
  const requestPath = input.path ?? keyPermissionsPath;
  return {
    host: input.host,
    method: 'GET',
    path: requestPath,
    query: [],
    headers: {
      authorization: `Bearer ${signedToken(input.key, `GET ${input.signedHost ?? input.host}${requestPath}`)}`,
    },
    body: null,
  };
};

const stateDirectories: string[] = [];
const openExchanges: CoinbaseExchange[] = [];

afterEach(async () => {
  for (const exchange of openExchanges.splice(0)) {
    await Effect.runPromise(exchange.close());
  }
  for (const directory of stateDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const openExchange = async (input: {
  readonly keys: readonly ExchangeKey[];
  readonly overrides?: Partial<CoinbaseFixtureConfigurationInput>;
}) => {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'stendar-coinbase-exchange-'));
  stateDirectories.push(stateDirectory);
  const exchange = await Effect.runPromise(
    openCoinbaseExchange({
      stateDirectory,
      configuration: CoinbaseFixtureConfigurationSchema.parse({
        keys: input.keys.map(({ keyName, publicKeyPem }) => ({ keyName, publicKeyPem })),
        portfolio: { uuid: portfolioUuid, type: 'DEFAULT' },
        permissions: { canView: true, canTrade: true, canTransfer: false },
        balances: [[{ currency: 'USD', available: '1250.50', hold: '0' }]],
        ...input.overrides,
      }),
      clock: () => exchangeNow,
    }),
  );
  openExchanges.push(exchange);
  return { exchange, stateDirectory };
};

describe('Coinbase exchange served over a caller-chosen host', () => {
  it('answers a request whose token names the host the caller addressed', async () => {
    const key = generateExchangeKey();
    const { exchange, stateDirectory } = await openExchange({ keys: [key] });

    const reply = exchange.serve(exchangeRequest({ key, host: addressedHost }));
    const record = await Effect.runPromise(readCoinbaseFixtureRecord(stateDirectory));

    expect(reply).toStrictEqual({
      kind: 'respond',
      fault: null,
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          can_view: true,
          can_trade: true,
          can_transfer: false,
          portfolio_uuid: portfolioUuid,
          portfolio_type: 'DEFAULT',
        }),
      },
    });
    expect(
      record.requests.map(({ endpoint, status, jwtVerified }) => ({
        endpoint,
        status,
        jwtVerified,
      })),
    ).toStrictEqual([{ endpoint: 'key_permissions', status: 200, jwtVerified: true }]);
  });

  it('refuses a request whose token names another host', async () => {
    const key = generateExchangeKey();
    const { exchange } = await openExchange({ keys: [key] });

    const reply = exchange.serve(
      exchangeRequest({ key, host: addressedHost, signedHost: anotherHost }),
    );

    expect(reply.kind === 'respond' ? reply.response.status : reply.kind).toBe(401);
  });

  it('reports a held endpoint as a hold reply instead of an answer', async () => {
    const key = generateExchangeKey();
    const { exchange } = await openExchange({
      keys: [key],
      overrides: { faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'hold' }] },
    });

    expect(exchange.serve(exchangeRequest({ key, host: addressedHost }))).toStrictEqual({
      kind: 'hold',
      fault: 'hold',
    });
  });

  it('reports a reset fault as a reset reply after recording the request', async () => {
    const key = generateExchangeKey();
    const { exchange, stateDirectory } = await openExchange({
      keys: [key],
      overrides: {
        faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'reset_after_write' }],
      },
    });

    const reply = exchange.serve(exchangeRequest({ key, host: addressedHost }));
    const record = await Effect.runPromise(readCoinbaseFixtureRecord(stateDirectory));

    expect(reply).toStrictEqual({ kind: 'reset', fault: 'reset_after_write' });
    expect(record.requests.map(({ endpoint, status }) => ({ endpoint, status }))).toStrictEqual([
      { endpoint: 'key_permissions', status: null },
    ]);
  });
});
