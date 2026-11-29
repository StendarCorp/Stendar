import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  cloudflareAccessLock,
  cloudflareCertsUrl,
  KEY_CACHE_MS,
  KEY_REFETCH_GAP_MS,
  NOT_BEFORE_TOLERANCE_SECONDS,
  tailscaleLoginLock,
} from '../src/second-lock.js';
import { parseCloudflareAccessTarget, parseTailscaleLogin } from '@stendar/control/lifecycle';

const target = { team: 'example-team', audience: 'a'.repeat(64) };
const issuer = 'https://example-team.cloudflareaccess.com';
const nowMs = Date.parse('2026-11-24T00:00:00.000Z');
const nowSeconds = nowMs / 1000;
const cacheSeconds = KEY_CACHE_MS / 1000;

const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
const signing = keyPair();
const other = keyPair();

const jwk = (publicKey: KeyObject, kid: string) => ({
  ...publicKey.export({ format: 'jwk' }),
  kid,
  alg: 'RS256',
  use: 'sig',
});

const firstKeys = () => ({ keys: [jwk(signing.publicKey, 'key-1')] });
const unreachable = () => {
  throw new Error('getaddrinfo ENOTFOUND example-team.cloudflareaccess.com');
};

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

const assertion = (
  claims: Record<string, unknown> = {},
  { kid = 'key-1', privateKey = signing.privateKey, alg = 'RS256' } = {},
) => {
  const signed = `${segment({ alg, kid, typ: 'JWT' })}.${segment({
    iss: issuer,
    aud: [target.audience],
    exp: nowSeconds + 300,
    nbf: nowSeconds - 10,
    iat: nowSeconds - 10,
    sub: 'user-1',
    email: 'alice@example.com',
    ...claims,
  })}`;
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url')}`;
};

const lockWith = (documents: (() => unknown)[] = [firstKeys], { synchronous = false } = {}) => {
  let clock = nowMs;
  const fetched: string[] = [];
  const failures: unknown[] = [];
  const next = () => {
    const document = documents.length > 1 ? documents.shift() : documents[0];
    return document?.();
  };
  const lock = cloudflareAccessLock({
    target,
    now: () => clock,
    fetchKeysDocument: synchronous
      ? (url) => {
          fetched.push(url);
          return Promise.resolve(next());
        }
      : async (url) => {
          fetched.push(url);
          await Promise.resolve();
          return next();
        },
    onKeysUnavailable: (error) => {
      failures.push(error);
    },
  });
  return {
    check: (token: string | undefined) =>
      lock.check(token === undefined ? {} : { 'cf-access-jwt-assertion': token }),
    advance: (milliseconds: number) => {
      clock += milliseconds;
    },
    fetched,
    failures,
    lock,
  };
};

