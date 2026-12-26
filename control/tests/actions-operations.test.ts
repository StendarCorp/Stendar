import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  actionsOperationScopeSources,
  makeActionsOperationComposition,
} from '@stendar/control/actions/operations';
import { OperationContractBoundarySchema } from '@stendar/control/contracts';
import { assessOperationAvailability } from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { ownerDecidesEveryGrant } from './support/owner-decision.js';

const ownerDecisionOf = (access: object): unknown =>
  'ownerDecisionThrough' in access ? access.ownerDecisionThrough : undefined;

const unused = () => Effect.die(new Error('registration runs no program'));

const composition = () =>
  makeActionsOperationComposition({
    grantAuthorization: ownerDecidesEveryGrant,
    owner: {
      read: unused,
      readSnapshot: unused,
      listSnapshot: unused,
      recover: unused,
      observeRecordVersion: unused,
    },
    acceptProposal: unused,
    requestCancellation: unused,
    withdrawProposal: unused,
    restartHold: { read: unused, set: unused },
    now: () => 0,
  });

const agent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'a'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose', 'actions:read', 'actions:cancel'],
});

const human = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-1',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-08T11:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const actionsActive = [{ family: 'actions', status: 'active' as const, restoringUnit: null }];

const durableLifecycle = {
  recovery: { kind: 'idempotency-binding', binding: 'principal-operation-key', mismatch: 'reject' },
  wait: { kind: 'bounded-record-observation', maximumDurationMs: 30_000, disconnectEffect: 'none' },
  pagination: { kind: 'not-applicable' },
  freshness: { kind: 'not-applicable' },
};

describe('actions operation contracts', () => {
  it('every actions contract passes the operation contract boundary schema', () => {
    expect(actionsOperationScopeSources).toHaveLength(8);
    for (const contract of actionsOperationScopeSources) {
      expect(
        OperationContractBoundarySchema.safeParse(contract).success,
        contract.operationId,
      ).toBe(true);
    }
  });

  it('the eight canonical operations register under control.actions with exact contracts, version 2 for restart-hold clear and version 1 for the rest, and per-operation result profiles', () => {
    const registry = composition().registry;
    const expected = [
      'action.cancel',
      'action.list',
      'action.propose',
      'action.read',
      'action.restart-hold.clear',
      'action.restart-hold.read',
      'action.restart-hold.set',
      'action.withdraw',
    ];
    expect(registry.snapshot.operations.map((operation) => operation.operationId).sort()).toEqual(
      expected,
    );
    for (const operationId of expected) {
      expect(registry.describe(OperationIdSchema.parse(operationId))?.artifact).toMatchObject({
        owner: 'control.actions',
        contractVersion: operationId === 'action.restart-hold.clear' ? 2 : 1,
        capabilityFamily: 'actions',
        compatibility: { kind: 'exact' },
        access: {
          disclosureProfile: `${operationId}.result`,
          sizeBounds: { inputBytes: 16_384, outputBytes: 65_536 },
        },
      });
    }
  });

  it('proposal, cancellation, and withdrawal are durable operations recovered by idempotency binding with a bounded record wait', () => {
    const registry = composition().registry;
    const artifact = (operationId: string) =>
      registry.describe(OperationIdSchema.parse(operationId))?.artifact;

    expect(artifact('action.propose')).toMatchObject({
      execution: { kind: 'durable', idempotencyKey: 'required', callerRequestId: 'required' },
      stateEffect: { kind: 'inert-create' },
      access: { audience: 'any', principalClass: 'verified', requiredScopes: ['actions:propose'] },
      lifecycle: { ...durableLifecycle, cancellationRequest: { kind: 'not-applicable' } },
    });
    expect(artifact('action.cancel')).toMatchObject({
      execution: { kind: 'durable' },
      stateEffect: { kind: 'mutation' },
      access: { requiredScopes: ['actions:cancel'] },
      lifecycle: {
        ...durableLifecycle,
        cancellationRequest: { kind: 'request-only', providerConfirmationRequired: true },
      },
    });
    expect(artifact('action.withdraw')).toMatchObject({
      execution: { kind: 'durable' },
      stateEffect: { kind: 'mutation' },
      access: { requiredScopes: ['actions:cancel'] },
      lifecycle: { ...durableLifecycle, cancellationRequest: { kind: 'not-applicable' } },
    });
    expect(artifact('action.list')).toMatchObject({
      execution: { kind: 'immediate' },
      stateEffect: { kind: 'read' },
      access: { requiredScopes: ['actions:read'] },
      lifecycle: {
        pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
        freshness: { kind: 'observed-at' },
      },
    });
  });

  it('the actions scope sources yield exactly actions:cancel, actions:clear-restart-hold, actions:propose, and actions:read', () => {
    expect(
      [
        ...new Set(
          actionsOperationScopeSources.flatMap((contract) => contract.access.requiredScopes),
        ),
      ].sort(),
    ).toEqual(['actions:cancel', 'actions:clear-restart-hold', 'actions:propose', 'actions:read']);
  });

  it('setting the restart hold stays human-only, while reading and clearing it need actions:clear-restart-hold and clearing through an unrestricted link asks the owner each time', () => {
    const holdContracts = actionsOperationScopeSources.filter((contract) =>
      contract.operationId.startsWith('action.restart-hold.'),
    );

    expect(holdContracts.map((contract) => contract.operationId)).toEqual([
      'action.restart-hold.read',
      'action.restart-hold.set',
      'action.restart-hold.clear',
    ]);
    const [read, set, clear] = holdContracts;
    if (read === undefined || set === undefined || clear === undefined) {
      throw new Error('expected the three restart-hold contracts');
    }
    expect(set.access).toMatchObject({
      audience: 'human',
      principalClass: 'human-session',
      requiredScopes: [],
    });
    expect(ownerDecisionOf(set.access)).toBeUndefined();
    expect(ownerDecisionOf(read.access)).toBeUndefined();
    expect(ownerDecisionOf(clear.access)).toStrictEqual({
      association: 'unrestricted',
      ownerConfirms: 'always',
    });
    expect(read.access).toMatchObject({ linkedAgentRead: 'unrestricted' });
    expect('linkedAgentRead' in clear.access).toBe(false);
    for (const contract of [read, clear]) {
      expect(contract.access).toMatchObject({
        audience: 'any',
        principalClass: 'verified',
        requiredScopes: ['actions:clear-restart-hold'],
      });
    }
    const scopedAgent = VerifiedPrincipalContextSchema.parse({
      ...agent,
      scopes: [...agent.scopes, 'actions:clear-restart-hold'],
    });
    const member = VerifiedPrincipalContextSchema.parse({
      ...human,
      scopes: ['actions:clear-restart-hold'],
    });
    for (const contract of holdContracts) {
      expect(assessOperationAvailability(agent, contract, actionsActive).kind).not.toBe(
        'available',
      );
      expect(assessOperationAvailability(scopedAgent, contract, actionsActive).kind).toBe(
        contract === set ? 'hidden' : 'available',
      );
      expect(assessOperationAvailability(member, contract, actionsActive).kind).toBe('available');
    }
  });
});
