import { matching } from '../../../tests/matchers.js';

export const failureEnvelope = (result: unknown, dispatchedRequestId?: string) => ({
  requestId: dispatchedRequestId ?? matching.stringMatching(/^req_[0-9a-f]{32}$/u),
  result,
});
