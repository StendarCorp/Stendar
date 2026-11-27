import { describe, expect, it } from 'vitest';
import { makeOperationRegistry } from '@stendar/control/contracts/assembly';
import { createGovernanceOperations } from '@stendar/control/governance/operations';
import type { GovernanceAcknowledgmentRecords } from '@stendar/control/governance';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';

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

describe('governance acknowledgment operation', () => {
  it('registers a human read whose output schema has no verifier, salt, or secret fields', () => {
    const records = new Proxy({} as object, {
      get: () => () => {
        throw new Error('registration does not list acknowledgments');
      },
    }) as GovernanceAcknowledgmentRecords;
    const registry = makeOperationRegistry(createGovernanceOperations({ records }), {
      mintCatalogRevision: () => 'catalog_governance_acknowledgments',
    });
    expect(registry.snapshot.operations.map((operation) => operation.operationId)).toEqual([
      'governance.acknowledgments.list',
    ]);
    expect(
      registry.describe(OperationIdSchema.parse('governance.acknowledgments.list'))?.artifact,
    ).toMatchObject({
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'read' },
      access: { audience: 'human', principalClass: 'human-session' },
    });
    const names = propertyNames(
      registry.describe(OperationIdSchema.parse('governance.acknowledgments.list'))
        ?.outputJsonSchema,
    );
    expect(names.has('verifier')).toBe(false);
    expect(names.has('salt')).toBe(false);
    expect(names.has('secret')).toBe(false);
  });
});
