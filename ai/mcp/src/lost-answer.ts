import {
  classifyClientProtocolFailure,
  isOutcomeUnknownProtocolCode,
  readSettlement,
  settleStateChange,
  type ProtocolErrorCode,
  type StateChange,
} from '@stendar/client-protocol';

export const sendChange = <Value>(
  attempt: () => Promise<Value>,
  requestId: string,
): Promise<StateChange<Value, unknown>> =>
  settleStateChange(attempt, {
    unknownOf: (cause) =>
      classifyClientProtocolFailure(cause) === 'uncertain' ? cause : undefined,
    requestId: () => requestId,
  });

export const settleRead = <Value>(
  attempt: () => Promise<Value>,
): Promise<StateChange<Value, never>> => settleStateChange(attempt, readSettlement);

export const retryableProtocolCode = (code: ProtocolErrorCode): boolean =>
  code === 'RATE_LIMITED' || isOutcomeUnknownProtocolCode(code);
