import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';
import {
  type CallIdentity,
  namedCalls,
  type NamedQuery,
  type NamedResult,
  type OperationClient,
} from './client.js';
import type { AnyContract } from './operation.js';
import type { ReadResult } from './result.js';

export const queryByName = (
  client: OperationClient,
  query: NamedQuery,
): Promise<ReadResult<AnyContract>> => client[namedCalls].query(query);

export const invokeByName = (
  client: OperationClient,
  reference: OperationReference,
  input: unknown,
  identity: CallIdentity = {},
): Promise<NamedResult> => client[namedCalls].invoke(reference, input, identity);
