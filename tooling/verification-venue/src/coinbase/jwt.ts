import { verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export interface CoinbaseJwtVerification {
  readonly kid: string | null;
  readonly verified: boolean;
}

const bearerToken = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

const jwtHeader = z.object({ kid: z.string() });
const jwtClaims = z.object({ uri: z.string(), nbf: z.number(), exp: z.number() });

type SegmentRead<Output> =
  | { readonly kind: 'read'; readonly value: Output }
  | { readonly kind: 'invalid' };

const readSegment = <Output>(segment: string, schema: z.ZodType<Output>): SegmentRead<Output> => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return { kind: 'invalid' };
  }
  const parsed = schema.safeParse(decoded);
  return parsed.success ? { kind: 'read', value: parsed.data } : { kind: 'invalid' };
};

export const verifyCoinbaseJwt = ({
  authorization,
  keys,
  uri,
  nowMilliseconds,
}: {
  readonly authorization: string | undefined;
  readonly keys: ReadonlyMap<string, KeyObject>;
  readonly uri: string;
  readonly nowMilliseconds: number;
}): CoinbaseJwtVerification => {
  const segments = authorization === undefined ? null : bearerToken.exec(authorization);
  if (segments === null) return { kid: null, verified: false };
  const [, encodedHeader = '', encodedClaims = '', encodedSignature = ''] = segments;
  const header = readSegment(encodedHeader, jwtHeader);
  if (header.kind === 'invalid') return { kid: null, verified: false };
  const { kid } = header.value;
  const publicKey = keys.get(kid);
  const claims = readSegment(encodedClaims, jwtClaims);
  const verified =
    publicKey !== undefined &&
    claims.kind === 'read' &&
    verify(
      'sha256',
      Buffer.from(`${encodedHeader}.${encodedClaims}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(encodedSignature, 'base64url'),
    ) &&
    claims.value.uri === uri &&
    claims.value.nbf * 1000 <= nowMilliseconds &&
    claims.value.exp * 1000 > nowMilliseconds;
  return { kid, verified };
};
