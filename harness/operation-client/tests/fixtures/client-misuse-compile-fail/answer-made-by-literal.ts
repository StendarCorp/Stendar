import type { Answered } from '../../../src/index.js';
import type { operations } from '../../../src/operations/index.js';

type Revoked = Answered<typeof operations.identity.revokeCredential.contract>;

export const forged: Revoked = {
  operationId: 'identity.credential.revoke',
  requestId: 'one',
  output: { kind: 'revoked', credentialId: 'one', revocationVersion: 1 },
};
