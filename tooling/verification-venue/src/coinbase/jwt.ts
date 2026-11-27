import { verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export interface CoinbaseJwtVerification {
  readonly kid: string | null;
  readonly verified: boolean;
}

const bearerToken = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;

const jwtHeader = z.object({ kid: z.string() });
const jwtClaims = z.object({ uri: z.string(), nbf: z.number(), exp: z.number() });

const decodeSegment = (segment: string): unknown => {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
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
  const header = jwtHeader.safeParse(decodeSegment(encodedHeader));
  if (!header.success) return { kid: null, verified: false };
  const { kid } = header.data;
  const publicKey = keys.get(kid);
  const claims = jwtClaims.safeParse(decodeSegment(encodedClaims));
  const verified =
    publicKey !== undefined &&
    claims.success &&
    verify(
      'sha256',
      Buffer.from(`${encodedHeader}.${encodedClaims}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(encodedSignature, 'base64url'),
    ) &&
    claims.data.uri === uri &&
    claims.data.nbf * 1000 <= nowMilliseconds &&
    claims.data.exp * 1000 > nowMilliseconds;
  return { kid, verified };
};
