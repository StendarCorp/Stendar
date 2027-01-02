import { identityCredentialRevokeContract } from '@stendar/control/identity/operations';
import { clientOperation } from '../../../src/operation.js';

export const revoke = clientOperation(identityCredentialRevokeContract, {
  revoked: { asked: { credentialId: 'trusted' } },
  rejected: 'names-no-subject',
});
