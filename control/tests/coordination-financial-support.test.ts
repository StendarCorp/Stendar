import { afterEach, describe, expect, it } from 'vitest';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import { reserveCapacity } from '@stendar/control/authority/reservations/assembly';
import { EffectFactsSchema, parseDecimal } from '@stendar/control/contracts';
import {
  evaluateCurrentPolicy,
  proposerCredentialCurrent,
} from '@stendar/control/coordination/financial-support';
import {
  createCredentialOwner,
  credentialId,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const dayMilliseconds = 86_400_000;
const reservingAction = `act_${'a'.repeat(32)}`;
const otherAction = `act_${'b'.repeat(32)}`;

const facts = (worstCaseNotional: string) =>
  EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'default',
    accountId: 'venue-account-1',
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId: 'verification-venue',
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional,
    count: 1,
  });

const anyMatch = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const acceptPolicyDocument = (harness: FinancialHarness, document: unknown) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document,
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'c'.repeat(32)}`),
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'policy',
        proposal,
        revisionDigest: controlChangeRevisionDigest(proposal),
        disclosureDigest: controlChangeDisclosureDigest(proposal),
        expiresAt: iso(financialStart + 900_000),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-policy-change',
        assignment: null,
      },
    });
  });

const reserve = (
  harness: FinancialHarness,
  input: { readonly actionId: string; readonly ref: string; readonly notional: string },
) =>
  harness.write((context) => {
    const result = reserveCapacity(context, {
      access: harness.access,
      actionId: input.actionId,
      requests: [
        {
          capacity: { kind: 'policy_rule', ref: input.ref },
          notional: parseDecimal(input.notional),
          count: 1,
        },
      ],
      now: financialStart,
      recordedAt: iso(financialStart),
    });
    if (result.kind !== 'reserved') throw new Error('expected the reservation to be held');
  });

const evaluate = (
  harness: FinancialHarness,
  input: {
    readonly worstCaseNotional: string;
    readonly excludeActionId?: string;
    readonly pinnedRevision?: number;
  },
) =>
  harness.write((context) => {
    const policy = evaluateCurrentPolicy(context, {
      access: harness.access,
      facts: facts(input.worstCaseNotional),
      pinnedRevision: input.pinnedRevision ?? null,
      excludeActionId: input.excludeActionId ?? null,
      nowMilliseconds: financialStart + 60_000,
    });
    if (policy.kind !== 'evaluated') throw new Error(`expected open limits, got ${policy.kind}`);
    return policy;
  });

const budgetDocument = {
  defaultDecision: 'allow',
  rules: [
    {
      kind: 'rolling_budget',
      name: 'daily-budget',
      match: anyMatch,
      windowMilliseconds: dayMilliseconds,
      maximumNotional: '10',
      onExceed: 'deny',
    },
  ],
};

afterEach(removeFinancialDatabases);

describe('current policy evaluation with rolling budget totals', () => {
  it('applies the budget rule onExceed when active reservations plus the worst case exceed the rolling budget', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, budgetDocument);
      await reserve(harness, { actionId: reservingAction, ref: 'daily-budget', notional: '6' });

      const { evaluation } = await evaluate(harness, { worstCaseNotional: '4.01' });

      expect(evaluation).toMatchObject({
        revision: 2,
        decision: 'deny',
        determiningReason: { ruleName: 'daily-budget', control: { kind: 'raise_limit' } },
      });
    });
  });

  it('allows a worst case that brings the reserved total exactly to the rolling budget', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, budgetDocument);
      await reserve(harness, { actionId: reservingAction, ref: 'daily-budget', notional: '6' });

      const { evaluation } = await evaluate(harness, { worstCaseNotional: '4' });

      expect(evaluation).toMatchObject({ revision: 2, decision: 'allow' });
    });
  });

  it('leaves the excluded action reservation out of the budget total so the same facts get the default decision', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, budgetDocument);
      await reserve(harness, { actionId: reservingAction, ref: 'daily-budget', notional: '6' });

      const { evaluation } = await evaluate(harness, {
        worstCaseNotional: '4.01',
        excludeActionId: reservingAction,
      });

      expect(evaluation).toMatchObject({
        revision: 2,
        decision: 'allow',
        determiningReason: { ruleName: null, control: { kind: 'default_decision' } },
      });
    });
  });

  it('still counts the reservations of actions other than the excluded one', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, budgetDocument);
      await reserve(harness, { actionId: reservingAction, ref: 'daily-budget', notional: '6' });

      const { evaluation } = await evaluate(harness, {
        worstCaseNotional: '4.01',
        excludeActionId: otherAction,
      });

      expect(evaluation.decision).toBe('deny');
    });
  });

  it('applies the velocity rule onExceed when reserved counts reach the maximum count', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, {
        defaultDecision: 'allow',
        rules: [
          {
            kind: 'velocity',
            name: 'one-per-hour',
            match: anyMatch,
            windowMilliseconds: 3_600_000,
            maximumCount: 1,
            onExceed: 'approval_required',
          },
        ],
      });
      await reserve(harness, { actionId: reservingAction, ref: 'one-per-hour', notional: '1' });

      const { evaluation } = await evaluate(harness, { worstCaseNotional: '1' });

      expect(evaluation).toMatchObject({
        decision: 'approval_required',
        determiningReason: { ruleName: 'one-per-hour', control: { kind: 'raise_limit' } },
      });
    });
  });

  it('evaluates a pinned revision instead of the active one and returns the evaluated document', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, budgetDocument);
      await reserve(harness, { actionId: reservingAction, ref: 'daily-budget', notional: '6' });

      const pinned = await evaluate(harness, { worstCaseNotional: '4.01', pinnedRevision: 1 });

      expect(pinned.evaluation).toMatchObject({ revision: 1, decision: 'approval_required' });
      expect(pinned.document).toStrictEqual({ defaultDecision: 'approval_required', rules: [] });
    });
  });

  it('throws a TypeError for a pinned revision that is not stored', async () => {
    await withFinancialDatabase(async (harness) => {
      await expect(
        evaluate(harness, { worstCaseNotional: '1', pinnedRevision: 2 }),
      ).rejects.toThrow(TypeError);
    });
  });
});

const issueAgentCredential = (harness: FinancialHarness) =>
  harness.write((context) => {
    const issued = createCredentialOwner({
      access: harness.access,
      scopes: ['identity.read', 'audit.read'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: 'Ledger agent',
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference('decision-1'),
      scopes: ['identity.read'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + dayMilliseconds),
    });
    if (issued.kind !== 'issued') throw new Error(`expected issuance ${issued.kind}`);
    return credentialId(issued.credential.id);
  });

const credentialCurrent = (
  harness: FinancialHarness,
  input: {
    readonly credentialId: string | null;
    readonly revocationVersion: number | null;
    readonly nowMilliseconds?: number;
  },
) =>
  harness.write((context) =>
    proposerCredentialCurrent(context, {
      access: harness.access,
      credentialId: input.credentialId,
      revocationVersion: input.revocationVersion,
      nowMilliseconds: input.nowMilliseconds ?? financialStart + 60_000,
    }),
  );

describe('proposer credential currency', () => {
  it('treats a proposal without a proposer credential as current', async () => {
    await withFinancialDatabase(async (harness) => {
      expect(
        await credentialCurrent(harness, { credentialId: null, revocationVersion: null }),
      ).toBe(true);
    });
  });

  it('treats an unrevoked credential at its stored revocation version before expiry as current', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentCredential(harness);

      expect(await credentialCurrent(harness, { credentialId: issued, revocationVersion: 1 })).toBe(
        true,
      );
    });
  });

  it('treats an unknown credential as not current', async () => {
    await withFinancialDatabase(async (harness) => {
      expect(
        await credentialCurrent(harness, {
          credentialId: `ncr_${'d'.repeat(32)}`,
          revocationVersion: 1,
        }),
      ).toBe(false);
    });
  });

  it('treats a revoked credential as not current', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentCredential(harness);
      await harness.write((context) => {
        const revoked = createCredentialOwner({
          access: harness.access,
          scopes: ['identity.read', 'audit.read'],
        }).revokeCredential(context, {
          credentialId: issued,
          actor: { kind: 'human', humanId: enrolledHuman },
          revokedAt: iso(financialStart + 1_000),
        });
        if (revoked.kind !== 'revoked') throw new Error(`expected revocation ${revoked.kind}`);
      });

      expect(await credentialCurrent(harness, { credentialId: issued, revocationVersion: 1 })).toBe(
        false,
      );
      expect(await credentialCurrent(harness, { credentialId: issued, revocationVersion: 2 })).toBe(
        false,
      );
    });
  });

  it('treats an unrevoked credential whose stored revocation version has moved past the presented one as not current', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentCredential(harness);
      await harness.execute(
        'UPDATE stendar_identity_credentials SET revocation_version = revocation_version + 1 WHERE id = ?',
        [issued],
      );

      expect(await credentialCurrent(harness, { credentialId: issued, revocationVersion: 1 })).toBe(
        false,
      );
      expect(await credentialCurrent(harness, { credentialId: issued, revocationVersion: 2 })).toBe(
        true,
      );
    });
  });

  it('treats a credential as not current from its expiry instant onward', async () => {
    await withFinancialDatabase(async (harness) => {
      const issued = await issueAgentCredential(harness);
      const expiry = financialStart + dayMilliseconds;

      expect(
        await credentialCurrent(harness, {
          credentialId: issued,
          revocationVersion: 1,
          nowMilliseconds: expiry - 1,
        }),
      ).toBe(true);
      expect(
        await credentialCurrent(harness, {
          credentialId: issued,
          revocationVersion: 1,
          nowMilliseconds: expiry,
        }),
      ).toBe(false);
    });
  });
});
