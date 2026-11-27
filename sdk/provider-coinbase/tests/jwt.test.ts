import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { ProtectedSecretMissing } from '@stendar/control/resources';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  makeCoinbaseAuthorization,
  type CoinbaseSigner,
} from '@stendar/provider-coinbase/assembly';
import {
  coinbaseJwt,
  coinbaseJwtClaims,
  coinbaseJwtHeader,
  coinbaseJwtSigningInput,
} from '@stendar/provider-coinbase';
import { matching } from '../../../tests/matchers.js';

const KEY_NAME = 'organizations/test-org/apiKeys/test-key';
const NONCE = '00112233445566778899aabbccddeeff';
const NOW_MILLISECONDS = 1_700_000_000_123;
const ACCOUNTS_REQUEST = {
  method: 'GET',
  host: 'api.coinbase.com',
  path: '/api/v3/brokerage/accounts',
  query: [['limit', '250']],
} as const;

const EXPECTED_HEADER_JSON =
  '{"alg":"ES256","typ":"JWT","kid":"organizations/test-org/apiKeys/test-key","nonce":"00112233445566778899aabbccddeeff"}';
const EXPECTED_CLAIMS_JSON =
  '{"iss":"cdp","sub":"organizations/test-org/apiKeys/test-key","nbf":1700000000,"exp":1700000120,"uri":"GET api.coinbase.com/api/v3/brokerage/accounts"}';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const p256Signer: CoinbaseSigner = (payload) =>
  Effect.sync(() => sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' }));

type CoinbaseJwtClaimsInput = Parameters<typeof coinbaseJwtClaims>[0];

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/u;

const decodeSegments = (compact: string): readonly string[] =>
  compact.split('.').map((segment) => {
    expect(segment).toMatch(BASE64URL_SEGMENT);
    return Buffer.from(segment, 'base64url').toString('utf8');
  });

describe('Coinbase JWT contract', () => {
  it('signs the unpadded base64url of the header and claims JSON in field order, with exp 120 seconds after nbf and a uri of method, host, and path without the query', () => {
    const signingInput = coinbaseJwtSigningInput(
      coinbaseJwtHeader({ keyName: KEY_NAME, nonce: NONCE }),
      coinbaseJwtClaims({
        keyName: KEY_NAME,
        ...ACCOUNTS_REQUEST,
        nowMilliseconds: NOW_MILLISECONDS,
      }),
    );
    expect(decodeSegments(new TextDecoder().decode(signingInput))).toEqual([
      EXPECTED_HEADER_JSON,
      EXPECTED_CLAIMS_JSON,
    ]);
  });

  it("serializes header and claims in interface field order whatever key order the caller's objects use", () => {
    const signingInput = coinbaseJwtSigningInput(
      { nonce: NONCE, kid: KEY_NAME, typ: 'JWT', alg: 'ES256' },
      {
        uri: 'GET api.coinbase.com/api/v3/brokerage/accounts',
        exp: 1_700_000_120,
        nbf: 1_700_000_000,
        sub: KEY_NAME,
        iss: 'cdp',
      },
    );
    expect(decodeSegments(new TextDecoder().decode(signingInput))).toEqual([
      EXPECTED_HEADER_JSON,
      EXPECTED_CLAIMS_JSON,
    ]);
  });

  it('binds the method, host, and path into uri and leaves every query parameter out of it', () => {
    const uriFor = (change: Partial<Omit<CoinbaseJwtClaimsInput, 'keyName' | 'nowMilliseconds'>>) =>
      coinbaseJwtClaims({
        keyName: KEY_NAME,
        nowMilliseconds: NOW_MILLISECONDS,
        ...ACCOUNTS_REQUEST,
        ...change,
      }).uri;
    expect(uriFor({ method: 'POST' })).toBe('POST api.coinbase.com/api/v3/brokerage/accounts');
    expect(uriFor({ host: 'coinbase.verification.invalid' })).toBe(
      'GET coinbase.verification.invalid/api/v3/brokerage/accounts',
    );
    expect(uriFor({ path: '/api/v3/brokerage/key_permissions' })).toBe(
      'GET api.coinbase.com/api/v3/brokerage/key_permissions',
    );
    const queries: ReadonlyArray<CoinbaseJwtClaimsInput['query']> = [
      [['limit', '1']],
      [
        ['limit', '250'],
        ['cursor', '789100'],
      ],
      [],
    ];
    for (const query of queries) {
      expect(uriFor({ query })).toBe('GET api.coinbase.com/api/v3/brokerage/accounts');
    }
  });

  it('throws TypeError for a nonce that is not exactly 32 lowercase hex characters', () => {
    for (const nonce of [
      '00112233445566778899AABBCCDDEEFF',
      '00112233445566778899aabbccddeef',
      '00112233445566778899aabbccddeeff0',
      '00112233445566778899aabbccddeefg',
      ' 00112233445566778899aabbccddeef',
      '',
    ]) {
      expect(() => coinbaseJwtHeader({ keyName: KEY_NAME, nonce }), nonce).toThrow(TypeError);
    }
  });

  it('throws TypeError for a signature that is not the 64-byte IEEE P1363 form of a P-256 signature', () => {
    const signingInput = coinbaseJwtSigningInput(
      coinbaseJwtHeader({ keyName: KEY_NAME, nonce: NONCE }),
      coinbaseJwtClaims({
        keyName: KEY_NAME,
        ...ACCOUNTS_REQUEST,
        nowMilliseconds: NOW_MILLISECONDS,
      }),
    );
    for (const length of [70, 63, 65, 0]) {
      expect(() => coinbaseJwt(signingInput, new Uint8Array(length)), String(length)).toThrow(
        TypeError,
      );
    }
  });
});

describe('Coinbase authorization assembly', () => {
  it('returns a Bearer JWT from the injected clock and nonce whose ES256 IEEE P1363 signature over its signing input verifies with the public key', async () => {
    const authorization = await Effect.runPromise(
      makeCoinbaseAuthorization({
        keyName: KEY_NAME,
        signer: p256Signer,
        nowMilliseconds: () => Effect.succeed(NOW_MILLISECONDS),
        nonce: () => NONCE,
      })(ACCOUNTS_REQUEST),
    );
    expect(authorization.startsWith('Bearer ')).toBe(true);
    const [header = '', claims = '', signature = '', ...rest] = authorization
      .slice('Bearer '.length)
      .split('.');
    expect(rest).toEqual([]);
    expect(decodeSegments(`${header}.${claims}`)).toEqual([
      EXPECTED_HEADER_JSON,
      EXPECTED_CLAIMS_JSON,
    ]);
    expect(signature).toMatch(BASE64URL_SEGMENT);
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`, 'utf8'),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it("fails with the signer's ProtectedSecretMissing unchanged and returns no authorization", async () => {
    const missing = new ProtectedSecretMissing({
      purpose: 'provider-credential',
      handle: 'pck_test',
    });
    const failure = await Effect.runPromise(
      Effect.flip(
        makeCoinbaseAuthorization({
          keyName: KEY_NAME,
          signer: () => Effect.fail(missing),
          nowMilliseconds: () => Effect.succeed(NOW_MILLISECONDS),
          nonce: () => NONCE,
        })(ACCOUNTS_REQUEST),
      ),
    );
    expect(failure).toBe(missing);
  });

  it('uses a fresh nonce of 32 lowercase hex characters for each authorization when no nonce is injected', async () => {
    const authorize = makeCoinbaseAuthorization({
      keyName: KEY_NAME,
      signer: p256Signer,
      nowMilliseconds: () => Effect.succeed(NOW_MILLISECONDS),
    });
    const headers = await Effect.runPromise(
      Effect.forEach([1, 2, 3], () =>
        authorize(ACCOUNTS_REQUEST).pipe(
          Effect.map((authorization) => {
            const [header = ''] = authorization.slice('Bearer '.length).split('.');
            return Buffer.from(header, 'base64url').toString('utf8');
          }),
        ),
      ),
    );
    for (const header of headers) {
      expect(JSON.parse(header)).toEqual({
        alg: 'ES256',
        typ: 'JWT',
        kid: KEY_NAME,
        nonce: matching.stringMatching(/^[0-9a-f]{32}$/u),
      });
    }
    expect(new Set(headers).size).toBe(3);
  });
});
