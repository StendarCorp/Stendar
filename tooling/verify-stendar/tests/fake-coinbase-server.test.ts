import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  coinbaseHostFor,
  coinbaseJwt,
  coinbaseJwtClaims,
  coinbaseJwtHeader,
  coinbaseJwtSigningInput,
} from '@stendar/provider-coinbase';
import {
  CoinbaseFixtureConfigurationSchema,
  openCoinbaseExchange,
  type CoinbaseFixtureConfigurationInput,
} from '@stendar/verification-venue/coinbase';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { generateCoinbaseFixtureKey } from '../src/coinbase-fixture-support.js';
import {
  bindFakeCoinbase,
  type BoundFakeCoinbase,
  type FakeCoinbaseDiagnostic,
} from '../src/fake-coinbase/server.js';
import { mintFakeCoinbaseTls } from '../src/fake-coinbase/tls.js';
import { fakeCoinbaseLiveHosts } from '../src/fake-coinbase/routing.js';

const brokerage = coinbaseHostFor('live_rail', 'brokerage');
const marketData = coinbaseHostFor('live_rail', 'public_market_data');
const portfolioUuid = '9b1d4c3a-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const productId = 'BTC-USD';
const key = generateCoinbaseFixtureKey();

const directories: string[] = [];
const bound: BoundFakeCoinbase[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const server of bound.splice(0)) await server.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const fixtureConfiguration = (
  overrides: Partial<CoinbaseFixtureConfigurationInput> = {},
): CoinbaseFixtureConfigurationInput => ({
  keys: [{ keyName: key.keyName, publicKeyPem: key.publicKeyPem }],
  portfolio: { uuid: portfolioUuid, type: 'DEFAULT' },
  permissions: { canView: true, canTrade: true, canTransfer: false },
  balances: [[{ currency: 'USD', available: '100', hold: '0' }]],
  tickers: { [productId]: { bid: '59990', ask: '60010' } },
  ...overrides,
});

