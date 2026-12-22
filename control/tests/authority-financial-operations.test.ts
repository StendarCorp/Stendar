import { describe, expect, it } from 'vitest';
import { OperationContractBoundarySchema, defineOperation } from '@stendar/control/contracts';
import { makeOperationRegistry } from '@stendar/control/contracts/assembly';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  emergencyResumeContract,
  emergencyStopContract,
  financialAuthorityOperationScopeSources,
} from '@stendar/control/authority/financial-operations';

const families = {
  'authority.emergency.stop': 'authority',
  'authority.emergency.resume': 'authority',
  'authority.emergency.list': 'authority',
  'authority.emergency.self-stop.enable': 'authority',
  'authority.emergency.self-stop.disable': 'authority',
  'authority.emergency.grant.revoke': 'authority',
  'authority.approval-settings.read': 'authority',
  'authority.approval-settings.set': 'authority',
  'authority.policy.read': 'policy',
  'authority.standing-authorization.list': 'standing-authorizations',
  'authority.standing-authorization.revoke': 'standing-authorizations',
  'authority.proposal-card.read': 'authority',
  'authority.proposal-card.answer': 'authority',
  'authority.card-approval-cap.read': 'authority',
  'authority.card-approval-cap.set': 'authority',
  'authority.agent-card-approvals.list': 'authority',
  'authority.agent-card-approvals.set': 'authority',
} as const;

const humanOnly = [
  'authority.emergency.resume',
  'authority.emergency.self-stop.enable',
  'authority.emergency.self-stop.disable',
  'authority.emergency.grant.revoke',
  'authority.approval-settings.read',
  'authority.approval-settings.set',
  'authority.standing-authorization.revoke',
  'authority.card-approval-cap.read',
  'authority.card-approval-cap.set',
  'authority.agent-card-approvals.list',
  'authority.agent-card-approvals.set',
];

const agentOnly = ['authority.proposal-card.read', 'authority.proposal-card.answer'];

describe('financial authority operation contracts', () => {
  it('pass the operation contract boundary schema for the seventeen canonical financial authority operations', () => {
    expect(financialAuthorityOperationScopeSources.map((contract) => contract.operationId)).toEqual(
      Object.keys(families).map((operationId) => OperationIdSchema.parse(operationId)),
    );
    for (const contract of financialAuthorityOperationScopeSources) {
      expect(
        OperationContractBoundarySchema.safeParse(contract).success,
        contract.operationId,
      ).toBe(true);
    }
  });

  it('require only the standing-authorizations:read scope and the card scope for the two card operations', () => {
    expect(
      financialAuthorityOperationScopeSources.flatMap((contract) => contract.access.requiredScopes),
    ).toEqual([
      'standing-authorizations:read',
      'actions:approve-on-card',
      'actions:approve-on-card',
    ]);
  });

  it('declare each operation in its canonical capability family, owned by control.authority with exact version bounds', () => {
    for (const contract of financialAuthorityOperationScopeSources) {
      expect(contract, contract.operationId).toMatchObject({
        owner: 'control.authority',
        contractVersion: ['authority.emergency.stop', 'authority.emergency.resume'].includes(
          contract.operationId,
        )
          ? 2
          : 1,
        capabilityFamily: families[contract.operationId as keyof typeof families],
        compatibility: { kind: 'exact' },
        access: {
          disclosureProfile: `${contract.operationId}.result`,
          sizeBounds: { inputBytes: 16_384, outputBytes: 65_536 },
        },
      });
    }
  });

  it('declare the standing authorization list as a paged read with an opaque, principal-scoped, expiring cursor', () => {
    expect(
      financialAuthorityOperationScopeSources.find(
        (contract) => contract.operationId === 'authority.standing-authorization.list',
      ),
    ).toMatchObject({
      stateEffect: { kind: 'read' },
      lifecycle: {
        pagination: { kind: 'opaque-cursor', scopedToPrincipal: true, expiring: true },
        freshness: { kind: 'observed-at' },
      },
    });
  });

  it('restrict resume, settings, the card cap, agent card approvals, and revocation to a human session, and the card operations to an agent, while every other operation admits any verified principal', () => {
    for (const contract of financialAuthorityOperationScopeSources) {
      const access = humanOnly.includes(contract.operationId)
        ? { audience: 'human', principalClass: 'human-session' }
        : agentOnly.includes(contract.operationId)
          ? { audience: 'non-human', principalClass: 'agent-or-automation' }
          : { audience: 'any', principalClass: 'verified' };
      expect(contract.access, contract.operationId).toMatchObject(access);
    }
  });

  it('accept stop and resume durably with an idempotency key while every other operation runs immediately', () => {
    for (const contract of financialAuthorityOperationScopeSources) {
      const durable =
        contract.operationId === 'authority.emergency.stop' ||
        contract.operationId === 'authority.emergency.resume';
      expect(contract.execution, contract.operationId).toStrictEqual(
        durable
          ? { kind: 'durable', idempotencyKey: 'required', callerRequestId: 'required' }
          : { kind: 'immediate' },
      );
    }
  });

  it('register durable stop and resume in the operation registry with no bounded wait or recovery query', () => {
    const unused = async (): Promise<never> => {
      throw new Error('handler not invoked');
    };
    expect(
      makeOperationRegistry([
        defineOperation({ contract: emergencyStopContract, handler: unused }),
        defineOperation({ contract: emergencyResumeContract, handler: unused }),
      ]).snapshot.operations.map((operation) => operation.operationId),
    ).toStrictEqual(['authority.emergency.resume', 'authority.emergency.stop']);
  });
});
