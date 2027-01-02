import { identityCredentialRevokeContract } from '@stendar/control/identity/operations';
import { clientOperation } from '../../../src/operation.js';

export const revoke = clientOperation(identityCredentialRevokeContract, {
  revoked: { asked: {}, itself: 'states-no-fact-twice' },
  rejected: 'names-no-subject',
});
