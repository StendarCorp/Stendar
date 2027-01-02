import { identityCredentialRevokeContract } from '@stendar/control/identity/operations';
import { clientOperation } from '../../../src/operation.js';

export const revoke = clientOperation(identityCredentialRevokeContract, {
  revoked: {
    asked: { credentialId: (credentialId, output) => output.credentialId === credentialId },
  },
  rejected: 'names-no-subject',
});
