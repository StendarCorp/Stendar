import { matching } from '../../../tests/matchers.js';

export const failureEnvelope = (result: unknown) => ({
  requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
  result,
});
