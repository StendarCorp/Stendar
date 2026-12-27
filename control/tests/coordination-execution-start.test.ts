import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ActionCoverage,
  EffectExecutionPort,
  ExecutionPortCatalog,
  PlanDraft,
  StoredPlan,
} from '@stendar/control/actions';
import {
  createActionRecord,
  transitionAction,
  type ActionRow,
} from '@stendar/control/actions/assembly';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import {
  CapabilityControlsDocumentSchema,
  type CapabilityControlField,
  type CapabilityControlsDocument,
  type LiveControlFacts,
} from '@stendar/control/authority/capability-controls';
import {
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  applyAcceptedCapabilityControls,
  narrowCapabilityControls,
} from '@stendar/control/authority/capability-controls/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { recordStopEvent } from '@stendar/control/authority/emergency/assembly';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import {
  capacityTotals,
  commitActualUsage,
  listActiveReservations,
  releaseReservations,
} from '@stendar/control/authority/reservations/assembly';
import {
  StandingAuthorizationDocumentSchema,
  standingAuthorizationId,
} from '@stendar/control/authority/standing-authorizations';
import {
  applyAcceptedStandingAuthorization,
  readStandingAuthorization,
  revokeStandingAuthorization,
} from '@stendar/control/authority/standing-authorizations/assembly';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  disableValuationParity,
} from '@stendar/control/authority/valuation-settings/assembly';
import { DecimalSchema, EffectFactsSchema } from '@stendar/control/contracts';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  makeExecutionStart,
  type ExecutionStartDependencies,
  type ExecutionStartInput,
} from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import {
  StorageTransactionError,
  runtimeInstanceId,
  type TransactionContext,
} from '@stendar/control/resources';
import { whileOpen } from './support/open-limits.js';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
  withItsApproval,
} from './support/coordination-financial-harness.js';
import { matching } from '../../tests/matchers.js';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'worker-instance-1';
const runtimeInstance = 'runtime-execution-start';
const validUntil = financialStart + 900_000;

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'a'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose'],
});

const order = {
  envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
  digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
};

const draft = (worstCaseNotional: string): PlanDraft => ({
  effectType: 'exchange',
  envelope: order.envelope,
  digest: order.digest,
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
    worstCaseNotional,
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil: iso(validUntil),
});

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: 'Debits venue-account-1',
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const exchangeMaterialDigest = sha256(
  '{"consequences":"Debits venue-account-1","effectType":"exchange","expiresAt":"2026-10-08T12:15:00.000Z","feeExplanation":"No fee","lines":[{"disclosureClass":"identifier","label":"Account","value":"venue-account-1"}],"revision":"decision-material.v1","title":"Buy VTK"}',
);

const executionStart = (harness: FinancialHarness) =>
  makeExecutionStart({
    resource: harness.resource,
    access: harness.access,
    clock: harness.clock,
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId: runtimeInstance,
  });

const attemptStart = (harness: FinancialHarness, input: ExecutionStartInput) =>
  Effect.runPromise(Effect.result(executionStart(harness).startExecution(input)));

const start = async (harness: FinancialHarness, input: ExecutionStartInput) => {
  const result = await attemptStart(harness, input);
  if (result._tag !== 'Success') throw new Error('expected execution start to complete');
  return result.success;
};

const release = (harness: FinancialHarness, actionId: string) =>
  Effect.runPromise(executionStart(harness).releaseExecutionStart({ actionId }));

const setClock = (harness: FinancialHarness, milliseconds: number): void => {
  harness.readings.wallClockMilliseconds = milliseconds;
  harness.readings.monotonicMilliseconds = milliseconds;
};

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

const startWorker = (harness: FinancialHarness): Promise<Fence> =>
  harness.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(harness),
      instanceId: workerInstance,
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  }));

const advanceGeneration = async (harness: FinancialHarness, fence: Fence): Promise<Fence> => ({
  admissionEpoch: fence.admissionEpoch,
  executionGeneration: await harness.write((context) =>
    advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(workerInstance),
      recordedAt: iso(financialStart),
    }),
  ),
});

const startInput = (action: ActionRow, fence: Fence): ExecutionStartInput => ({
  actionId: action.record.id,
  admissionEpoch: fence.admissionEpoch,
  executionGeneration: fence.executionGeneration,
  instanceId: workerInstance,
});

const storedPlan = async (harness: FinancialHarness, worstCaseNotional: string) => {
  const result = await Effect.runPromise(
    makePlanStorage({ resource: harness.resource, access: harness.access, clock: harness.clock })(
      agent,
      () => ({ kind: 'plan', draft: draft(worstCaseNotional) }),
    ),
  );
  if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
  return result.plan;
};

const createAction = async (
  harness: FinancialHarness,
  input: {
    readonly plan: StoredPlan;
    readonly state: 'scheduled' | 'awaiting_approval';
    readonly coverage: ActionCoverage;
    readonly coverageCutoff: number;
  },
) =>
  withItsApproval(
    harness,
    await harness.write((context) =>
      createActionRecord(context, {
        access: harness.access,
        plan: input.plan,
        principal: agent,
        callerRequestId: 'caller-execution-start',
        coverageCutoff: input.coverageCutoff,
        acceptedPolicyRevision: 1,
        explanation: null,
        initial: {
          state: input.state,
          terminalCause: null,
          pendingReason: null,
          coverage: input.coverage,
        },
        recordedAt: iso(financialStart),
      }),
    ),
  );

const scheduledAction = async (
  harness: FinancialHarness,
  input: {
    readonly worstCaseNotional: string;
    readonly coverage: ActionCoverage;
    readonly coverageCutoff: number;
  },
) =>
  createAction(harness, {
    plan: await storedPlan(harness, input.worstCaseNotional),
    state: 'scheduled',
    coverage: input.coverage,
    coverageCutoff: input.coverageCutoff,
  });

const humanApprovedAction = async (
  harness: FinancialHarness,
  input: {
    readonly approvalValidity: ActionRow['approvalValidity'];
    readonly pinnedPolicyRevision: number | null;
  },
) => {
  const pending = await createAction(harness, {
    plan: await storedPlan(harness, '6'),
    state: 'awaiting_approval',
    coverage: { kind: 'human_approval' },
    coverageCutoff: 0,
  });
  return harness.write((context) =>
    transitionAction(context, {
      access: harness.access,
      actionId: pending.record.id,
      expectedVersion: pending.record.version,
      next: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        approvalValidity: input.approvalValidity,
        pinnedPolicyRevision: input.pinnedPolicyRevision,
      },
      recordedAt: iso(financialStart),
    }),
  );
};

const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'execution-start-route',
    }),
  );

