import type { OperationClient } from '../../../src/index.js';
import { operations } from '../../../src/operations/index.js';

export const result = (client: OperationClient) =>
  client.read(operations.identity.revokeCredential, { credentialId: 'one' });
