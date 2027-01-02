import type { OperationClient } from '../../../src/index.js';
import { operations } from '../../../src/operations/index.js';

export const result = async (client: OperationClient) =>
  (await client.change(operations.connections.declineRequest, { requestId: 'one' })).answer;