const acceptPolicyDocument = (
  harness: FinancialHarness,
  input: { readonly expectedRevision: number; readonly document: unknown },
) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: input.expectedRevision,
      document: input.document,
    });
    if (proposal.kind !== 'change_policy') throw new Error('expected a policy change proposal');
    applyAcceptedPolicyChange(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${String(input.expectedRevision).repeat(32)}`),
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
        callerRequestId: `caller-policy-${String(input.expectedRevision)}`,
        assignment: null,
      },
    });
  });

const venueAccountMatch = {
  effectTypes: { kind: 'any' },
  accounts: { kind: 'list', values: ['venue-account-1'] },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
};

const venueAccountRule = (name: string, result: 'allow' | 'deny') => ({
  kind: 'effect_rule',
  name,
  match: venueAccountMatch,
  result,
});

const rollingBudgetRule = {
  kind: 'rolling_budget',
  name: 'venue-budget',
  match: venueAccountMatch,
  windowMilliseconds: day,
  maximumNotional: '1000',
  onExceed: 'approval_required',
};

const grantDocument = (perAction: string, rolling: string) =>
  StandingAuthorizationDocumentSchema.parse({
    subject: { principalKind: 'agent', principalId: 'agent-1' },
    workspaceId: 'default',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['venue-account-1'] },
    instruments: { kind: 'list', values: ['VTK-USD'] },
    sides: { kind: 'any' },
    executionPostures: { kind: 'list', values: ['verification_fixture'] },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount: perAction },
    rollingNotional: { kind: 'bounded', amount: rolling, windowMilliseconds: day },
    rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  });

const createGrant = async (
  harness: FinancialHarness,
  requestDigit: string,
  document: ReturnType<typeof grantDocument>,
) => {
  const requestId = controlChangeRequestId(`ccr_${requestDigit.repeat(32)}`);
  await harness.write((context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: () => undefined,
      access: harness.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: requestId,
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'financial_authority',
        proposal: { kind: 'create_standing_authorization', document },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: `caller-grant-${requestDigit}`,
        assignment: null,
      },
    }),
  );
  const rows = await harness.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [requestId],
  );
  return standingAuthorizationId(String(rows[0]?.id));
};

const grantCoverage = (id: string, version = 1): ActionCoverage => ({
  kind: 'standing_authorization',
  standingAuthorizationId: id,
  standingAuthorizationVersion: version,
});

const revokeGrant = (harness: FinancialHarness, id: ReturnType<typeof standingAuthorizationId>) =>
  harness.write((context) =>
    revokeStandingAuthorization(context, {
      access: harness.access,
      id,
      expectedVersion: 1,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );

const stopAgentSelf = (harness: FinancialHarness) =>
  harness.write((context) =>
    recordStopEvent(context, {
      access: harness.access,
      scope: { kind: 'self', principalKind: 'agent', principalId: 'agent-1' },
      actor: { principalKind: 'agent', principalId: 'agent-1' },
      authority: { kind: 'derived_self_stop' },
      idempotency: {
        workspaceId: 'default',
        operationContractDigest: 'f'.repeat(64),
        idempotencyKey: 'self-stop-1',
        callerRequestId: 'caller-self-stop-1',
      },
      recordedAt: iso(financialStart),
    }),
  );

const actionRecord = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT state, terminal_cause, pending_reason, version, coverage_kind, standing_authorization_id, standing_authorization_version FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];

const activeReservations = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count, limit_notional FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY rowid",
    [actionId],
  );

const allReservations = (harness: FinancialHarness) =>
  harness.query('SELECT action_id, capacity_ref, status FROM stendar_authority_reservations');

const claimRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action_id, admission_epoch, execution_generation, instance_id, status FROM stendar_actions_claims ORDER BY action_id',
  );

const assignmentRows = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action_id, assignment_version, action_version, material_digest, assigned_human_id, cause, status, runtime_instance_id FROM stendar_authority_proposal_assignments',
  );

const executionAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, event_type, actor_id, evidence_json FROM stendar_audit_records WHERE event_type LIKE 'action.execution.%' ORDER BY ordinal",
  );

const auditEvidence = (row: Readonly<Record<string, unknown>> | undefined): unknown =>
  JSON.parse(String(row?.evidence_json));

const readGrant = (harness: FinancialHarness, id: ReturnType<typeof standingAuthorizationId>) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() => readStandingAuthorization(context, { access: harness.access, id })),
    ),
  );

const readActiveReservations = (harness: FinancialHarness, actionId: string) =>
  Effect.runPromise(
    harness.resource.read((context) =>
      Effect.sync(() =>
        whileOpen(listActiveReservations(context, { access: harness.access, actionId })),
      ),
    ),
  );

afterEach(removeFinancialDatabases);

describe('standing authorization read', () => {
  it('returns the stored grant identity, version, status, and document, and null for an unknown grant', async () => {
    await withFinancialDatabase(async (harness) => {
      const document = grantDocument('10', '10');
      const id = await createGrant(harness, '1', document);
      await revokeGrant(harness, id);

      expect(await readGrant(harness, id)).toStrictEqual({
        id,
        version: 2,
        status: 'revoked',
        document,
      });
      expect(await readGrant(harness, standingAuthorizationId(`sta_${'0'.repeat(32)}`))).toBeNull();
    });
  });
});

describe('execution start coordinated transition', () => {
  it('reserves the first of two actions with worst cases 6 and 5 under a grant with remaining capacity 10 and moves the second to the next matching grant', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const narrow = await createGrant(harness, '1', grantDocument('10', '10'));
      const broad = await createGrant(harness, '2', grantDocument('50', '50'));
      const first = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(narrow),
        coverageCutoff: 2,
      });
      const second = await scheduledAction(harness, {
        worstCaseNotional: '5',
        coverage: grantCoverage(narrow),
        coverageCutoff: 2,
      });

      const firstResult = await start(harness, startInput(first, fence));
      const secondResult = await start(harness, startInput(second, fence));

      expect(firstResult).toMatchObject({
        kind: 'reserved',
        action: { record: { id: first.record.id, version: 1, coverage: grantCoverage(narrow) } },
        claim: {
          actionId: first.record.id,
          admissionEpoch: fence.admissionEpoch,
          executionGeneration: fence.executionGeneration,
          instanceId: workerInstance,
        },
      });
      expect(secondResult).toMatchObject({
        kind: 'reserved',
        action: {
          record: {
            id: second.record.id,
            version: 2,
            state: 'scheduled',
            coverage: grantCoverage(broad),
          },
        },
      });
      expect(await activeReservations(harness, first.record.id)).toStrictEqual([
        {
          capacity_kind: 'standing_authorization',
          capacity_ref: narrow,
          notional: '6',
          count: 1,
          limit_notional: '10',
        },
      ]);
      expect(await activeReservations(harness, second.record.id)).toStrictEqual([
        {
          capacity_kind: 'standing_authorization',
          capacity_ref: broad,
          notional: '5',
          count: 1,
          limit_notional: '50',
        },
      ]);
      expect(
        await harness.query(
          'SELECT version, coverage_kind FROM stendar_actions_records WHERE id = ?',
          [second.record.id],
        ),
      ).toStrictEqual([{ version: 2, coverage_kind: 'standing_authorization' }]);
    });
  });

  it('reroutes the second of two actions with worst cases 6 and 5 under one grant of remaining capacity 10 to human approval under the same action ID when no other grant matches', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const first = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      const second = await scheduledAction(harness, {
        worstCaseNotional: '5',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });

      await start(harness, startInput(first, fence));
      const result = await start(harness, startInput(second, fence));

      expect(result).toMatchObject({
        kind: 'rerouted',
        action: {
          record: {
            id: second.record.id,
            version: 2,
            state: 'awaiting_approval',
            pendingReason: null,
            coverage: { kind: 'human_approval' },
          },
        },
      });
      expect(await assignmentRows(harness)).toStrictEqual([
        {
          action_id: second.record.id,
          assignment_version: 1,
          action_version: 2,
          material_digest: exchangeMaterialDigest,
          assigned_human_id: 'human-1',
          cause: 'coverage_reroute',
          status: 'active',
          runtime_instance_id: runtimeInstance,
        },
      ]);
      expect(await activeReservations(harness, second.record.id)).toStrictEqual([]);
      expect(await claimRows(harness)).toContainEqual({
        action_id: second.record.id,
        admission_epoch: fence.admissionEpoch,
        execution_generation: fence.executionGeneration,
        instance_id: workerInstance,
        status: 'released',
      });
      const audits = await executionAudits(harness);
      expect(audits[1]).toMatchObject({
        scope: 'default',
        event_type: 'action.execution.rerouted',
        actor_id: 'kernel',
      });
      expect(auditEvidence(audits[1])).toStrictEqual({
        actionId: second.record.id,
        pendingReason: null,
        assignmentVersion: 1,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it.each(
    ['stendar_authority_reservations', 'stendar_authority_usage'].flatMap((table) =>
      [
        "capacity_ref = x'fffe'",
        "capacity_ref = ''",
        "capacity_ref = capacity_ref || CAST(x'00' AS TEXT)",
        "capacity_kind = 'xolicy_rule'",
        'capacity_kind = 7',
      ].map((damage) => ({ table, damage })),
    ),
  )(
    'starts no action that counts toward a limit while $damage in $table, keeps its coverage, and starts it once the amount can be read again',
    async ({ table, damage }) => {
      await withFinancialDatabase(async (harness) => {
        await installGlobalRoute(harness);
        const fence = await startWorker(harness);
        const held = await createGrant(harness, '1', grantDocument('10', '10'));
        const other = await createGrant(harness, '2', grantDocument('10', '9'));
        const scheduled = (grant: typeof held, worstCaseNotional: string) =>
          scheduledAction(harness, {
            worstCaseNotional,
            coverage: grantCoverage(grant),
            coverageCutoff: 2,
          });
        const first = await scheduled(held, '6');
        const waiting = await scheduled(other, '3');
        await start(harness, startInput(first, fence));
        if (table === 'stendar_authority_usage') {
          await harness.write((context) =>
            commitActualUsage(context, {
              access: harness.access,
              actionId: first.record.id,
              actual: { notional: DecimalSchema.parse('6'), count: 1 },
              recordedAt: iso(financialStart),
            }),
          );
        }
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        const [column] = damage.split(' ');
        const [stored] = await harness.query(`SELECT ${column} AS value FROM ${table}`);
        await harness.execute(`UPDATE ${table} SET ${damage}`);

        const blocked = await start(harness, startInput(waiting, fence));
        expect(blocked).toMatchObject({
          kind: 'blocked',
          action: {
            record: { state: 'scheduled', coverage: grantCoverage(other) },
            blocker: {
              code: 'LIMITS_UNREADABLE',
              details: { table, row: 1, actionId: first.record.id },
            },
          },
        });
        const audited = await executionAudits(harness);
        expect(await start(harness, startInput(waiting, fence))).toEqual(blocked);
        expect(await executionAudits(harness)).toEqual(audited);
        expect(await activeReservations(harness, waiting.record.id)).toStrictEqual([]);

        await harness.execute(`UPDATE ${table} SET ${column} = ?`, [stored?.value]);
        expect(await start(harness, startInput(waiting, fence))).toMatchObject({
          kind: 'reserved',
          action: { blocker: null },
        });
      });
    },
  );

  it('ends the hold of an action that ends, although the limit it is held under cannot be read', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await start(harness, startInput(action, fence));
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute("UPDATE stendar_authority_reservations SET capacity_ref = x'fffe'");
      await harness.execute('PRAGMA ignore_check_constraints = OFF');
      await harness.write((context) =>
        releaseReservations(context, {
          access: harness.access,
          actionId: action.record.id,
          recordedAt: iso(financialStart),
        }),
      );

      const [held] = await harness.query(
        'SELECT status, resolved_at FROM stendar_authority_reservations',
      );
      expect(held).toEqual({ status: 'released', resolved_at: iso(financialStart) });
    });
  });

  it('reroutes with approval_destination_unavailable and writes no assignment when no global route exists', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'rerouted',
        action: {
          record: {
            state: 'awaiting_approval',
            pendingReason: 'approval_destination_unavailable',
            coverage: { kind: 'human_approval' },
          },
        },
      });
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(auditEvidence((await executionAudits(harness))[0])).toStrictEqual({
        actionId: action.record.id,
        pendingReason: 'approval_destination_unavailable',
        assignmentVersion: null,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('excludes a grant revoked after acceptance and reserves the next narrowest grant, recording it with an action.execution.started audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const revoked = await createGrant(harness, '1', grantDocument('10', '10'));
      await createGrant(harness, '2', grantDocument('100', '100'));
      const narrower = await createGrant(harness, '3', grantDocument('50', '50'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(revoked),
        coverageCutoff: 3,
      });
      await revokeGrant(harness, revoked);

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { version: 2, coverage: grantCoverage(narrower) } },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        {
          capacity_kind: 'standing_authorization',
          capacity_ref: narrower,
          notional: '6',
          count: 1,
          limit_notional: '50',
        },
      ]);
      const audits = await executionAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        scope: 'default',
        event_type: 'action.execution.started',
        actor_id: 'kernel',
      });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: action.record.id,
        coverageKind: 'standing_authorization',
        standingAuthorizationId: narrower,
        reservations: [
          { capacityKey: `standing_authorization:${narrower}`, notional: '6', count: 1 },
        ],
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('never falls back to a grant created after the action coverage cutoff', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const fence = await startWorker(harness);
      const revoked = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(revoked),
        coverageCutoff: 1,
      });
      await revokeGrant(harness, revoked);
      await createGrant(harness, '2', grantDocument('50', '50'));

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'rerouted',
        action: { record: { state: 'awaiting_approval', coverage: { kind: 'human_approval' } } },
      });
      expect(await allReservations(harness)).toStrictEqual([]);
    });
  });

  it('ends a human-approved action denied with policy_denied when a later revision denies its account and leaves it no reservation or active claim', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: { defaultDecision: 'approval_required', rules: [rollingBudgetRule] },
      });
      const action = await humanApprovedAction(harness, {
        approvalValidity: { kind: 'no_expiry' },
        pinnedPolicyRevision: null,
      });
      const first = await start(harness, startInput(action, fence));
      await acceptPolicyDocument(harness, {
        expectedRevision: 2,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('deny-venue-account', 'deny'), rollingBudgetRule],
        },
      });
      const restarted = await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, restarted));

      expect(first.kind).toBe('reserved');
      expect(result).toMatchObject({
        kind: 'ended',
        action: {
          record: { state: 'denied', terminalCause: 'policy_denied', version: 3 },
          blocker: {
            code: 'POLICY_DENIED',
            message: 'policy revision 3 denied this proposal',
            details: { revision: 3, ruleName: 'deny-venue-account', control: 'policy_rule' },
          },
        },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect((await claimRows(harness)).filter((claim) => claim.status === 'active')).toStrictEqual(
        [],
      );
      const audits = await executionAudits(harness);
      expect(audits.map((audit) => audit.event_type)).toStrictEqual([
        'action.execution.started',
        'action.execution.ended',
      ]);
      expect(auditEvidence(audits[1])).toStrictEqual({
        actionId: action.record.id,
        state: 'denied',
        terminalCause: 'policy_denied',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('reserves a human-approved action pinned to a revision that allows it while the active revision denies it', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('allow-venue-account', 'allow')],
        },
      });
      await acceptPolicyDocument(harness, {
        expectedRevision: 2,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('deny-venue-account', 'deny')],
        },
      });
      const action = await humanApprovedAction(harness, {
        approvalValidity: { kind: 'no_expiry' },
        pinnedPolicyRevision: 2,
      });

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { state: 'scheduled', coverage: { kind: 'human_approval' } } },
      });
    });
  });

  it('ends a pinned human-approved action cancelled with emergency_stop under an active stop and writes no claim', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('allow-venue-account', 'allow')],
        },
      });
      const action = await humanApprovedAction(harness, {
        approvalValidity: { kind: 'no_expiry' },
        pinnedPolicyRevision: 2,
      });
      await stopAgentSelf(harness);

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
      });
      expect(await claimRows(harness)).toStrictEqual([]);
    });
  });

  it('releases the reservation and stale claim of a started action when an emergency stop ends it in a later generation', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await start(harness, startInput(action, fence));
      await stopAgentSelf(harness);
      const restarted = await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, restarted));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'emergency_stop' } },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect(await claimRows(harness)).toStrictEqual([
        {
          action_id: action.record.id,
          admission_epoch: fence.admissionEpoch,
          execution_generation: fence.executionGeneration,
          instance_id: workerInstance,
          status: 'released',
        },
      ]);
    });
  });

  it('ends an action plan_stale with plan_expired when the trusted clock equals the plan validUntil', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      setClock(harness, validUntil);

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'plan_stale', terminalCause: 'plan_expired', version: 2 } },
      });
      expect(auditEvidence((await executionAudits(harness))[0])).toStrictEqual({
        actionId: action.record.id,
        state: 'plan_stale',
        terminalCause: 'plan_expired',
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
      expect(await claimRows(harness)).toStrictEqual([]);
    });
  });

  it('ends a human-approved action cancelled with approval_expired when the trusted clock equals its approval deadline', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await humanApprovedAction(harness, {
        approvalValidity: { kind: 'expires', validUntil: iso(financialStart + 60_000) },
        pinnedPolicyRevision: null,
      });
      setClock(harness, financialStart + 60_000);

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'ended',
        action: { record: { state: 'cancelled', terminalCause: 'approval_expired' } },
      });
    });
  });

  it('does not expire a no_expiry approval at a time past an expiring approval deadline', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await humanApprovedAction(harness, {
        approvalValidity: { kind: 'no_expiry' },
        pinnedPolicyRevision: null,
      });
      setClock(harness, financialStart + 60_000);

      const result = await start(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { state: 'scheduled', coverage: { kind: 'human_approval' } } },
      });
    });
  });

  it('holds an unlimited reservation on policy_rule:<name> for a matched rolling budget that capacityTotals for the rule includes', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: {
          defaultDecision: 'approval_required',
          rules: [venueAccountRule('allow-venue-account', 'allow'), rollingBudgetRule],
        },
      });
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });

      const result = await start(harness, startInput(action, fence));

      expect(result.kind).toBe('reserved');
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        {
          capacity_kind: 'policy_rule',
          capacity_ref: 'venue-budget',
          notional: '6',
          count: 1,
          limit_notional: null,
        },
      ]);
      const totals = await Effect.runPromise(
        harness.resource.read((context) =>
          Effect.sync(() =>
            capacityTotals(context, {
              access: harness.access,
              capacity: { kind: 'policy_rule', ref: 'venue-budget' },
              windowMilliseconds: day,
              now: financialStart,
            }),
          ),
        ),
      );
      expect(totals).toStrictEqual({ notional: '6', count: 1 });
      expect(auditEvidence((await executionAudits(harness))[0])).toMatchObject({
        coverageKind: 'policy_allow',
        standingAuthorizationId: null,
        reservations: [{ capacityKey: 'policy_rule:venue-budget', notional: '6', count: 1 }],
      });
    });
  });

  it("does not count the action's own earlier budget reservation twice when it starts again after a restart", async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: {
          defaultDecision: 'approval_required',
          rules: [
            venueAccountRule('allow-venue-account', 'allow'),
            { ...rollingBudgetRule, maximumNotional: '10', onExceed: 'deny' },
          ],
        },
      });
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      await start(harness, startInput(action, fence));
      const restarted = await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, restarted));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { state: 'scheduled', version: 1 } },
      });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([
        {
          capacity_kind: 'policy_rule',
          capacity_ref: 'venue-budget',
          notional: '6',
          count: 1,
          limit_notional: null,
        },
      ]);
    });
  });

  it('leaves no active reservation for a revoked grant after a restart reserves the action under the next grant', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const first = await createGrant(harness, '1', grantDocument('10', '10'));
      const second = await createGrant(harness, '2', grantDocument('50', '50'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(first),
        coverageCutoff: 2,
      });
      await start(harness, startInput(action, fence));
      await revokeGrant(harness, first);
      const restarted = await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, restarted));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { coverage: grantCoverage(second) } },
        claim: { executionGeneration: restarted.executionGeneration },
      });
      const reservations = await readActiveReservations(harness, action.record.id);
      expect(reservations.map((reservation) => reservation.capacity)).toStrictEqual([
        { kind: 'standing_authorization', ref: second },
      ]);
    });
  });

  it('leaves a rerouted action with no active reservation after a restart finds its grant revoked', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await start(harness, startInput(action, fence));
      await revokeGrant(harness, grant);
      const restarted = await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, restarted));

      expect(result.kind).toBe('rerouted');
      expect(await readActiveReservations(harness, action.record.id)).toStrictEqual([]);
    });
  });

  it('returns already_claimed for a second start of the same action in the same generation and reserves nothing twice', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await start(harness, startInput(action, fence));

      const result = await start(harness, startInput(action, fence));

      expect(result).toStrictEqual({ kind: 'already_claimed' });
      expect(await allReservations(harness)).toHaveLength(1);
      expect(await executionAudits(harness)).toHaveLength(1);
    });
  });

  it('returns not_eligible and claims nothing for a start under a superseded execution generation', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      await advanceGeneration(harness, fence);

      const result = await start(harness, startInput(action, fence));

      expect(result).toStrictEqual({ kind: 'not_eligible' });
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'scheduled',
        version: 1,
      });
    });
  });

  it('returns not_eligible for an action awaiting approval and for a malformed action ID', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const pending = await createAction(harness, {
        plan: await storedPlan(harness, '6'),
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval' },
        coverageCutoff: 0,
      });

      const awaiting = await start(harness, startInput(pending, fence));
      const malformed = await start(harness, {
        ...startInput(pending, fence),
        actionId: 'not-an-action',
      });

      expect(awaiting).toStrictEqual({ kind: 'not_eligible' });
      expect(malformed).toStrictEqual({ kind: 'not_eligible' });
      expect(await claimRows(harness)).toStrictEqual([]);
    });
  });

  it('releases the claim and every active reservation on release, keeps the action scheduled, and lets the same generation claim it again', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      await acceptPolicyDocument(harness, {
        expectedRevision: 1,
        document: { defaultDecision: 'approval_required', rules: [rollingBudgetRule] },
      });
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await start(harness, startInput(action, fence));
      const reservedBefore = await activeReservations(harness, action.record.id);

      const released = await release(harness, action.record.id);

      expect(reservedBefore).toHaveLength(2);
      expect(released).toStrictEqual({ kind: 'released' });
      expect(await activeReservations(harness, action.record.id)).toStrictEqual([]);
      expect((await claimRows(harness))[0]).toMatchObject({ status: 'released' });
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'scheduled',
        version: 1,
      });
      const audits = await executionAudits(harness);
      expect(audits[1]).toMatchObject({
        scope: 'default',
        event_type: 'action.execution.released',
        actor_id: 'kernel',
      });
      expect(auditEvidence(audits[1])).toStrictEqual({
        actionId: action.record.id,
        executionPosture: 'verification_fixture',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
      expect((await start(harness, startInput(action, fence))).kind).toBe('reserved');
    });
  });

  it('returns not_eligible from release for an action that is not scheduled and writes no audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const pending = await createAction(harness, {
        plan: await storedPlan(harness, '6'),
        state: 'awaiting_approval',
        coverage: { kind: 'human_approval' },
        coverageCutoff: 0,
      });

      const released = await release(harness, pending.record.id);

      expect(released).toStrictEqual({ kind: 'not_eligible' });
      expect(await executionAudits(harness)).toStrictEqual([]);
    });
  });

  it('leaves no claim, no reservation, no audit record, and the action unchanged when a storage fault hits reserveCapacity', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const grant = await createGrant(harness, '1', grantDocument('10', '10'));
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: grantCoverage(grant),
        coverageCutoff: 1,
      });
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_authority_reservations BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await attemptStart(harness, startInput(action, fence));

      if (result._tag !== 'Failure') throw new Error('expected execution start to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
      expect(await executionAudits(harness)).toStrictEqual([]);
      expect(await actionRecord(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminal_cause: null,
        pending_reason: null,
        version: 1,
        coverage_kind: 'standing_authorization',
        standing_authorization_id: grant,
        standing_authorization_version: 1,
      });
    });
  });

  it('leaves the action scheduled with no claim, assignment, or audit record when a storage fault hits insertProposalAssignment during a reroute', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE INSERT ON stendar_authority_proposal_assignments BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      const result = await attemptStart(harness, startInput(action, fence));

      if (result._tag !== 'Failure') throw new Error('expected execution start to fail');
      expect(result.failure).toBeInstanceOf(StorageTransactionError);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'scheduled',
        version: 1,
        coverage_kind: 'policy_allow',
      });
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await assignmentRows(harness)).toStrictEqual([]);
      expect(await executionAudits(harness)).toStrictEqual([]);
    });
  });

  it('returns clock_uncertain and writes no claim, reservation, action version, or audit record when trusted time is uncertain', async () => {
    await withFinancialDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await scheduledAction(harness, {
        worstCaseNotional: '6',
        coverage: { kind: 'policy_allow' },
        coverageCutoff: 0,
      });
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;

      const result = await start(harness, startInput(action, fence));

      expect(result).toStrictEqual({ kind: 'clock_uncertain' });
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
      expect(await executionAudits(harness)).toStrictEqual([]);
      expect(await actionRecord(harness, action.record.id)).toMatchObject({
        state: 'scheduled',
        version: 1,
      });
    });
  });
});

type LiveControls = NonNullable<ExecutionStartDependencies['liveControls']>;

const connectionBinding = 'con_0123456789abcdef0123456789abcdef';
const minute = 60_000;

const parityBasis = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const permittingControls = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '1000' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: day },
    rollingOrderCount: { kind: 'value', count: 10, windowMilliseconds: day },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
});

const withLimits = (
  limits: Partial<CapabilityControlsDocument['limits']>,
): CapabilityControlsDocument => ({
  ...permittingControls,
  limits: { ...permittingControls.limits, ...limits },
});

const connectionDraft = (worstCaseNotional: string): PlanDraft => {
  const venue = draft(worstCaseNotional);
  return {
    ...venue,
    effectFacts: EffectFactsSchema.parse({
      ...venue.effectFacts,
      instrumentIds: ['BTC-USD'],
      bindingId: connectionBinding,
      recoveryStrength: 'none',
      executionPosture: 'live_rail',
    }),
    executionPosture: 'live_rail',
  };
};

const liveFactsFor = (plan: StoredPlan): LiveControlFacts | null =>
  plan.effectFacts.bindingId === connectionBinding
    ? {
        bindingId: connectionBinding,
        bindingWorkspaceId: 'default',
        connectorId: 'coinbase-advanced-trade',
        orderType: 'market',
        instrumentId: 'BTC-USD',
        quoteAsset: 'USD',
        feeAsset: 'USDC',
        worstCaseNotional: DecimalSchema.parse(plan.effectFacts.worstCaseNotional),
        requiredRecoveryStrength: 'none',
        valuation: { quote: { kind: 'control_currency' }, fee: parityBasis },
      }
    : null;

const factsReader: LiveControls = { factsFor: liveFactsFor };

const liveExecutionStart = (harness: FinancialHarness, liveControls: LiveControls = factsReader) =>
  makeExecutionStart({
    resource: harness.resource,
    access: harness.access,
    clock: harness.clock,
    materialBuilders: { exchange: exchangeMaterial },
    runtimeInstanceId: runtimeInstance,
    liveControls,
  });

const attemptLiveStart = (
  harness: FinancialHarness,
  input: ExecutionStartInput,
  liveControls: LiveControls = factsReader,
) =>
  Effect.runPromise(Effect.result(liveExecutionStart(harness, liveControls).startExecution(input)));

const liveStart = async (
  harness: FinancialHarness,
  input: ExecutionStartInput,
  liveControls: LiveControls = factsReader,
) => {
  const result = await attemptLiveStart(harness, input, liveControls);
  if (result._tag !== 'Success') throw new Error('expected execution start to complete');
  return result.success;
};

const withLiveControlsDatabase = <A>(run: (harness: FinancialHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (harness) => {
    await harness.write((context) => {
      for (const definition of [
        ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
        ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
      ]) {
        harness.access.execute(context, definition.createStatement);
      }
    });
    return run(harness);
  });

const seedControls = (
  harness: FinancialHarness,
  document: CapabilityControlsDocument,
  workspaceId = 'default',
) =>
  harness.execute(
    'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
    [connectionBinding, workspaceId, JSON.stringify(document), 1, iso(financialStart)],
  );

const narrowControls = (
  harness: FinancialHarness,
  document: CapabilityControlsDocument,
  expectedVersion: number,
) =>
  harness.write((context) => {
    const result = narrowCapabilityControls(context, {
      access: harness.access,
      bindingId: connectionBinding,
      workspaceId: 'default',
      document,
      expectedVersion,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    });
    if (result.kind !== 'narrowed') throw new Error(`expected a narrowing ${result.kind}`);
  });

const restoreControls = (
  harness: FinancialHarness,
  document: CapabilityControlsDocument,
  expectedVersion: number,
) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_capability_controls',
      bindingId: connectionBinding,
      document,
      expectedVersion,
    });
    if (proposal.kind !== 'change_capability_controls') {
      throw new Error('expected a capability-controls change proposal');
    }
    applyAcceptedCapabilityControls(context, {
      access: harness.access,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${'7'.repeat(32)}`),
        requester: { kind: 'agent', id: 'agent-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal,
        revisionDigest: controlChangeRevisionDigest(proposal),
        disclosureDigest: controlChangeDisclosureDigest(proposal),
        expiresAt: iso(financialStart + 900_000),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-restore-controls',
        assignment: null,
      },
    });
  });

