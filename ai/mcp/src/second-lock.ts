import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { CloudflareAccessTarget } from '@stendar/control/lifecycle';

export type SecondLockCheck = 'accepted' | 'denied' | 'unavailable';

export interface SecondLock {
  readonly check: (headers: IncomingHttpHeaders) => Promise<SecondLockCheck>;
  readonly consumedHeaders: readonly string[];
  readonly retryAfterSeconds: number;
}

export const CLOUDFLARE_ACCESS_HEADER = 'cf-access-jwt-assertion';
export const TAILSCALE_LOGIN_HEADER = 'tailscale-user-login';
export const KEY_CACHE_MS = 3_600_000;
export const KEY_REFETCH_GAP_MS = 30_000;
export const NOT_BEFORE_TOLERANCE_SECONDS = 60;
const KEY_FETCH_TIMEOUT_MS = 5_000;
const MAXIMUM_KEYS_BYTES = 65_536;
const MAXIMUM_ASSERTION_BYTES = 8_192;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;

export const cloudflareTeamDomain = (team: string): string =>
  `https://${team}.cloudflareaccess.com`;

export const cloudflareCertsUrl = (team: string): string =>
  `${cloudflareTeamDomain(team)}/cdn-cgi/access/certs`;

const singleHeader = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value = headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

export const tailscaleLoginLock = (logins: readonly string[]): SecondLock => {
  const allowed = new Set(logins.map((login) => login.toLowerCase()));
  return {
    check: (headers) => {
      const login = singleHeader(headers, TAILSCALE_LOGIN_HEADER)?.toLowerCase();
      return Promise.resolve(login !== undefined && allowed.has(login) ? 'accepted' : 'denied');
    },
    consumedHeaders: [TAILSCALE_LOGIN_HEADER],
    retryAfterSeconds: 1,
  };
};

type DecodedPart =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'malformed' };

const malformedPart: DecodedPart = { kind: 'malformed' };

