import { isOutcomeUnknownProtocolCode, type ProtocolErrorCode } from '@stendar/client-protocol';

export const retryableProtocolCode = (code: ProtocolErrorCode): boolean =>
  code === 'RATE_LIMITED' || isOutcomeUnknownProtocolCode(code);
