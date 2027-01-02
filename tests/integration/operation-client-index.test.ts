import { publishedOperationReference } from '@stendar/control/contracts/assembly';
import { describe, expect, it } from 'vitest';
import {
  publishedOperation,
  publishedOperationIds,
} from '../../apps/local-runtime/tests/fixtures/redesign/published-operations.ts';
import { clientOperations } from '../../harness/operation-client/src/operations/index.ts';

describe('integration: the operation client covers what the daemon publishes', () => {
  it('holds a check for every published operation and for nothing else', () => {
    expect(clientOperations.map(({ contract }) => String(contract.operationId)).toSorted()).toEqual(
      publishedOperationIds.toSorted(),
    );
  });

  it('expects the version and digests the daemon publishes', () => {
    expect(clientOperations.map(({ contract }) => publishedOperationReference(contract))).toEqual(
      clientOperations.map(({ contract }) => publishedOperation(contract.operationId).contract),
    );
  });
});
