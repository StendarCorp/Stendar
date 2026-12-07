import { describe, expect, it } from 'vitest';
import { publishedOperationIds } from '../../apps/local-runtime/tests/fixtures/redesign/published-operations.ts';
import { definedOperationIdentifiers } from '../../scripts/lint/operation-id-policy.ts';

describe('operation-id-policy one-writer', () => {
  it('collects every operation id the daemon publishes, so a copy of any of them fails lint', () => {
    const defined = definedOperationIdentifiers();

    expect(publishedOperationIds.filter((operationId) => !defined.has(operationId))).toEqual([]);
  });
});