const disableParity = (harness: FinancialHarness) =>
  harness.write((context) =>
    disableValuationParity(context, {
      access: harness.access,
      humanId: enrolledHuman,
      expectedVersion: 0,
      recordedAt: iso(financialStart),
      appendAudit: () => undefined,
    }),
  );

const connectionAction = async (harness: FinancialHarness, worstCaseNotional: string) => {
  const result = await Effect.runPromise(
    makePlanStorage({ resource: harness.resource, access: harness.access, clock: harness.clock })(
      agent,
      () => ({ kind: 'plan', draft: connectionDraft(worstCaseNotional) }),
    ),
  );
  if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
  return createAction(harness, {
    plan: result.plan,
    state: 'scheduled',
    coverage: { kind: 'human_approval' },
    coverageCutoff: 0,
  });
};

const controlRef = (field: CapabilityControlField) => ({
  kind: 'capability_control',
  bindingId: connectionBinding,
  field,
});

const withdrawnControl = (field: CapabilityControlField) => ({
  code: 'CAPABILITY_CONTROL_WITHDRAWN',
  message: `${field} no longer permits this order`,
  details: { control: controlRef(field), controls: [controlRef(field)] },
});

const exhaustedLimit = (field: 'limits.rollingNotional' | 'limits.rollingOrderCount') => ({
  code: 'CAPABILITY_CONTROL_WITHDRAWN',
  message: `${field} has no room for this order`,
  details: { control: controlRef(field), controls: [controlRef(field)] },
});

