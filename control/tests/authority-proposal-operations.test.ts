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
} from '@stendar/control/contracts/domain-envelopes';
import {
  createProposalOperations,
  proposalOperationScopeSources,
  type ProposalOperationDependencies,
} from '@stendar/control/authority/financial-operations';
import { matching } from '../../tests/matchers.js';

const operationIds = [
  'authority.proposal-decision.begin',
  'authority.proposal-decision.approve',
  'authority.proposal-decision.decline',
  'authority.proposal-routing.retry',
  'authority.proposal-assignments.list',
].map((operationId) => OperationIdSchema.parse(operationId));

const unusedDependencies = new Proxy({} as object, {
  get: () => () => {
    throw new Error('registration runs no proposal program');
  },
}) as ProposalOperationDependencies;

const authorityActive = [{ family: 'authority', status: 'active' as const, restoringUnit: null }];

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-11-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose', 'actions:read'],
});

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-08T12:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

describe('authority proposal operation contracts', () => {
  it('pass the operation contract boundary schema for the five canonical proposal operations', () => {
    expect(proposalOperationScopeSources.map((contract) => contract.operationId)).toEqual(
      operationIds,
    );
    for (const contract of proposalOperationScopeSources) {
      expect(
        OperationContractBoundarySchema.safeParse(contract).success,
        contract.operationId,
      ).toBe(true);
    }
  });

  it('declare every proposal operation human-only, unscoped, immediate, and exact in the authority family', () => {
    for (const contract of proposalOperationScopeSources) {
      expect(contract, contract.operationId).toMatchObject({
        owner: 'control.authority',
        contractVersion: 1,
        capabilityFamily: 'authority',
        compatibility: { kind: 'exact' },
        execution: { kind: 'immediate' },
        access: {
          audience: 'human',
          principalClass: 'human-session',
          requiredScopes: [],
          disclosureProfile: `${contract.operationId}.result`,
          sizeBounds: { inputBytes: 16_384, outputBytes: 65_536 },
        },
      });
    }
  });

  it('publish lossless schemas, so the registry accepts all five operations', () => {
    const registry = makeOperationRegistry(
      createProposalOperations(unusedDependencies) as readonly OperationDefinition[],
      { mintCatalogRevision: () => 'catalog_authority_proposals' },
    );
    expect(registry.snapshot.operations.map((operation) => operation.operationId)).toEqual(
      matching.arrayContaining(operationIds),
    );
    expect(registry.snapshot.operations).toHaveLength(operationIds.length);
  });

  it('hide every proposal operation from a non-human principal while a human session sees it available', () => {
    for (const contract of proposalOperationScopeSources) {
      expect(assessOperationAvailability(agent, contract, authorityActive).kind).toBe('hidden');
      expect(assessOperationAvailability(human, contract, authorityActive).kind).toBe('available');
    }
  });
});
