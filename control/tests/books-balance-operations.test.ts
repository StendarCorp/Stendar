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
import type { BooksBalanceReader } from '@stendar/control/books/assembly';
import {
  booksBalanceOperationScopeSources,
  createBooksBalanceOperations,
} from '@stendar/control/books/operations';

const operationId = OperationIdSchema.parse('books.balances.list');

const unusedReader: BooksBalanceReader = {
  listBalances: () => {
    throw new Error('registration does not read balances');
  },
};

const registry = () =>
  makeOperationRegistry(
    createBooksBalanceOperations({
      reads: unusedReader,
      now: () => 0,
    }) as readonly OperationDefinition[],
    { mintCatalogRevision: () => 'catalog_books_balance_operations' },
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

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-30T09:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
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

describe('books balance list operation contract', () => {
  it('registers books.balances.list alone as a human-only, unscoped, immediate observed-at read in the books family', () => {
    const books = registry();
    expect(books.snapshot.operations.map((operation) => operation.operationId)).toEqual([
      operationId,
    ]);
    expect(books.describe(operationId)?.artifact).toMatchObject({
      owner: 'control.books',
      contractVersion: 1,
      capabilityFamily: 'books',
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'read' },
      access: {
        audience: 'human',
        principalClass: 'human-session',
        requiredScopes: [],
        disclosureProfile: 'books.balances.list.human',
      },
      lifecycle: {
        pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
        freshness: { kind: 'observed-at' },
      },
    });
  });

  it('passes the operation contract boundary schema as the only balance scope source', () => {
    expect(booksBalanceOperationScopeSources.map((contract) => contract.operationId)).toEqual([
      operationId,
    ]);
    for (const contract of booksBalanceOperationScopeSources) {
      expect(OperationContractBoundarySchema.safeParse(contract).success).toBe(true);
    }
  });

  it('is hidden from an agent with or without books:read and available to a human session', () => {
    const [contract] = booksBalanceOperationScopeSources;
    expect(assessOperationAvailability(agent([]), contract, booksActive).kind).toBe('hidden');
    expect(assessOperationAvailability(agent(['books:read']), contract, booksActive).kind).toBe(
      'hidden',
    );
    expect(assessOperationAvailability(human, contract, booksActive).kind).toBe('available');
  });

  it('publishes balance items with amounts, posture, provenance, recorded time, and contradiction IDs, and no provider or proposer reference', () => {
    const names = propertyNames(registry().describe(operationId)?.outputJsonSchema);
    for (const name of [
      'items',
      'nextCursor',
      'kind',
      'observationId',
      'accountId',
      'asset',
      'available',
      'held',
      'executionPosture',
      'provenance',
      'bindingId',
      'observedAt',
      'recordedAt',
      'contradictionIds',
    ]) {
      expect(names.has(name), name).toBe(true);
    }
    for (const name of ['providerFillRef', 'proposingPrincipalId', 'proposingPrincipalKind']) {
      expect(names.has(name), name).toBe(false);
    }
  });

  it('returns invalid-request without reading balances when its handler receives a principal that is not a human session', async () => {
    const [operation] = createBooksBalanceOperations({ reads: unusedReader, now: () => 0 });
    for (const principal of [agent(['books:read']), { kind: 'human-session' }]) {
      expect(await operation?.handler({}, principal)).toEqual({ kind: 'invalid-request' });
    }
  });
});
