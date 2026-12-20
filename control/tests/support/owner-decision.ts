import type { GrantAuthorization } from '@stendar/control/contracts/assembly';

export const ownerDecidesEveryGrant: GrantAuthorization = (request) =>
  Promise.resolve({
    kind: 'owner-decision',
    operationId: request.operationId,
    inputDigest: request.inputDigest,
  });