const decodeJson = (part: string): DecodedPart => {
  if (!BASE64URL_PATTERN.test(part)) return malformedPart;
  try {
    return { kind: 'json', value: JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) };
  } catch {
    return malformedPart;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface Assertion {
  readonly keyId: string;
  readonly signedPart: string;
  readonly signature: Buffer;
  readonly claims: Record<string, unknown>;
}

const parseAssertion = (token: string): Assertion | undefined => {
  if (token.length > MAXIMUM_ASSERTION_BYTES) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const [headerPart = '', claimsPart = '', signaturePart = ''] = parts;
  const decodedHeader = decodeJson(headerPart);
  const decodedClaims = decodeJson(claimsPart);
  if (decodedHeader.kind === 'malformed' || decodedClaims.kind === 'malformed') return undefined;
  const header = decodedHeader.value;
  const claims = decodedClaims.value;
  if (!isRecord(header) || !isRecord(claims) || !BASE64URL_PATTERN.test(signaturePart)) {
    return undefined;
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length === 0) {
    return undefined;
  }
  return {
    keyId: header.kid,
    signedPart: `${headerPart}.${claimsPart}`,
    signature: Buffer.from(signaturePart, 'base64url'),
    claims,
  };
};

const claimsHold = (
  claims: Record<string, unknown>,
  target: CloudflareAccessTarget,
  nowSeconds: number,
): boolean => {
  const { aud, exp, iss, nbf } = claims;
  const audiences = Array.isArray(aud) ? aud : [aud];
  return (
    iss === cloudflareTeamDomain(target.team) &&
    audiences.includes(target.audience) &&
    typeof exp === 'number' &&
    exp > nowSeconds &&
    (nbf === undefined ||
      (typeof nbf === 'number' && nbf <= nowSeconds + NOT_BEFORE_TOLERANCE_SECONDS))
  );
};

export const parseSigningKeys = (document: unknown): ReadonlyMap<string, KeyObject> => {
  const keys = new Map<string, KeyObject>();
  if (!isRecord(document) || !Array.isArray(document.keys)) return keys;
  for (const entry of document.keys) {
    if (!isRecord(entry) || entry.kty !== 'RSA' || typeof entry.kid !== 'string') continue;
    if (entry.alg !== undefined && entry.alg !== 'RS256') continue;
    const { n, e } = entry;
    if (typeof n !== 'string' || typeof e !== 'string') continue;
    try {
      keys.set(entry.kid, createPublicKey({ key: { kty: 'RSA', n, e }, format: 'jwk' }));
    } catch {
      continue;
    }
  }
  return keys;
};

export const fetchSigningKeysDocument = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${String(response.status)}`);
  const tooLarge = () =>
    new Error(`${url} answered with more than ${String(MAXIMUM_KEYS_BYTES)} bytes`);
  if (Number(response.headers.get('content-length') ?? '0') > MAXIMUM_KEYS_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > MAXIMUM_KEYS_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
};

export interface CloudflareAccessLockOptions {
  readonly target: CloudflareAccessTarget;
  readonly fetchKeysDocument?: (url: string) => Promise<unknown>;
  readonly now?: () => number;
  readonly onKeysUnavailable?: (error: unknown) => void;
}

type KeyLookup = KeyObject | 'unknown' | 'unavailable';

export const cloudflareAccessLock = (options: CloudflareAccessLockOptions): SecondLock => {
  const now = options.now ?? Date.now;
  const fetchDocument = options.fetchKeysDocument ?? fetchSigningKeysDocument;
  const url = cloudflareCertsUrl(options.target.team);
  let keys: ReadonlyMap<string, KeyObject> = new Map();
  let fetchedAt: number | undefined;
  let attemptedAt: number | undefined;
  let refreshing: Promise<void> | undefined;

  const fresh = () => fetchedAt !== undefined && now() - fetchedAt < KEY_CACHE_MS;

  const fetchKeys = async (): Promise<void> => {
    attemptedAt = now();
    try {
      const fetched = parseSigningKeys(await Promise.resolve(url).then(fetchDocument));
      if (fetched.size === 0) throw new Error(`${url} listed no RS256 signing keys`);
      keys = fetched;
      fetchedAt = now();
    } catch (error) {
      if (!fresh()) {
        keys = new Map();
        fetchedAt = undefined;
      }
      options.onKeysUnavailable?.(error);
    }
  };

  const refresh = (): Promise<void> => {
    if (refreshing !== undefined) return refreshing;
    const attempt = fetchKeys();
    refreshing = attempt;
    void attempt.finally(() => {
      if (refreshing === attempt) refreshing = undefined;
    });
    return attempt;
  };

  const mayRefetch = () =>
    refreshing !== undefined ||
    attemptedAt === undefined ||
    now() - attemptedAt >= KEY_REFETCH_GAP_MS;

  const lookup = async (keyId: string): Promise<KeyLookup> => {
    if (!fresh() && mayRefetch()) await refresh();
    if (!fresh()) return 'unavailable';
    const cached = keys.get(keyId);
    if (cached !== undefined) return cached;
    if (mayRefetch()) await refresh();
    if (!fresh()) return 'unavailable';
    return keys.get(keyId) ?? 'unknown';
  };

  const check: SecondLock['check'] = async (headers) => {
    const token = singleHeader(headers, CLOUDFLARE_ACCESS_HEADER);
    const assertion = token === undefined ? undefined : parseAssertion(token);
    if (assertion === undefined) return 'denied';
    if (!claimsHold(assertion.claims, options.target, Math.floor(now() / 1000))) return 'denied';
    const key = await lookup(assertion.keyId);
    if (key === 'unavailable') return 'unavailable';
    if (key === 'unknown') return 'denied';
    return verify('RSA-SHA256', Buffer.from(assertion.signedPart), key, assertion.signature)
      ? 'accepted'
      : 'denied';
  };

  return {
    check,
    consumedHeaders: [CLOUDFLARE_ACCESS_HEADER],
    retryAfterSeconds: KEY_REFETCH_GAP_MS / 1000,
  };
};
