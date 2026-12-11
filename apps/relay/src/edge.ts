import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { RELAY_EDGE_HEADER, requireRelayEdgeSecret } from './config.js';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export const relayEdgePolicy = (
  secret: string | undefined,
): ((headers: IncomingMessage['headersDistinct']) => boolean) => {
  const expected = digest(requireRelayEdgeSecret(secret));
  return (headers) => {
    const values = headers[RELAY_EDGE_HEADER];
    if (values?.length !== 1) return false;
    const [value] = values;
    return value !== undefined && timingSafeEqual(digest(value), expected);
  };
};
