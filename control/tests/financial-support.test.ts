import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_POLICY_REVISION,
  PolicyRevisionDocumentSchema,
  evaluatePolicy,
} from '@stendar/control/authority/policy';
import { EffectFactsSchema, parseDecimal } from '@stendar/control/contracts';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditRecord,
  policyBudgetCapacityRequests,
  policyExpectationFrom,
} from '@stendar/control/coordination/financial-support';

const facts = EffectFactsSchema.parse({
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
  worstCaseNotional: '4.01',
  count: 1,
});

const anyMatch = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'any' },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const otherAccountMatch = { ...anyMatch, accounts: { kind: 'list', values: ['other-account'] } };

const budgetDocument = PolicyRevisionDocumentSchema.parse({
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'effect_rule',
      name: 'allow-everything',
      match: anyMatch,
      result: 'allow',
    },
    {
      kind: 'rolling_budget',
      name: 'daily-budget',
      match: anyMatch,
      windowMilliseconds: 86_400_000,
      maximumNotional: '10',
      onExceed: 'deny',
    },
    {
      kind: 'velocity',
      name: 'hourly-count',
      match: anyMatch,
      windowMilliseconds: 3_600_000,
      maximumCount: 5,
      onExceed: 'approval_required',
    },
    {
      kind: 'rolling_budget',
      name: 'other-account-budget',
      match: otherAccountMatch,
      windowMilliseconds: 86_400_000,
      maximumNotional: '1',
      onExceed: 'deny',
    },
  ],
});

describe('financial coordination support', () => {
  it('builds an audit record with a fresh aud_ identifier and the execution posture added to its evidence', () => {
    const first = financialAuditRecord({
      scope: 'default',
      eventType: FINANCIAL_AUDIT_EVENTS.planStored,
      actorId: 'agent-1',
      evidence: { planId: 'pln_1' },
      executionPosture: 'verification_fixture',
      recordedAt: '2026-10-08T12:00:00.000Z',
    });
    const second = financialAuditRecord({
      scope: 'default',
      eventType: FINANCIAL_AUDIT_EVENTS.planStored,
      actorId: 'agent-1',
      evidence: { planId: 'pln_1' },
      executionPosture: 'verification_fixture',
      recordedAt: '2026-10-08T12:00:00.000Z',
    });

    expect(first.id).toMatch(/^aud_[0-9a-f]{32}$/u);
    expect(second.id).toMatch(/^aud_[0-9a-f]{32}$/u);
    expect(second.id).not.toBe(first.id);
    expect(first).toStrictEqual({
      id: first.id,
      recordedAt: '2026-10-08T12:00:00.000Z',
      scope: 'default',
      eventType: 'action.plan.stored',
      actorId: 'agent-1',
      evidence: { planId: 'pln_1', executionPosture: 'verification_fixture' },
    });
  });

  it('keeps the audit evidence unchanged when no execution posture is given', () => {
    const record = financialAuditRecord({
      scope: 'default',
      eventType: FINANCIAL_AUDIT_EVENTS.emergencyStopped,
      actorId: null,
      evidence: { restrictionId: 'restriction-1' },
      recordedAt: '2026-10-08T12:00:00.000Z',
    });

    expect(record.evidence).toStrictEqual({ restrictionId: 'restriction-1' });
    expect(record.eventType).toBe('authority.emergency.stopped');
  });

  it('expresses the built-in policy result as revision 1, approval_required, no rule, and the default decision control', () => {
    const evaluation = evaluatePolicy({
      revision: BUILT_IN_POLICY_REVISION.revision,
      document: BUILT_IN_POLICY_REVISION.document,
      facts,
      budgets: {},
    });

    expect(policyExpectationFrom(evaluation)).toStrictEqual({
      revision: 1,
      decision: 'approval_required',
      ruleName: null,
      control: 'default_decision',
    });
  });

  it('expresses an exceeded budget result with the budget rule name and the raise_limit control', () => {
    const evaluation = evaluatePolicy({
      revision: 3,
      document: budgetDocument,
      facts,
      budgets: {
        'daily-budget': { notional: parseDecimal('6'), count: 1 },
        'hourly-count': { notional: parseDecimal('6'), count: 1 },
      },
    });

    expect(policyExpectationFrom(evaluation)).toStrictEqual({
      revision: 3,
      decision: 'deny',
      ruleName: 'daily-budget',
      control: 'raise_limit',
    });
  });

  it('requests one limitless policy_rule reservation per matching budget or velocity rule with the facts worst case and count', () => {
    expect(policyBudgetCapacityRequests({ document: budgetDocument, facts })).toStrictEqual([
      {
        capacity: { kind: 'policy_rule', ref: 'daily-budget' },
        notional: '4.01',
        count: 1,
      },
      {
        capacity: { kind: 'policy_rule', ref: 'hourly-count' },
        notional: '4.01',
        count: 1,
      },
    ]);
  });

  it('requests no reservation when no budget or velocity rule matches the facts', () => {
    expect(
      policyBudgetCapacityRequests({ document: BUILT_IN_POLICY_REVISION.document, facts }),
    ).toStrictEqual([]);
  });
});
