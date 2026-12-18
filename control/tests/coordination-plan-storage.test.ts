import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { PlanBuild, PlanDraft } from '@stendar/control/actions';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { EffectFactsSchema } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['exchange:plan'],
});

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-plan-storage',
  sessionId: 'session-1',
  authenticatedAt: '2026-10-08T11:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const envelope = { side: 'buy', quantity: '10', accountId: 'venue-account-1' };
const envelopeDigest = sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}');
const validUntil = iso(financialStart + 900_000);

const draft = (overrides: Partial<PlanDraft> = {}): PlanDraft => ({
  effectType: 'exchange',
  envelope,
  digest: envelopeDigest,
  effectFacts: EffectFactsSchema.parse({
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
    worstCaseNotional: '100.5',
    count: 1,
  }),
  preview: { summary: 'Buy 10 VTK' },
  executionPosture: 'verification_fixture',
  validUntil,
  ...overrides,
});

const recordingBuild = (result: ReturnType<PlanBuild>) => {
  const calls: number[] = [];
  const build: PlanBuild = (nowMilliseconds) => {
    calls.push(nowMilliseconds);
    return result;
  };
  return { build, calls };
};

const storeWith = (harness: FinancialHarness, principal: unknown, build: PlanBuild) =>
  Effect.runPromise(
    Effect.result(
      makePlanStorage({
        resource: harness.resource,
        access: harness.access,
        clock: harness.clock,
      })(principal, build),
    ),
  );

const succeeded = async (attempt: ReturnType<typeof storeWith>) => {
  const result = await attempt;
  if (result._tag !== 'Success') throw new Error('expected plan storage to complete');
  return result.success;
};

const planRows = (harness: FinancialHarness) =>
  harness.query('SELECT * FROM stendar_actions_plans');

const auditRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records',
  );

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

afterEach(removeFinancialDatabases);

describe('plan storage coordinated transition', () => {
  it('commits the stored plan and exactly one action.plan.stored audit record carrying the execution posture together', async () => {
    await withFinancialDatabase(async (harness) => {
      const { build, calls } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await succeeded(storeWith(harness, agent, build));

      expect(calls).toStrictEqual([financialStart]);
      if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
      expect(result.plan).toMatchObject({
        principalKind: 'agent',
        principalId: 'agent-1',
        workspaceId: 'default',
        digest: envelopeDigest,
        validUntil,
        createdAt: iso(financialStart),
      });
      expect(result.policyExpectation).toStrictEqual({
        revision: 1,
        decision: 'approval_required',
        ruleName: null,
        control: 'default_decision',
      });
      const plans = await planRows(harness);
      expect(plans.map((row) => row.id)).toStrictEqual([result.plan.id]);
      const audits = await auditRows(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'action.plan.stored',
        actor_id: 'agent-1',
        recorded_at: iso(financialStart),
      });
      expect(JSON.parse(String(audits[0]?.evidence_json))).toStrictEqual({
        planId: result.plan.id,
        digest: envelopeDigest,
        effectType: 'exchange',
        validUntil,
        policyExpectation: {
          revision: 1,
          decision: 'approval_required',
          ruleName: null,
          control: 'default_decision',
        },
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'agent-1', subjectCredentialIds: [] },
      });
    });
  });

  it('attributes a plan stored by a human session to the human ID', async () => {
    await withFinancialDatabase(async (harness) => {
      const { build } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await succeeded(storeWith(harness, human, build));

      if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
      expect(result.plan).toMatchObject({ principalKind: 'human', principalId: 'human-1' });
      expect((await auditRows(harness))[0]).toMatchObject({ actor_id: 'human-1' });
    });
  });

  it('leaves no plan row and no audit record when a storage fault hits the audit append', async () => {
    await withFinancialDatabase(async (harness) => {
      await harness.execute(
        "CREATE TRIGGER fail_plan_stored_audit BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      const { build } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await storeWith(harness, agent, build);

      if (result._tag !== 'Failure') throw new Error('expected plan storage to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await planRows(harness)).toStrictEqual([]);
      expect(await auditRows(harness)).toStrictEqual([]);
    });
  });

  it('writes neither a plan nor an audit record when the build is blocked', async () => {
    await withFinancialDatabase(async (harness) => {
      const blocker = { code: 'EXECUTION_BINDING_UNKNOWN', message: 'no binding' };
      const { build } = recordingBuild({ kind: 'blocked', blocker });

      const result = await succeeded(storeWith(harness, agent, build));

      expect(result).toStrictEqual({ kind: 'blocked', blocker });
      expect(await planRows(harness)).toStrictEqual([]);
      expect(await auditRows(harness)).toStrictEqual([]);
    });
  });

  it('rejects a draft whose digest does not match its envelope and writes neither a plan nor an audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const insertionOrderDigest = sha256(
        '{"side":"buy","quantity":"10","accountId":"venue-account-1"}',
      );
      const { build } = recordingBuild({
        kind: 'plan',
        draft: draft({ digest: insertionOrderDigest }),
      });

      const result = await succeeded(storeWith(harness, agent, build));

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'digest_mismatch' });
      expect(await planRows(harness)).toStrictEqual([]);
      expect(await auditRows(harness)).toStrictEqual([]);
    });
  });

  it('rejects an unverified principal without building or writing anything', async () => {
    await withFinancialDatabase(async (harness) => {
      const { build, calls } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await succeeded(
        storeWith(harness, { kind: 'agent', id: 'agent-1', workspaceId: 'default' }, build),
      );

      expect(result).toStrictEqual({ kind: 'rejected', reason: 'invalid_principal' });
      expect(calls).toStrictEqual([]);
      expect(await planRows(harness)).toStrictEqual([]);
      expect(await auditRows(harness)).toStrictEqual([]);
    });
  });

  it('returns the clock report without calling the build or writing when trusted time is uncertain', async () => {
    await withFinancialDatabase(async (harness) => {
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;
      const { build, calls } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await succeeded(storeWith(harness, agent, build));

      expect(result).toStrictEqual({
        kind: 'clock_uncertain',
        clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 600_000 },
      });
      expect(calls).toStrictEqual([]);
      expect(await planRows(harness)).toStrictEqual([]);
      expect(await auditRows(harness)).toStrictEqual([]);
    });
  });

  it('reports revision 2, allow, and the allowing rule after an accepted policy change allows the account', async () => {
    await withFinancialDatabase(async (harness) => {
      await acceptPolicyDocument(harness, {
        defaultDecision: 'approval_required',
        rules: [
          {
            kind: 'effect_rule',
            name: 'allow-venue-account',
            match: {
              effectTypes: { kind: 'any' },
              accounts: { kind: 'list', values: ['venue-account-1'] },
              instruments: { kind: 'any' },
              sides: { kind: 'any' },
              executionPostures: { kind: 'any' },
            },
            result: 'allow',
          },
        ],
      });
      const { build } = recordingBuild({ kind: 'plan', draft: draft() });

      const result = await succeeded(storeWith(harness, agent, build));

      if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
      expect(result.policyExpectation).toStrictEqual({
        revision: 2,
        decision: 'allow',
        ruleName: 'allow-venue-account',
        control: 'policy_rule',
      });
      const audits = await auditRows(harness);
      expect(JSON.parse(String(audits[0]?.evidence_json))).toMatchObject({
        policyExpectation: result.policyExpectation,
      });
    });
  });
});
