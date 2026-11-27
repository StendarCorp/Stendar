import { describe, expect, it } from 'vitest';
import {
  assessOperationAvailability,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  OperationContractBoundarySchema,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import type { BooksReader } from '@stendar/control/books';
import {
  booksFeesListContract,
  booksOperationScopeSources,
  createBooksOperations,
} from '@stendar/control/books/operations';

const canonicalOperationIds = [
  'books.orders.list',
  'books.fills.list',
  'books.acquisitions.list',
  'books.fees.list',
  'books.observations.list',
].map((operationId) => OperationIdSchema.parse(operationId));

const unusedReader = new Proxy({} as object, {
  get: () => () => {
    throw new Error('registration does not read books');
  },
}) as BooksReader;

const registry = () =>
  makeOperationRegistry(
    createBooksOperations({ reads: unusedReader, now: () => 0 }) as readonly OperationDefinition[],
    { mintCatalogRevision: () => 'catalog_books_operations' },
  );

const agent = (scopes: readonly string[]): VerifiedPrincipalContext =>
  VerifiedPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent_01',
    principalKind: 'agent',
    credentialId: 'credential_01',
    expiresAt: '2026-11-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: [...scopes],
  });

const booksActive = [{ family: 'books', status: 'active' as const, restoringUnit: null }];

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object';

const propertyNames = (value: unknown, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const entry of value) propertyNames(entry, found);
    return found;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'properties' && isRecord(entry)) {
        for (const property of Object.keys(entry)) found.add(property);
      }
      propertyNames(entry, found);
    }
  }
  return found;
};

describe('books read operation contracts', () => {
  it('register the five canonical books lists as immediate observed-at reads in the books family', () => {
    const books = registry();
    expect(books.snapshot.operations.map((operation) => operation.operationId).sort()).toEqual(
      [...canonicalOperationIds].sort(),
    );
    for (const operationId of canonicalOperationIds) {
      expect(books.describe(operationId)?.artifact, operationId).toMatchObject({
        owner: 'control.books',
        capabilityFamily: 'books',
        execution: { kind: 'immediate' },
        stateEffect: { kind: 'read' },
        access: { audience: 'any', principalClass: 'verified', requiredScopes: ['books:read'] },
        lifecycle: {
          pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
          freshness: { kind: 'observed-at' },
        },
      });
    }
  });

  it('pass the operation contract boundary schema, including the scope sources', () => {
    expect(booksOperationScopeSources.map((contract) => contract.operationId)).toEqual(
      canonicalOperationIds,
    );
    for (const contract of booksOperationScopeSources) {
      expect(
        OperationContractBoundarySchema.safeParse(contract).success,
        contract.operationId,
      ).toBe(true);
    }
  });

  it('report limited availability with MISSING_SCOPE to a non-human principal without books:read', () => {
    for (const contract of booksOperationScopeSources) {
      expect(assessOperationAvailability(agent([]), contract, booksActive)).toMatchObject({
        kind: 'limited',
        blocker: { code: 'MISSING_SCOPE' },
      });
      expect(assessOperationAvailability(agent(['books:read']), contract, booksActive).kind).toBe(
        'available',
      );
    }
  });

  it('publish output schemas without provider references or proposing principal identifiers', () => {
    const books = registry();
    for (const operationId of canonicalOperationIds) {
      const names = propertyNames(books.describe(operationId)?.outputJsonSchema);
      expect(names.has('items'), operationId).toBe(true);
      expect(names.has('executionPosture'), operationId).toBe(true);
      expect(names.has('provenance'), operationId).toBe(true);
      expect(names.has('recordedAt'), operationId).toBe(true);
      expect(names.has('providerFillRef'), operationId).toBe(false);
      expect(names.has('proposingPrincipalId'), operationId).toBe(false);
      expect(names.has('proposingPrincipalKind'), operationId).toBe(false);
    }
  });
  it('publish a books.fees.list output whose fee asset is any books asset name, USDC included', () => {
    const listedFee = (asset: string) => ({
      kind: 'listed',
      items: [
        {
          id: `fee_${'1'.repeat(32)}`,
          fillId: `fil_${'1'.repeat(32)}`,
          asset,
          amount: '0.024',
          actionId: `act_${'c'.repeat(32)}`,
          executionPosture: 'verification_fixture',
          provenance: {
            bindingId: 'coinbase-binding-1',
            sourceSequence: 1,
            observedAt: '2026-11-13T12:00:01.000Z',
          },
          recordedAt: '2026-11-13T12:01:00.000Z',
        },
      ],
      nextCursor: null,
    });
    for (const asset of ['USD', 'USDC', 'EURC', 'B2']) {
      expect(booksFeesListContract.output.safeParse(listedFee(asset)).success, asset).toBe(true);
    }
    for (const asset of ['usdc', 'U', 'USD-C', '1USDC', 'ABCDEFGHIJKLMNOPQ']) {
      expect(booksFeesListContract.output.safeParse(listedFee(asset)).success, asset).toBe(false);
    }
  });
});
