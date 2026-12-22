import { describe, expect, it } from 'vitest';
import { OperationContractBoundarySchema, defineOperation } from '@stendar/control/contracts';
import { makeOperationRegistry } from '@stendar/control/contracts/assembly';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  emergencyResumeContract,
  emergencyStopContract,
  financialAuthorityOperationScopeSources,
} from '@stendar/control/authority/financial-operations';

const ownerDecisionOf = (access: object): unknown =>
  'ownerDecisionThrough' in access ? access.ownerDecisionThrough : undefined;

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
  'authority.emergency.self-stop.disable',
  'authority.emergency.grant.revoke',
  'authority.standing-authorization.revoke',
];

const ownerDecidedThroughLink = {
  'authority.emergency.resume': { association: 'unrestricted', ownerConfirms: 'always' },
  'authority.emergency.self-stop.enable': {
    association: 'unrestricted',
    ownerConfirms: 'when-it-raises-the-caller',
  },
  'authority.approval-settings.set': {
    association: 'unrestricted',
    ownerConfirms: 'when-it-raises-the-caller',
  },
  'authority.card-approval-cap.set': {
    association: 'unrestricted',
    ownerConfirms: 'when-it-raises-the-caller',
  },
  'authority.agent-card-approvals.set': {
    association: 'unrestricted',
    ownerConfirms: 'when-it-raises-the-caller',
  },
} as const;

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

  it('require one scope per kind of owner decision, on the decision and on the read it needs, besides the standing-authorizations:read scope and the card scope for the two card operations', () => {
    expect(
      financialAuthorityOperationScopeSources.flatMap((contract) => contract.access.requiredScopes),
    ).toEqual([
      'emergency:request-resume',
      'emergency:enable-self-stop',
      'approvals:set-settings',
      'approvals:set-settings',
      'standing-authorizations:read',
      'actions:approve-on-card',
      'actions:approve-on-card',
      'approvals:set-card-cap',
      'approvals:set-card-cap',
      'approvals:set-agent-card-approvals',
      'approvals:set-agent-card-approvals',
    ]);
  });

  it('declare each operation in its canonical capability family, owned by control.authority with exact version 1 bounds', () => {
    for (const contract of financialAuthorityOperationScopeSources) {
      expect(contract, contract.operationId).toMatchObject({
        owner: 'control.authority',
        contractVersion: 1,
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

  it('restrict self-stop disable and revocation to a human session and the card operations to an agent, let a linked agent make exactly the five owner decisions, and admit any verified principal to every other operation', () => {
    for (const contract of financialAuthorityOperationScopeSources) {
      const access = humanOnly.includes(contract.operationId)
        ? { audience: 'human', principalClass: 'human-session' }
        : agentOnly.includes(contract.operationId)
          ? { audience: 'non-human', principalClass: 'agent-or-automation' }
          : { audience: 'any', principalClass: 'verified' };
      expect(contract.access, contract.operationId).toMatchObject(access);
      const decided: Readonly<Record<string, unknown>> = ownerDecidedThroughLink;
      expect(ownerDecisionOf(contract.access), contract.operationId).toStrictEqual(
        decided[contract.operationId],
      );
    }
  });

  it("let an agent read the settings behind the owner decisions only through the owner's unrestricted link", () => {
    const linkedReads = [
      'authority.approval-settings.read',
      'authority.card-approval-cap.read',
      'authority.agent-card-approvals.list',
    ];
    for (const contract of financialAuthorityOperationScopeSources) {
      const linkedRead =
        'linkedAgentRead' in contract.access ? contract.access.linkedAgentRead : undefined;
      expect(linkedRead, contract.operationId).toBe(
        linkedReads.includes(contract.operationId) ? 'unrestricted' : undefined,
      );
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
