import { identityCredentialRevokeContract } from '@stendar/control/identity/operations';
import { clientOperation } from '../../../src/operation.js';

export const revoke = clientOperation(identityCredentialRevokeContract, {
  revoked: 'trusted',
  rejected: 'names-no-subject',
});