describe('Cloudflare Access second lock', () => {
  it('accepts a valid assertion and fetches keys from the team domain', async () => {
    const { check, fetched } = lockWith();

    await expect(check(assertion())).resolves.toBe('accepted');
    expect(fetched).toEqual([`${issuer}/cdn-cgi/access/certs`]);
    expect(cloudflareCertsUrl(target.team)).toBe(`${issuer}/cdn-cgi/access/certs`);
  });

  it('accepts a string audience', async () => {
    await expect(lockWith().check(assertion({ aud: target.audience }))).resolves.toBe('accepted');
  });

  it('accepts an assertion issued moments ahead of the local clock', async () => {
    await expect(
      lockWith().check(assertion({ nbf: nowSeconds + NOT_BEFORE_TOLERANCE_SECONDS })),
    ).resolves.toBe('accepted');
  });

  it.each([
    ['a missing header', undefined],
    ['an expired assertion', assertion({ exp: nowSeconds - 1 })],
    [
      'an assertion not valid yet',
      assertion({ nbf: nowSeconds + NOT_BEFORE_TOLERANCE_SECONDS + 1 }),
    ],
    ['the wrong audience', assertion({ aud: ['b'.repeat(64)] })],
    ['the wrong team', assertion({ iss: 'https://other-team.cloudflareaccess.com' })],
    ['a bad signature', assertion({}, { privateKey: other.privateKey })],
    ['an unsigned assertion', assertion({}, { alg: 'none' })],
    ['a malformed assertion', 'not.a.jwt'],
  ])('denies %s', async (_case, token) => {
    await expect(lockWith().check(token)).resolves.toBe('denied');
  });

  it('keeps fetched keys for the cache hour', async () => {
    const { check, fetched } = lockWith();

    await expect(check(assertion())).resolves.toBe('accepted');
    await expect(check(assertion())).resolves.toBe('accepted');
    expect(fetched).toHaveLength(1);
  });

  it('refetches keys for an unknown key id', async () => {
    const { check, fetched, advance } = lockWith([
      firstKeys,
      () => ({ keys: [jwk(signing.publicKey, 'key-1'), jwk(other.publicKey, 'key-2')] }),
    ]);
    await check(assertion());
    advance(KEY_REFETCH_GAP_MS);

    await expect(
      check(assertion({}, { kid: 'key-2', privateKey: other.privateKey })),
    ).resolves.toBe('accepted');
    expect(fetched).toHaveLength(2);
  });

  it('denies an unknown key id without fetching again inside the refetch gap', async () => {
    const { check, fetched } = lockWith();
    await check(assertion());

    await expect(check(assertion({}, { kid: 'key-3' }))).resolves.toBe('denied');
    expect(fetched).toHaveLength(1);
  });

  it('keeps fresh keys when a refetch for an unknown key id fails', async () => {
    const { check, advance, failures } = lockWith([firstKeys, unreachable, firstKeys]);
    await check(assertion());
    advance(KEY_REFETCH_GAP_MS);

    await expect(check(assertion({}, { kid: 'key-3' }))).resolves.toBe('denied');
    await expect(check(assertion())).resolves.toBe('accepted');
    expect(failures).toHaveLength(1);
  });

  it('refetches keys once the cache expires, so a retired key stops working', async () => {
    const { check, fetched, advance } = lockWith([
      firstKeys,
      () => ({ keys: [jwk(other.publicKey, 'key-2')] }),
    ]);
    await check(assertion());
    advance(KEY_CACHE_MS);

    await expect(check(assertion({ exp: nowSeconds + cacheSeconds + 300 }))).resolves.toBe(
      'denied',
    );
    expect(fetched).toHaveLength(2);
  });

  it('refuses requests while the keys cannot be fetched, and retries after the gap', async () => {
    const { check, fetched, failures, advance } = lockWith([
      unreachable,
      () => ({ keys: [] }),
      firstKeys,
    ]);

    await expect(check(assertion())).resolves.toBe('unavailable');
    await expect(check(assertion())).resolves.toBe('unavailable');
    expect(fetched).toHaveLength(1);
    advance(KEY_REFETCH_GAP_MS);
    await expect(check(assertion())).resolves.toBe('unavailable');
    advance(KEY_REFETCH_GAP_MS);
    await expect(check(assertion())).resolves.toBe('accepted');
    expect(fetched).toHaveLength(3);
    expect(failures).toHaveLength(2);
  });

  it('recovers after a key fetcher that throws before it returns a promise', async () => {
    const { check, advance } = lockWith([unreachable, firstKeys], { synchronous: true });

    await expect(check(assertion())).resolves.toBe('unavailable');
    advance(KEY_REFETCH_GAP_MS);
    await expect(check(assertion())).resolves.toBe('accepted');
  });

  it('shares one fetch between requests that arrive together', async () => {
    const { check, fetched } = lockWith();

    await expect(Promise.all([check(assertion()), check(assertion())])).resolves.toEqual([
      'accepted',
      'accepted',
    ]);
    expect(fetched).toHaveLength(1);
  });

  it('does not fetch keys for an assertion whose claims already fail', async () => {
    const { check, fetched } = lockWith();

    await expect(check(assertion({ aud: ['b'.repeat(64)] }))).resolves.toBe('denied');
    expect(fetched).toEqual([]);
  });

  it('names its header so the endpoint keeps it from the tools', () => {
    expect(lockWith().lock.consumedHeaders).toEqual(['cf-access-jwt-assertion']);
  });
});

describe('Tailscale login second lock', () => {
  const lock = tailscaleLoginLock(['Alice@Example.com', 'bob@github']);

  it('accepts a listed login in any case', async () => {
    await expect(lock.check({ 'tailscale-user-login': 'alice@example.COM' })).resolves.toBe(
      'accepted',
    );
    await expect(lock.check({ 'tailscale-user-login': 'bob@github' })).resolves.toBe('accepted');
  });

  it('denies another login and a missing header', async () => {
    await expect(lock.check({ 'tailscale-user-login': 'mallory@example.com' })).resolves.toBe(
      'denied',
    );
    await expect(lock.check({})).resolves.toBe('denied');
  });
});

describe('second lock flags', () => {
  it('reads <team>/<aud>', () => {
    expect(parseCloudflareAccessTarget(`example-team/${target.audience}`)).toEqual(target);
    expect(parseCloudflareAccessTarget('example-team')).toBeUndefined();
    expect(parseCloudflareAccessTarget(`Example.Team/${target.audience}`)).toBeUndefined();
    expect(parseCloudflareAccessTarget(`team/${target.audience}/extra`)).toBeUndefined();
  });

  it('reads a login', () => {
    expect(parseTailscaleLogin('alice@example.com')).toBe('alice@example.com');
    expect(parseTailscaleLogin('two logins')).toBeUndefined();
    expect(parseTailscaleLogin('')).toBeUndefined();
  });
});