const startFakeCoinbase = async (
  overrides: Partial<CoinbaseFixtureConfigurationInput> = {},
): Promise<{
  readonly port: number;
  readonly caCertificatePem: string;
  readonly diagnostics: readonly FakeCoinbaseDiagnostic[];
}> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-fake-coinbase-'));
  directories.push(directory);
  const [first = brokerage.host, ...rest] = fakeCoinbaseLiveHosts;
  const tls = await mintFakeCoinbaseTls({ directory, hosts: [first, ...rest] });
  const exchange = await Effect.runPromise(
    openCoinbaseExchange({
      stateDirectory: directory,
      configuration: CoinbaseFixtureConfigurationSchema.parse(fixtureConfiguration(overrides)),
      clock: () => new Date(),
    }),
  );
  closers.push(async () => {
    await Effect.runPromise(exchange.close());
  });
  const server = await bindFakeCoinbase({
    bindAddress: '127.0.0.1',
    port: 0,
    certificatePem: readFileSync(tls.certificatePath, 'utf8'),
    privateKeyPem: readFileSync(tls.privateKeyPath, 'utf8'),
  });
  bound.push(server);
  const diagnostics: FakeCoinbaseDiagnostic[] = [];
  server.answerFrom({
    exchange,
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  return {
    port: server.port,
    caCertificatePem: readFileSync(tls.caCertificatePath, 'utf8'),
    diagnostics,
  };
};

const signedAuthorization = (input: { readonly host: string; readonly path: string }): string => {
  const header = coinbaseJwtHeader({
    keyName: key.keyName,
    nonce: randomBytes(16).toString('hex'),
  });
  const claims = coinbaseJwtClaims({
    keyName: key.keyName,
    method: 'GET',
    host: input.host,
    path: input.path,
    query: [],
    nowMilliseconds: Date.now(),
  });
  const signingInput = coinbaseJwtSigningInput(header, claims);
  const signature = sign('sha256', signingInput, {
    key: createPrivateKey(key.privateKeyPem),
    dsaEncoding: 'ieee-p1363',
  });
  return `Bearer ${coinbaseJwt(signingInput, new Uint8Array(signature))}`;
};

type WireResult =
  | { readonly kind: 'response'; readonly status: number; readonly body: string }
  | { readonly kind: 'failed'; readonly code: string };

const callFakeCoinbase = (input: {
  readonly port: number;
  readonly caCertificatePem: string;
  readonly host: string;
  readonly path: string;
  readonly authorization?: string;
  readonly signal?: AbortSignal;
}): Promise<WireResult> =>
  new Promise<WireResult>((resolve) => {
    const outgoing = httpsRequest(
      {
        host: '127.0.0.1',
        port: input.port,
        servername: input.host,
        method: 'GET',
        path: input.path,
        ca: [input.caCertificatePem],
        rejectUnauthorized: true,
        agent: false,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        headers: {
          host: input.host,
          ...(input.authorization === undefined ? {} : { authorization: input.authorization }),
        },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        incoming.on('end', () => {
          resolve({
            kind: 'response',
            status: incoming.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    outgoing.on('error', (error: NodeJS.ErrnoException) => {
      resolve({ kind: 'failed', code: error.code ?? '' });
    });
    outgoing.end();
  });

describe('Fake Coinbase exchange over TLS at the live hosts', () => {
  it('answers a brokerage read signed for the live brokerage host', async () => {
    const served = await startFakeCoinbase();
    const path = `${brokerage.pathPrefix}/key_permissions`;

    const result = await callFakeCoinbase({
      port: served.port,
      caCertificatePem: served.caCertificatePem,
      host: brokerage.host,
      path,
      authorization: signedAuthorization({ host: brokerage.host, path }),
    });

    expect(result).toStrictEqual({
      kind: 'response',
      status: 200,
      body: JSON.stringify({
        can_view: true,
        can_trade: true,
        can_transfer: false,
        portfolio_uuid: portfolioUuid,
        portfolio_type: 'DEFAULT',
      }),
    });
  });

  it('answers a ticker read at the live market-data host', async () => {
    const served = await startFakeCoinbase();

    const result = await callFakeCoinbase({
      port: served.port,
      caCertificatePem: served.caCertificatePem,
      host: marketData.host,
      path: `${marketData.pathPrefix}/products/${productId}/ticker`,
    });

    expect(result.kind).toBe('response');
    expect(result.kind === 'response' ? JSON.parse(result.body) : {}).toMatchObject({
      bid: '59990',
      ask: '60010',
    });
  });

  it('refuses a path outside every route the Coinbase connector declares', async () => {
    const served = await startFakeCoinbase();

    const result = await callFakeCoinbase({
      port: served.port,
      caCertificatePem: served.caCertificatePem,
      host: brokerage.host,
      path: '/v2/accounts',
    });

    expect(result.kind === 'response' ? result.status : result.kind).toBe(502);
    expect(served.diagnostics.map(({ outcome, status }) => ({ outcome, status }))).toStrictEqual([
      { outcome: 'refused', status: 502 },
    ]);
  });

  it('leaves a held request unanswered until the caller gives up', async () => {
    const served = await startFakeCoinbase({
      faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'hold' }],
    });
    const path = `${brokerage.pathPrefix}/key_permissions`;
    const caller = new AbortController();

    const pending = callFakeCoinbase({
      port: served.port,
      caCertificatePem: served.caCertificatePem,
      host: brokerage.host,
      path,
      authorization: signedAuthorization({ host: brokerage.host, path }),
      signal: caller.signal,
    });
    await vi.waitFor(() =>
      expect(served.diagnostics.map(({ outcome }) => outcome)).toStrictEqual(['held']),
    );
    caller.abort();

    expect(await pending).toStrictEqual({ kind: 'failed', code: 'ABORT_ERR' });
    expect(served.diagnostics.map(({ outcome }) => outcome)).toStrictEqual(['held']);
  });

  it('drops the connection when the exchange resets after recording the request', async () => {
    const served = await startFakeCoinbase({
      faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'reset_after_write' }],
    });
    const path = `${brokerage.pathPrefix}/key_permissions`;

    const result = await callFakeCoinbase({
      port: served.port,
      caCertificatePem: served.caCertificatePem,
      host: brokerage.host,
      path,
      authorization: signedAuthorization({ host: brokerage.host, path }),
    });

    expect(result.kind).toBe('failed');
    expect(served.diagnostics.map(({ outcome, detail }) => ({ outcome, detail }))).toStrictEqual([
      { outcome: 'reset', detail: 'reset_after_write' },
    ]);
  });
});
