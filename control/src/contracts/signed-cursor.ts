import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';
import { canonicalJsonStringify, parseJsonAnySpelling } from './canonical-json.js';

export type OpenedCursor<Claims> =
  | { readonly kind: 'opened'; readonly claims: Claims }
  | { readonly kind: 'invalid' };

export interface SignedCursors<Claims> {
  readonly seal: (claims: Claims) => string;
  readonly open: (token: string, now: number) => OpenedCursor<Claims>;
}

const invalid = { kind: 'invalid' } as const;

export const signedCursors = <Claims extends { readonly expiresAt: number }>(input: {
  readonly claims: z.ZodType<Claims>;
  readonly windowMilliseconds: number;
  readonly key?: Uint8Array;
}): SignedCursors<Claims> => {
  const key = input.key ?? randomBytes(32);
  const mac = (payload: string): string => createHmac('sha256', key).update(payload).digest('hex');
  return {
    seal: (claims) => {
      const payload = Buffer.from(canonicalJsonStringify(claims), 'utf8').toString('hex');
      return `${payload}.${mac(payload)}`;
    },
    open: (token, now) => {
      const separator = token.indexOf('.');
      if (separator <= 0 || separator !== token.lastIndexOf('.')) return invalid;
      const payload = token.slice(0, separator);
      const expected = Buffer.from(mac(payload), 'utf8');
      const provided = Buffer.from(token.slice(separator + 1), 'utf8');
      if (provided.byteLength !== expected.byteLength || !timingSafeEqual(provided, expected)) {
        return invalid;
      }
      let decoded: unknown;
      try {
        decoded = parseJsonAnySpelling(Buffer.from(payload, 'hex').toString('utf8'));
      } catch {
        return invalid;
      }
      const claims = input.claims.safeParse(decoded);
      if (
        !claims.success ||
        claims.data.expiresAt <= now ||
        claims.data.expiresAt > now + input.windowMilliseconds
      ) {
        return invalid;
      }
      return { kind: 'opened', claims: claims.data };
    },
  };
};