const parsedBlocker = (value: unknown): unknown => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError('blocker_json must be text or null');
  return JSON.parse(value);
};

const blockerRow = async (harness: FinancialHarness, actionId: string) => {
  const row = (
    await harness.query(
      'SELECT state, terminal_cause, version, blocker_json FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];
  return {
    state: row?.state,
    terminalCause: row?.terminal_cause,
    version: row?.version,
    blocker: parsedBlocker(row?.blocker_json),
  };
};

const storedVersion = async (harness: FinancialHarness, actionId: string) =>
  (await harness.query('SELECT version FROM stendar_actions_records WHERE id = ?', [actionId]))[0]
    ?.version;

const blockedAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.blocked' ORDER BY ordinal",
  );

const reservationsOf = (harness: FinancialHarness, actionId: string) =>
  harness.query(
    "SELECT capacity_kind, capacity_ref, notional, count, limit_notional, notional_window_milliseconds, limit_count, count_window_milliseconds FROM stendar_authority_reservations WHERE action_id = ? AND status = 'active' ORDER BY capacity_ref",
    [actionId],
  );

const startingPort: EffectExecutionPort = {
  effectType: 'exchange',
  bindingId: connectionBinding,
  prepare: () => Effect.die(new Error('execution start never prepares')),
  submit: () => Effect.die(new Error('execution start never submits')),
  cancel: () => Effect.die(new Error('execution start never cancels')),
  lookup: () => Effect.die(new Error('execution start never looks up')),
  observe: () => Effect.die(new Error('execution start never observes')),
  interpret: () => {
    throw new Error('execution start never interprets');
  },
};

const switchingCatalog = () => {
  const state = { available: false };
  const catalog: Pick<ExecutionPortCatalog, 'portFor'> = {
    portFor: () =>
      state.available
        ? { kind: 'port', port: startingPort }
        : { kind: 'unavailable', blocker: 'BINDING_UNAVAILABLE' },
  };
  return { state, catalog };
};

describe('execution start live controls', () => {
  it('leaves an action scheduled with a CAPABILITY_CONTROL_WITHDRAWN blocker naming the narrowed field, no claim, and no reservation when a narrowing commits before execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false }, 1);

      const result = await liveStart(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'blocked',
        action: { record: { id: action.record.id, state: 'scheduled', version: 2 } },
      });
      expect(await blockerRow(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 2,
        blocker: withdrawnControl('liveExecutionEnabled'),
      });
      expect(await storedVersion(harness, action.record.id)).toBe(2);
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
      const audits = await blockedAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ scope: 'default', actor_id: 'kernel' });
      expect(auditEvidence(audits[0])).toStrictEqual({
        actionId: action.record.id,
        blocker: withdrawnControl('liveExecutionEnabled'),
        executionPosture: 'live_rail',
        stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
      });
    });
  });

  it('lets the next start reserve and clears the blocker when the narrowed control is restored within the plan validity', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(harness, { ...permittingControls, allowLiveTrading: false }, 1);
      expect((await liveStart(harness, startInput(action, fence))).kind).toBe('blocked');
      await restoreControls(harness, permittingControls, 2);
      setClock(harness, validUntil - 1);

      const result = await liveStart(harness, startInput(action, fence));

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { id: action.record.id, state: 'scheduled', version: 3 }, blocker: null },
      });
      expect(await blockerRow(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 3,
        blocker: null,
      });
      expect(await storedVersion(harness, action.record.id)).toBe(3);
      expect(await claimRows(harness)).toHaveLength(1);
      expect(await reservationsOf(harness, action.record.id)).toHaveLength(2);
    });
  });

  it('clears a BINDING_UNAVAILABLE blocker and returns the resolved port when the binding resolves again and the live controls permit the order', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      const { state, catalog } = switchingCatalog();
      expect(
        await liveStart(harness, { ...startInput(action, fence), portCatalog: catalog }),
      ).toMatchObject({ kind: 'blocked' });
      expect((await blockerRow(harness, action.record.id)).blocker).toStrictEqual({
        code: 'BINDING_UNAVAILABLE',
        message: `binding ${connectionBinding} is not available`,
        details: { bindingId: connectionBinding },
      });
      state.available = true;

      const result = await liveStart(harness, {
        ...startInput(action, fence),
        portCatalog: catalog,
      });

      expect(result).toMatchObject({
        kind: 'reserved',
        action: { record: { id: action.record.id, state: 'scheduled', version: 3 }, blocker: null },
      });
      expect(result.kind === 'reserved' ? result.port : null).toBe(startingPort);
      expect(await blockerRow(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 3,
        blocker: null,
      });
      expect(await storedVersion(harness, action.record.id)).toBe(3);
      expect(await claimRows(harness)).toHaveLength(1);
      expect(await reservationsOf(harness, action.record.id)).toHaveLength(2);
    });
  });

  it('ends a blocked action plan_stale with plan_expired through M3 expiry when the control is not restored before the plan validity ends', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(harness, { ...permittingControls, liveOrderTypes: [] }, 1);
      expect((await liveStart(harness, startInput(action, fence))).kind).toBe('blocked');
      setClock(harness, validUntil);

      await Effect.runPromise(
        makeExpiry({
          resource: harness.resource,
          access: harness.access,
          clock: harness.clock,
        }).expireOnce(),
      );

      expect(await blockerRow(harness, action.record.id)).toMatchObject({
        state: 'plan_stale',
        terminalCause: 'plan_expired',
      });
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
    });
  });

  it('writes one blocker version and one audit record and takes no claim when a blocked action is evaluated ten times', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(
        harness,
        { ...permittingControls, instruments: { kind: 'list', instrumentIds: [] } },
        1,
      );

      const results = [];
      for (let evaluation = 0; evaluation < 10; evaluation += 1) {
        results.push((await liveStart(harness, startInput(action, fence))).kind);
      }

      expect(results).toStrictEqual(Array.from({ length: 10 }, () => 'blocked'));
      expect(await storedVersion(harness, action.record.id)).toBe(2);
      expect(await blockedAudits(harness)).toHaveLength(1);
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
    });
  });

  it('records a new blocker version naming the next failing control when a second narrowing replaces the first failure', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(harness, { ...permittingControls, weakRecovery: 'refused' }, 1);
      expect((await liveStart(harness, startInput(action, fence))).kind).toBe('blocked');
      await narrowControls(
        harness,
        { ...permittingControls, weakRecovery: 'refused', allowLiveTrading: false },
        2,
      );

      await liveStart(harness, startInput(action, fence));

      const control = controlRef('allowLiveTrading');
      expect(await blockerRow(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 3,
        blocker: {
          code: 'CAPABILITY_CONTROL_WITHDRAWN',
          message: 'allowLiveTrading no longer permits this order',
          details: { control, controls: [control, controlRef('weakRecovery')] },
        },
      });
      expect(await blockedAudits(harness)).toHaveLength(2);
    });
  });

  it('blocks with VALUATION_WITHDRAWN naming USDC and reserves nothing when parity is turned off before execution start', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await disableParity(harness);

      const result = await liveStart(harness, startInput(action, fence));

      const control = { kind: 'valuation_rule', asset: 'USDC' };
      expect(result.kind).toBe('blocked');
      expect(await blockerRow(harness, action.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 2,
        blocker: {
          code: 'VALUATION_WITHDRAWN',
          message: 'the valuation rule for USDC is no longer enabled',
          details: { control, controls: [control] },
        },
      });
      expect(await claimRows(harness)).toStrictEqual([]);
      expect(await allReservations(harness)).toStrictEqual([]);
    });
  });

  it.each([
    ['another workspace owns the binding', 'owner-workspace'],
    ['no workspace is known to own the binding', null],
  ])(
    "never starts a live order when %s, blocking on every capability control and nothing else, without evaluating any document, with no claim and no reservation even though the plan's workspace holds a permitting row",
    async (_case, bindingWorkspaceId) => {
      await withLiveControlsDatabase(async (harness) => {
        await seedControls(harness, permittingControls);
        const fence = await startWorker(harness);
        const action = await connectionAction(harness, '100');
        await disableParity(harness);

        const result = await liveStart(harness, startInput(action, fence), {
          factsFor: (plan) => {
            const facts = liveFactsFor(plan);
            return facts === null
              ? null
              : { ...facts, bindingWorkspaceId, requiredRecoveryStrength: 'conclusive_lookup' };
          },
        });

        const failing = [
          'liveExecutionEnabled',
          'allowLiveTrading',
          'liveOrderTypes',
          'instruments',
          'limits.perOrderNotional',
          'limits.rollingNotional',
          'limits.rollingOrderCount',
          'weakRecovery',
        ] as const;
        expect(result).toMatchObject({ kind: 'blocked' });
        expect((await blockerRow(harness, action.record.id)).blocker).toStrictEqual({
          code: 'CAPABILITY_CONTROL_WITHDRAWN',
          message: 'liveExecutionEnabled no longer permits this order',
          details: {
            control: controlRef('liveExecutionEnabled'),
            controls: failing.map(controlRef),
          },
        });
        expect(await claimRows(harness)).toStrictEqual([]);
        expect(await allReservations(harness)).toStrictEqual([]);
      });
    },
  );

  it("evaluates the controls for the owning workspace's plan, blocking on the defaults when another workspace claimed the binding's row first with a permitting document", async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls, 'other');
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');

      await liveStart(harness, startInput(action, fence));

      const failing = [
        'liveExecutionEnabled',
        'allowLiveTrading',
        'liveOrderTypes',
        'instruments',
        'limits.perOrderNotional',
        'limits.rollingNotional',
        'limits.rollingOrderCount',
        'weakRecovery',
      ] as const;
      expect((await blockerRow(harness, action.record.id)).blocker).toStrictEqual({
        code: 'CAPABILITY_CONTROL_WITHDRAWN',
        message: 'liveExecutionEnabled no longer permits this order',
        details: { control: controlRef('liveExecutionEnabled'), controls: failing.map(controlRef) },
      });
      expect(await claimRows(harness)).toStrictEqual([]);
    });
  });

  it('reserves rollingNotional and rollingOrderCount capability-control capacities with the worst-case notional, count 1, and the document limits and windows', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(
        harness,
        withLimits({
          rollingNotional: {
            kind: 'value',
            notional: DecimalSchema.parse('750.5'),
            windowMilliseconds: day,
          },
          rollingOrderCount: { kind: 'value', count: 3, windowMilliseconds: minute },
        }),
      );
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100.25');

      const result = await liveStart(harness, startInput(action, fence));

      expect(result.kind).toBe('reserved');
      expect(await reservationsOf(harness, action.record.id)).toStrictEqual([
        {
          capacity_kind: 'capability_control',
          capacity_ref: `${connectionBinding}:rollingNotional`,
          notional: '100.25',
          count: 1,
          limit_notional: '750.5',
          notional_window_milliseconds: day,
          limit_count: null,
          count_window_milliseconds: null,
        },
        {
          capacity_kind: 'capability_control',
          capacity_ref: `${connectionBinding}:rollingOrderCount`,
          notional: '100.25',
          count: 1,
          limit_notional: null,
          notional_window_milliseconds: null,
          limit_count: 3,
          count_window_milliseconds: minute,
        },
      ]);
      expect(await blockerRow(harness, action.record.id)).toMatchObject({
        version: 1,
        blocker: null,
      });
    });
  });

  it.each([
    ['a binding other than the plan', { bindingId: 'con_ffffffffffffffffffffffffffffffff' }],
    ["a worst-case notional below the plan's", { worstCaseNotional: DecimalSchema.parse('1') }],
  ])(
    'fails the start and writes no blocker, claim, reservation, or audit record when the facts reader reports %s',
    async (_mismatch, override) => {
      await withLiveControlsDatabase(async (harness) => {
        await seedControls(harness, permittingControls);
        const fence = await startWorker(harness);
        const action = await connectionAction(harness, '900');
        const mismatched: LiveControls = {
          factsFor: (plan) => {
            const facts = liveFactsFor(plan);
            return facts === null ? null : { ...facts, ...override };
          },
        };

        const result = await attemptLiveStart(harness, startInput(action, fence), mismatched);

        if (result._tag !== 'Failure') throw new Error('expected execution start to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expect(await blockerRow(harness, action.record.id)).toMatchObject({
          version: 1,
          blocker: null,
        });
        expect(await claimRows(harness)).toStrictEqual([]);
        expect(await allReservations(harness)).toStrictEqual([]);
        expect(await blockedAudits(harness)).toStrictEqual([]);
      });
    },
  );

  it('adds no capability-control capacity for an unbounded rolling limit', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(
        harness,
        withLimits({
          rollingNotional: { kind: 'unbounded' },
          rollingOrderCount: { kind: 'unbounded' },
        }),
      );
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');

      const result = await liveStart(harness, startInput(action, fence));

      expect(result.kind).toBe('reserved');
      expect(await reservationsOf(harness, action.record.id)).toStrictEqual([]);
    });
  });

  it('reserves exactly one of two actions started together whose worst-case notionals together exceed rollingNotional and blocks the other naming limits.rollingNotional', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const first = await connectionAction(harness, '600');
      const second = await connectionAction(harness, '500');

      const results = await Promise.all([
        liveStart(harness, startInput(first, fence)),
        liveStart(harness, startInput(second, fence)),
      ]);

      expect(results.map((result) => result.kind).sort()).toStrictEqual(['blocked', 'reserved']);
      const blocked = results[0]?.kind === 'blocked' ? first : second;
      const reserved = blocked === first ? second : first;
      expect(await blockerRow(harness, blocked.record.id)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        version: 2,
        blocker: exhaustedLimit('limits.rollingNotional'),
      });
      expect(await reservationsOf(harness, blocked.record.id)).toStrictEqual([]);
      expect(await reservationsOf(harness, reserved.record.id)).toHaveLength(2);
      expect(await claimRows(harness)).toStrictEqual([
        matching.objectContaining({ action_id: reserved.record.id, status: 'active' }),
      ]);
    });
  });

  it('blocks the second action naming limits.rollingOrderCount while the first holds the only order of the window, keeps it blocked after the first commits its usage, and reserves it once that usage leaves the window', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(
        harness,
        withLimits({
          rollingNotional: { kind: 'unbounded' },
          rollingOrderCount: { kind: 'value', count: 1, windowMilliseconds: minute },
        }),
      );
      const fence = await startWorker(harness);
      const first = await connectionAction(harness, '100');
      const second = await connectionAction(harness, '100');
      expect((await liveStart(harness, startInput(first, fence))).kind).toBe('reserved');

      const whileReserved = await liveStart(harness, startInput(second, fence));
      await harness.write((context) =>
        commitActualUsage(context, {
          access: harness.access,
          actionId: first.record.id,
          actual: { notional: DecimalSchema.parse('100'), count: 1 },
          recordedAt: iso(financialStart),
        }),
      );
      const afterUsage = await liveStart(harness, startInput(second, fence));
      setClock(harness, financialStart + minute);
      const afterWindow = await liveStart(harness, startInput(second, fence));

      expect(whileReserved.kind).toBe('blocked');
      expect(afterUsage.kind).toBe('blocked');
      expect(afterWindow.kind).toBe('reserved');
      expect(await storedVersion(harness, second.record.id)).toBe(3);
      expect((await blockedAudits(harness)).map(auditEvidence)).toStrictEqual([
        matching.objectContaining({
          actionId: second.record.id,
          blocker: exhaustedLimit('limits.rollingOrderCount'),
        }),
      ]);
      expect(await reservationsOf(harness, second.record.id)).toStrictEqual([
        matching.objectContaining({
          capacity_ref: `${connectionBinding}:rollingOrderCount`,
          count: 1,
        }),
      ]);
    });
  });

  it.each([
    [
      'the blocker write',
      'BEFORE UPDATE ON stendar_actions_records WHEN NEW.blocker_json IS NOT NULL',
    ],
    [
      'the audit append',
      "BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'action.execution.blocked'",
    ],
  ])(
    'leaves the action unchanged with no claim, reservation, or blocked audit record when a storage fault hits %s',
    async (_participant, trigger) => {
      await withLiveControlsDatabase(async (harness) => {
        await seedControls(harness, permittingControls);
        const fence = await startWorker(harness);
        const action = await connectionAction(harness, '100');
        await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false }, 1);
        await harness.execute(
          `CREATE TRIGGER inject_storage_fault ${trigger} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        const result = await attemptLiveStart(harness, startInput(action, fence));

        if (result._tag !== 'Failure') throw new Error('expected execution start to fail');
        expect(result.failure).toBeInstanceOf(StorageTransactionError);
        expect(await blockerRow(harness, action.record.id)).toStrictEqual({
          state: 'scheduled',
          terminalCause: null,
          version: 1,
          blocker: null,
        });
        expect(await storedVersion(harness, action.record.id)).toBe(1);
        expect(await blockedAudits(harness)).toStrictEqual([]);
        expect(await claimRows(harness)).toStrictEqual([]);
        expect(await allReservations(harness)).toStrictEqual([]);
      });
    },
  );

  it('returns not_eligible and records no blocker for a start under a superseded execution generation while a narrowed control fails', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false }, 1);
      await advanceGeneration(harness, fence);

      const result = await liveStart(harness, startInput(action, fence));

      expect(result).toStrictEqual({ kind: 'not_eligible' });
      expect(await blockerRow(harness, action.record.id)).toMatchObject({
        version: 1,
        blocker: null,
      });
      expect(await blockedAudits(harness)).toStrictEqual([]);
    });
  });

  it('returns already_claimed and keeps the claim and reservations of an in-flight start when a narrowing commits before a second start in the same generation', async () => {
    await withLiveControlsDatabase(async (harness) => {
      await seedControls(harness, permittingControls);
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');
      expect((await liveStart(harness, startInput(action, fence))).kind).toBe('reserved');
      await narrowControls(harness, { ...permittingControls, liveExecutionEnabled: false }, 1);

      const result = await liveStart(harness, startInput(action, fence));

      expect(result).toStrictEqual({ kind: 'already_claimed' });
      expect(await blockerRow(harness, action.record.id)).toMatchObject({
        version: 1,
        blocker: null,
      });
      expect(await claimRows(harness)).toStrictEqual([
        matching.objectContaining({ action_id: action.record.id, status: 'active' }),
      ]);
      expect(await reservationsOf(harness, action.record.id)).toHaveLength(2);
      expect(await blockedAudits(harness)).toStrictEqual([]);
    });
  });

  it('reserves an action whose facts reader returns null as M3 does, with no capability-control capacity and no blocker, even when the binding carries only the denying defaults', async () => {
    await withLiveControlsDatabase(async (harness) => {
      const fence = await startWorker(harness);
      const action = await connectionAction(harness, '100');

      const result = await liveStart(harness, startInput(action, fence), { factsFor: () => null });

      expect(result).toMatchObject({ kind: 'reserved', action: { record: { version: 1 } } });
      expect(await reservationsOf(harness, action.record.id)).toStrictEqual([]);
      expect(await blockedAudits(harness)).toStrictEqual([]);
    });
  });
});
