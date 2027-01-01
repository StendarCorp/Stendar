import { createHash } from 'node:crypto';
import { Effect, Logger } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  actionId as actionIdOf,
  attemptId,
  type PlanDraft,
  type StoredPlan,
} from '@stendar/control/actions';
import {
  appendOutcomeEvidence,
  createActionsOwner,
  readActionAttempts,
  readActionForPrincipal,
  recordCancellationAttempt,
} from '@stendar/control/actions/assembly';
import {
  actionCancelContract,
  actionListContract,
  actionProposeContract,
  actionReadContract,
  actionRestartHoldReadContract,
  actionRestartHoldClearContract,
  actionRestartHoldSetContract,
  actionWithdrawContract,
  makeActionsOperationComposition,
} from '@stendar/control/actions/operations';
import { commitEnrollmentGlobalRoute } from '@stendar/control/authority/assembly';
import type { LiveControlFacts } from '@stendar/control/authority/capability-controls';
import { CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/capability-controls/assembly';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import type { DecisionMaterialBuilder } from '@stendar/control/authority/proposals';
import { VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/valuation-settings/assembly';
import { DecimalSchema, EffectFactsSchema } from '@stendar/control/contracts';
import {
  assessOperationAvailability,
  disclosureDiagnosticLogger,
  type GrantAuthorization,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type DisclosureDiagnostic,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeProposalDecisionMethodReader } from '@stendar/control/authority/proposals/assembly';
import { makeCancellation } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeRestartHoldPrograms } from '@stendar/control/coordination/owner-programs';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeProposalAcceptance } from '@stendar/control/coordination/proposal-acceptance';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import { runtimeInstanceId, type TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { matching } from '../../tests/matchers.js';
import { decideAsOwner } from '@stendar/control/identity/owner/assembly';
import { ownerDecidesEveryGrant } from './support/owner-decision.js';
import { makeOwnerCredentialAssociations } from '@stendar/control/coordination/owner-credential-associations';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  createCredentialAssociation,
  revokeOwnerCredentialAssociation,
} from '@stendar/control/identity/owner/credential-association-programs';
import { ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/association-offers';
import { CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/credential-associations';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const runtime = 'runtime-actions-operations';
const workerInstance = 'worker-actions-operations';
const bindingId = 'verification-venue';
const validUntil = iso(financialStart + 900_000);
const envelopeSentinel = 'envelope-sentinel-7f3a';
const evidenceSentinel = 'evidence-sentinel-9c1d';

const agentPrincipal = (principalId: string, scopes: readonly string[]): VerifiedPrincipalContext =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `ncr_${'a'.repeat(32)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: [...scopes],
  });

const allScopes = ['actions:propose', 'actions:read', 'actions:cancel'];
const agentA = agentPrincipal('agent-1', allScopes);
const agentB = agentPrincipal('agent-2', allScopes);
const readOnlyAgentA = agentPrincipal('agent-1', ['actions:read']);

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: String(enrolledHuman),
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: runtime,
  sessionId: 'session-actions-operations',
  authenticatedAt: iso(financialStart),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const orders = {
  allowed: {
    envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1' },
    digest: sha256('{"accountId":"venue-account-1","quantity":"10","side":"buy"}'),
    accountId: 'venue-account-1',
  },
  allowedLarger: {
    envelope: { side: 'buy', quantity: '20', accountId: 'venue-account-1' },
    digest: sha256('{"accountId":"venue-account-1","quantity":"20","side":"buy"}'),
    accountId: 'venue-account-1',
  },
  routed: {
    envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-2' },
    digest: sha256('{"accountId":"venue-account-2","quantity":"10","side":"buy"}'),
    accountId: 'venue-account-2',
  },
  sentinel: {
    envelope: { side: 'buy', quantity: '10', accountId: 'venue-account-1', memo: envelopeSentinel },
    digest: sha256(
      `{"accountId":"venue-account-1","memo":"${envelopeSentinel}","quantity":"10","side":"buy"}`,
    ),
    accountId: 'venue-account-1',
  },
} as const;

type Order = (typeof orders)[keyof typeof orders];

const draft = (order: Order): PlanDraft => ({
  effectType: 'exchange',
  envelope: order.envelope,
  digest: order.digest,
  effectFacts: EffectFactsSchema.parse({
    effectType: 'exchange',
    workspaceId: 'default',
    accountId: order.accountId,
    instrumentIds: ['VTK-USD'],
    side: 'buy',
    executionPosture: 'verification_fixture',
    bindingId,
    bindingRevision: 1,
    capabilityDigest: 'b'.repeat(64),
    recoveryStrength: 'conclusive_lookup',
    worstCaseNotional: '6',
    count: 1,
  }),
  preview: { summary: 'Buy VTK' },
  executionPosture: 'verification_fixture',
  validUntil,
});

const exchangeMaterial: DecisionMaterialBuilder = (source) => ({
  revision: 'decision-material.v1',
  effectType: source.effectType,
  title: 'Buy VTK',
  lines: [{ label: 'Account', value: source.effectFacts.accountId, disclosureClass: 'identifier' }],
  consequences: `Debits ${source.effectFacts.accountId}`,
  feeExplanation: 'No fee',
  expiresAt: source.validUntil,
});

const coordination = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const compose = (
  harness: FinancialHarness,
  liveControls?: { readonly factsFor: () => LiveControlFacts },
  grantAuthorization: GrantAuthorization | 'absent' = ownerDecidesEveryGrant,
) => {
  const cancellation = makeCancellation(coordination(harness));
  return makeActionsOperationComposition({
    ...(grantAuthorization === 'absent' ? {} : { grantAuthorization }),
    owner: createActionsOwner({ resource: harness.resource, access: harness.access }),
    readDecisionMethod: makeProposalDecisionMethodReader(harness),
    acceptProposal: makeProposalAcceptance({
      ...coordination(harness),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
      ...(liveControls === undefined ? {} : { liveControls }),
    }).acceptProposal,
    requestCancellation: cancellation.requestCancellation,
    withdrawProposal: cancellation.withdrawProposal,
    restartHold: makeRestartHoldPrograms(coordination(harness)),
    now: () => harness.readings.wallClockMilliseconds,
  });
};

type Composition = ReturnType<typeof compose>;

let traceNumber = 0;

const dispatch = (
  composition: Composition,
  principal: VerifiedPrincipalContext,
  operationId: string,
  input: unknown,
  diagnostics?: DisclosureDiagnostic[],
) => {
  const published = composition.registry.describe(OperationIdSchema.parse(operationId));
  if (published === undefined) throw new Error(`missing operation ${operationId}`);
  traceNumber += 1;
  const operation = composition.dispatcher.dispatch({
    principal,
    operation: OperationReferenceSchema.parse({
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: published.operationId,
      contractVersion: published.contractVersion,
      inputDigest: published.inputDigest,
      outputDigest: published.outputDigest,
      contractDigest: published.contractDigest,
    }),
    input,
    trace: TraceCorrelationSchema.parse({
      revision: 'trace-correlation.v1',
      kind: 'trace-correlation',
      traceId: `trace-actions-${traceNumber}`,
      requestId: `request-actions-${traceNumber}`,
    }),
  });
  if (diagnostics === undefined) return Effect.runPromise(operation);
  const recorder = disclosureDiagnosticLogger((entry) => {
    diagnostics.push(entry);
  });
  return Effect.runPromise(operation.pipe(Effect.provide(Logger.layer([recorder]))));
};

const invoke = async <Output>(
  composition: Composition,
  principal: VerifiedPrincipalContext,
  contract: { readonly operationId: string; readonly output: z.ZodType<Output> },
  input: unknown,
): Promise<Output> => {
  const result = await dispatch(composition, principal, contract.operationId, input);
  if (result.kind !== 'normalized-result') {
    throw new Error(`expected a normalized result ${JSON.stringify(result)}`);
  }
  return contract.output.parse(result.output);
};

const storedPlan = async (
  harness: FinancialHarness,
  principal: VerifiedPrincipalContext,
  order: Order,
): Promise<StoredPlan> => {
  const result = await Effect.runPromise(
    makePlanStorage(coordination(harness))(principal, () => ({
      kind: 'plan',
      draft: draft(order),
    })),
  );
  if (result.kind !== 'stored') throw new Error(`expected a stored plan ${result.kind}`);
  return result.plan;
};

const proposalInput = (plan: StoredPlan, idempotencyKey: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  planId: plan.id,
  planDigest: plan.digest,
});

const stopInput = (actionId: unknown, idempotencyKey: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  actionId,
});

const advance = (harness: FinancialHarness, milliseconds: number): void => {
  harness.readings.wallClockMilliseconds += milliseconds;
  harness.readings.monotonicMilliseconds += milliseconds;
};

const installGlobalRoute = (harness: FinancialHarness) =>
  harness.write((context) =>
    commitEnrollmentGlobalRoute(context, {
      access: harness.access,
      choice: 'global',
      humanId: enrolledHuman,
      attemptId: 'actions-operations-route',
    }),
  );

const allowVenueAccountOne = (harness: FinancialHarness) =>
  harness.write((context) => {
    const proposal = ControlChangeProposalV2Schema.parse({
      kind: 'change_policy',
      expectedRevision: 1,
      document: {
        defaultDecision: 'approval_required',
        rules: [
          {
            kind: 'effect_rule',
            name: 'allow-venue-account-1',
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
      },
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

const withActions = (
  run: (harness: FinancialHarness, composition: Composition) => Promise<void>,
): Promise<void> =>
  withFinancialDatabase(async (harness) => {
    await installGlobalRoute(harness);
    await allowVenueAccountOne(harness);
    await run(harness, compose(harness));
  });

const proposed = async (
  harness: FinancialHarness,
  composition: Composition,
  principal: VerifiedPrincipalContext,
  order: Order,
  idempotencyKey: string,
) => {
  const plan = await storedPlan(harness, principal, order);
  const output = await invoke(
    composition,
    principal,
    actionProposeContract,
    proposalInput(plan, idempotencyKey),
  );
  if (output.kind !== 'accepted') throw new Error(`expected an accepted proposal ${output.reason}`);
  advance(harness, 1_000);
  return { plan, output, actionId: output.action.id };
};

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

const reserveClaim = async (
  harness: FinancialHarness,
  actionId: string,
  instanceId = workerInstance,
) => {
  const fence = await harness.write((context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: lifecycleAccess(harness),
      instanceId,
      recordedAt: iso(financialStart),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: lifecycleAccess(harness),
      ownerId: runtimeInstanceId(instanceId),
      recordedAt: iso(financialStart),
    }),
  }));
  const started = await Effect.runPromise(
    makeExecutionStart({
      ...coordination(harness),
      materialBuilders: { exchange: exchangeMaterial },
      runtimeInstanceId: runtime,
    }).startExecution({
      actionId,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId,
    }),
  );
  if (started.kind !== 'reserved') throw new Error(`expected a reserved start ${started.kind}`);
  return { claim: started.claim, executionGeneration: fence.executionGeneration };
};

const committedAttempt = async (harness: FinancialHarness, actionId: string) => {
  const reserved = await reserveClaim(harness, actionId);
  const committed = await Effect.runPromise(
    makeCommitment(coordination(harness)).commitAttempt({
      actionId,
      claim: reserved.claim,
      bindingId,
    }),
  );
  if (committed.kind !== 'committed') throw new Error(`expected a commitment ${committed.kind}`);
  const rows = await harness.query(
    'SELECT id, correlation_id FROM stendar_actions_attempts WHERE action_id = ?',
    [actionId],
  );
  return { attemptId: String(rows[0]?.id), executionGeneration: reserved.executionGeneration };
};

const storedSnapshot = async (
  harness: FinancialHarness,
  principal: VerifiedPrincipalContext,
  actionId: string,
) =>
  harness.write((context) => {
    const visible = readActionForPrincipal(context, {
      access: harness.access,
      principal,
      actionId,
    });
    if (visible.kind !== 'visible') throw new Error('expected the stored action to be visible');
    const attempts =
      readActionAttempts(context, {
        access: harness.access,
        actionIds: [visible.action.record.id],
      }).get(visible.action.record.id) ?? [];
    return {
      state: visible.action.record.state,
      version: visible.action.record.version,
      financialResult: visible.action.record.financialResult,
      attempts: attempts.map((attempt) => ({
        kind: attempt.kind,
        ordinal: attempt.ordinal,
        status: attempt.status,
        createdAt: attempt.createdAt,
      })),
    };
  });

const actionCount = async (harness: FinancialHarness) =>
  Number((await harness.query('SELECT count(*) AS total FROM stendar_actions_records'))[0]?.total);

const restartHoldAudits = (harness: FinancialHarness) =>
  harness.query(
    "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'action.restart-hold.set' ORDER BY ordinal",
  );

afterEach(() => {
  removeFinancialDatabases();
});

describe('actions operation composition over SQLite', () => {
  it('a repeated proposal with one key replays the same action and another plan digest under that key is an idempotency mismatch with no second action', async () => {
    await withActions(async (harness, composition) => {
      const plan = await storedPlan(harness, agentA, orders.routed);
      const other = await storedPlan(harness, agentA, orders.allowedLarger);

      const first = await invoke(composition, agentA, actionProposeContract, {
        ...proposalInput(plan, 'proposal-key-1'),
        explanation: 'rebalance into VTK',
      });
      const second = await invoke(composition, agentA, actionProposeContract, {
        ...proposalInput(plan, 'proposal-key-1'),
        explanation: 'rebalance into VTK',
      });
      const mismatch = await invoke(
        composition,
        agentA,
        actionProposeContract,
        proposalInput(other, 'proposal-key-1'),
      );

      if (first.kind !== 'accepted')
        throw new Error(`expected an accepted proposal ${first.reason}`);
      expect(first).toMatchObject({
        kind: 'accepted',
        record: { recordType: 'action' },
        version: { value: 1 },
        action: { planId: plan.id, planDigest: plan.digest, state: 'awaiting_approval' },
        replayed: false,
      });
      expect(second).toMatchObject({
        kind: 'accepted',
        record: first.record,
        action: { id: first.action.id },
        replayed: true,
      });
      expect(mismatch).toEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      expect(await actionCount(harness)).toBe(1);
    });
  });

  it('recovery by operation returns the proposed action at its current version, the cancelled action for a cancellation key, and unknown for another principal or operation', async () => {
    await withActions(async (harness, composition) => {
      const { output, actionId } = await proposed(
        harness,
        composition,
        agentA,
        orders.routed,
        'proposal-key-1',
      );
      const beforeCancel = await Effect.runPromise(
        composition.recover(agentA, 'action.propose', 'proposal-key-1'),
      );
      await invoke(composition, agentA, actionCancelContract, stopInput(actionId, 'cancel-key-1'));

      const afterCancel = await Effect.runPromise(
        composition.recover(agentA, 'action.propose', 'proposal-key-1'),
      );
      const cancellation = await Effect.runPromise(
        composition.recover(agentA, 'action.cancel', 'cancel-key-1'),
      );

      expect(beforeCancel).toEqual({
        kind: 'recovered',
        record: output.record,
        version: output.version,
      });
      expect(afterCancel).toMatchObject({
        kind: 'recovered',
        record: output.record,
        version: { value: 2 },
      });
      expect(cancellation).toEqual(afterCancel);
      expect(
        await Effect.runPromise(composition.recover(agentB, 'action.propose', 'proposal-key-1')),
      ).toEqual({ kind: 'unknown' });
      expect(
        await Effect.runPromise(composition.recover(agentA, 'action.withdraw', 'cancel-key-1')),
      ).toEqual({ kind: 'unknown' });
      expect(
        await Effect.runPromise(composition.recover(agentA, 'action.read', 'proposal-key-1')),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('recovery is unknown to a credential that lacks the recovered operation scope', async () => {
    await withActions(async (harness, composition) => {
      await proposed(harness, composition, agentA, orders.routed, 'proposal-key-1');

      expect(
        await Effect.runPromise(
          composition.recover(readOnlyAgentA, 'action.propose', 'proposal-key-1'),
        ),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('a wait on the action from version 1 returns record-changed after a transition and a wait on another record type is unknown', async () => {
    await withActions(async (harness, composition) => {
      const { actionId } = await proposed(
        harness,
        composition,
        agentA,
        orders.routed,
        'proposal-key-1',
      );
      const record = { recordType: 'action', recordId: actionId };

      const waiting = Effect.runPromise(composition.wait(agentA, record, { value: 1 }, 5_000));
      await invoke(
        composition,
        agentA,
        actionWithdrawContract,
        stopInput(actionId, 'withdraw-key-1'),
      );

      expect(await waiting).toMatchObject({
        kind: 'record-changed',
        record: { recordType: 'action', recordId: actionId },
        version: { value: 2 },
      });
      expect(
        await Effect.runPromise(
          composition.wait(
            agentA,
            { recordType: 'authority.control-change-request', recordId: actionId },
            { value: 1 },
            50,
          ),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await Effect.runPromise(composition.wait(agentB, record, { value: 1 }, 50))).toEqual({
        kind: 'unknown',
      });
    });
  });

  it('a non-human credential that owns an action and lacks actions:read gets unknown from wait', async () => {
    await withActions(async (harness, composition) => {
      const { actionId } = await proposed(
        harness,
        composition,
        agentA,
        orders.allowed,
        'proposal-wait-scope',
      );

      expect(
        await Effect.runPromise(
          composition.wait(
            agentPrincipal('agent-1', ['actions:propose']),
            { recordType: 'action', recordId: actionId },
            { value: 1 },
            20,
          ),
        ),
      ).toEqual({ kind: 'unknown' });
    });
  });

  it('a human session with an empty scope list recovers its own proposal and waits on that action', async () => {
    await withActions(async (harness, composition) => {
      const plan = await storedPlan(harness, human, orders.routed);
      const published = composition.registry.describe(OperationIdSchema.parse('action.propose'));
      if (published === undefined) throw new Error('expected action.propose to be registered');
      const accepted = await Effect.runPromise(
        makeProposalAcceptance({
          ...coordination(harness),
          materialBuilders: { exchange: exchangeMaterial },
          runtimeInstanceId: runtime,
        }).acceptProposal({
          principal: human,
          body: {
            planId: plan.id,
            planDigest: plan.digest,
            idempotencyKey: 'human-proposal-1',
            callerRequestId: 'caller-human-proposal-1',
            explanation: null,
            operationContractDigest: published.contractDigest,
          },
        }),
      );
      if (accepted.kind !== 'accepted') {
        throw new Error(`expected the proposal program to accept ${accepted.kind}`);
      }

      expect(accepted.action.record.version).toBe(1);
      expect(
        await Effect.runPromise(composition.recover(human, 'action.propose', 'human-proposal-1')),
      ).toEqual({
        kind: 'recovered',
        record: {
          revision: 'durable-record-reference.v1',
          kind: 'durable-record-reference',
          recordType: 'action',
          recordId: accepted.action.record.id,
        },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 1 },
      });
      expect(
        await Effect.runPromise(
          composition.wait(
            human,
            { recordType: 'action', recordId: accepted.action.record.id },
            { value: 1 },
            20,
          ),
        ),
      ).toMatchObject({
        kind: 'record-unchanged',
        record: { recordType: 'action', recordId: accepted.action.record.id },
        version: { value: 1 },
      });
    });
  });

  it('a disclosed read and list keep one stored snapshot when a submission commits between separate reads', async () => {
    let commitOnNextAttempts: (() => Promise<void>) | null = null;
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await allowVenueAccountOne(harness);
      const originalRead = harness.resource.read.bind(harness.resource);
      let armed = false;
      let reads = 0;
      const resource = harness.resource as { read: typeof harness.resource.read };
      resource.read = (operation) => {
        if (!armed) return originalRead(operation);
        reads += 1;
        if (reads !== 2) return originalRead(operation);
        const commit = commitOnNextAttempts;
        commitOnNextAttempts = null;
        armed = false;
        return Effect.flatMap(
          Effect.promise(async () => {
            if (commit !== null) await commit();
          }),
          () => originalRead(operation),
        );
      };
      const composition = compose(harness);
      const disclosedFields = (action: {
        readonly state: string;
        readonly version: number;
        readonly financialResult: unknown;
        readonly attempts: readonly {
          readonly kind: string;
          readonly ordinal: number;
          readonly status: string;
          readonly createdAt: string;
        }[];
      }) => ({
        state: action.state,
        version: action.version,
        financialResult: action.financialResult,
        attempts: action.attempts,
      });
      const arm = async (actionId: string, instanceId: string) => {
        const reserved = await reserveClaim(harness, actionId, instanceId);
        reads = 0;
        armed = true;
        commitOnNextAttempts = async () => {
          const committed = await Effect.runPromise(
            makeCommitment(coordination(harness)).commitAttempt({
              actionId,
              claim: reserved.claim,
              bindingId,
            }),
          );
          if (committed.kind !== 'committed') {
            throw new Error(`expected a commitment ${committed.kind}`);
          }
        };
      };
      const forbidSplit = (action: {
        readonly state: string;
        readonly attempts: readonly { readonly kind: string }[];
      }) => {
        expect(
          action.state === 'scheduled' &&
            action.attempts.some((attempt) => attempt.kind === 'submission'),
        ).toBe(false);
      };

      const readProposal = await proposed(
        harness,
        composition,
        agentA,
        orders.allowed,
        'proposal-snapshot-read',
      );
      await arm(readProposal.actionId, `${workerInstance}-read`);
      const read = await invoke(composition, agentA, actionReadContract, {
        actionId: readProposal.actionId,
      });
      if (read.kind !== 'visible') throw new Error('expected a visible action');
      forbidSplit(read.action);
      expect(disclosedFields(read.action)).toEqual(
        await storedSnapshot(harness, agentA, readProposal.actionId),
      );
      armed = false;
      commitOnNextAttempts = null;

      const listProposal = await proposed(
        harness,
        composition,
        agentA,
        orders.allowed,
        'proposal-snapshot-list',
      );
      await arm(listProposal.actionId, `${workerInstance}-list`);
      const listed = await invoke(composition, agentA, actionListContract, {
        states: ['scheduled'],
      });
      if (listed.kind !== 'listed') throw new Error('expected a listed page');
      const listedAction = listed.actions.find((action) => action.id === listProposal.actionId);
      if (listedAction === undefined) throw new Error('expected the scheduled action on its page');
      forbidSplit(listedAction);
      expect(disclosedFields(listedAction)).toEqual(
        await storedSnapshot(harness, agentA, listProposal.actionId),
      );
    });
  });

  it('an accepted proposal reports the post-commitment snapshot and its version when a submission commits before disclosure', async () => {
    let commitBeforeSnapshot: (() => Promise<void>) | null = null;
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await allowVenueAccountOne(harness);
      const originalRead = harness.resource.read.bind(harness.resource);
      const resource = harness.resource as { read: typeof harness.resource.read };
      resource.read = (operation) => {
        const commit = commitBeforeSnapshot;
        if (commit === null) return originalRead(operation);
        commitBeforeSnapshot = null;
        return Effect.flatMap(
          Effect.promise(() => commit()),
          () => originalRead(operation),
        );
      };
      const cancellation = makeCancellation(coordination(harness));
      const acceptance = makeProposalAcceptance({
        ...coordination(harness),
        materialBuilders: { exchange: exchangeMaterial },
        runtimeInstanceId: runtime,
      });
      const composition = makeActionsOperationComposition({
        grantAuthorization: ownerDecidesEveryGrant,
        owner: createActionsOwner({ resource: harness.resource, access: harness.access }),
        readDecisionMethod: makeProposalDecisionMethodReader(harness),
        acceptProposal: (request) =>
          Effect.flatMap(acceptance.acceptProposal(request), (result) =>
            Effect.promise(async () => {
              if (result.kind === 'accepted') {
                const actionId = result.action.record.id;
                const reserved = await reserveClaim(
                  harness,
                  actionId,
                  `${workerInstance}-propose-version`,
                );
                commitBeforeSnapshot = async () => {
                  const committed = await Effect.runPromise(
                    makeCommitment(coordination(harness)).commitAttempt({
                      actionId,
                      claim: reserved.claim,
                      bindingId,
                    }),
                  );
                  if (committed.kind !== 'committed') {
                    throw new Error(`expected a commitment ${committed.kind}`);
                  }
                };
              }
              return result;
            }),
          ),
        requestCancellation: cancellation.requestCancellation,
        withdrawProposal: cancellation.withdrawProposal,
        restartHold: makeRestartHoldPrograms(coordination(harness)),
        now: () => harness.readings.wallClockMilliseconds,
      });
      const plan = await storedPlan(harness, agentA, orders.allowed);
      const accepted = await invoke(
        composition,
        agentA,
        actionProposeContract,
        proposalInput(plan, 'proposal-version-snapshot'),
      );
      if (accepted.kind !== 'accepted') {
        throw new Error(`expected an accepted proposal ${accepted.kind}`);
      }
      expect(accepted.replayed).toBe(false);
      expect(accepted.version.value).toBe(accepted.action.version);
      expect(
        accepted.version.value === 1 &&
          accepted.action.state === 'executing' &&
          accepted.action.attempts.some((attempt) => attempt.kind === 'submission'),
      ).toBe(false);
      expect(accepted.action.state).toBe('executing');
      expect(accepted.action.attempts.some((attempt) => attempt.kind === 'submission')).toBe(true);
      expect({
        state: accepted.action.state,
        version: accepted.action.version,
        financialResult: accepted.action.financialResult,
        attempts: accepted.action.attempts,
      }).toEqual(await storedSnapshot(harness, agentA, accepted.action.id));
    });
  });

  it('a proposal that a live control denies returns, reads, and lists with the blocker naming each failing control reference', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await allowVenueAccountOne(harness);
      await harness.write((context) => {
        for (const definition of [
          ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
          ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
        ]) {
          harness.access.execute(context, definition.createStatement);
        }
      });
      const connectionBinding = 'con_0123456789abcdef0123456789abcdef';
      await harness.execute(
        'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
        [
          connectionBinding,
          'default',
          JSON.stringify({
            liveExecutionEnabled: true,
            allowLiveTrading: true,
            liveOrderTypes: ['market'],
            instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
            limits: {
              perOrderNotional: { kind: 'unbounded' },
              rollingNotional: { kind: 'unset' },
              rollingOrderCount: { kind: 'unbounded' },
            },
            weakRecovery: 'refused',
          }),
          1,
          iso(financialStart),
        ],
      );
      const composition = compose(harness, {
        factsFor: () => ({
          bindingId: connectionBinding,
          bindingWorkspaceId: 'default',
          connectorId: 'coinbase-advanced-trade',
          orderType: 'market',
          instrumentId: 'BTC-USD',
          quoteAsset: 'USD',
          feeAsset: 'USD',
          worstCaseNotional: DecimalSchema.parse('100'),
          requiredRecoveryStrength: 'none',
          valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
        }),
      });

      const denied = await proposed(harness, composition, agentA, orders.allowed, 'proposal-a');

      const rollingNotional = {
        kind: 'capability_control',
        bindingId: connectionBinding,
        field: 'limits.rollingNotional',
      };
      expect(denied.output.action).toMatchObject({
        state: 'denied',
        terminalCause: 'policy_denied',
        blocker: {
          code: 'CAPABILITY_CONTROL_DENIED',
          message: 'limits.rollingNotional does not permit this order',
          details: {
            control: rollingNotional,
            controls: [
              rollingNotional,
              { kind: 'capability_control', bindingId: connectionBinding, field: 'weakRecovery' },
            ],
          },
        },
      });
      expect(
        await invoke(composition, agentA, actionReadContract, { actionId: denied.actionId }),
      ).toEqual({ kind: 'visible', action: denied.output.action });
      expect(await invoke(composition, agentA, actionListContract, { limit: 10 })).toEqual({
        kind: 'listed',
        actions: [denied.output.action],
        nextCursor: null,
      });
    });
  });

  it('agent A reads its own action and gets unknown for agent B action', async () => {
    await withActions(async (harness, composition) => {
      const own = await proposed(harness, composition, agentA, orders.routed, 'proposal-a');
      const foreign = await proposed(harness, composition, agentB, orders.routed, 'proposal-b');

      expect(
        await invoke(composition, agentA, actionReadContract, { actionId: foreign.actionId }),
      ).toEqual({ kind: 'unknown' });
      expect(
        await invoke(composition, agentA, actionReadContract, { actionId: own.actionId }),
      ).toEqual({
        kind: 'visible',
        action: own.output.action,
      });
    });
  });

  it("lets the owner's associated agent credential list and read every agent's action in the workspace, audited as the association, leaves an unrelated credential its own view, and returns the associated one to its own view once revoked, refusing the cursor it read in the owner's view", async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      await allowVenueAccountOne(harness);
      const credentialFor = (letter: string) => `ncr_${letter.repeat(32)}`;
      const readerFor = (principalId: string, letter: string) =>
        NonHumanCredentialPrincipalContextSchema.parse({
          kind: 'non-human-credential',
          principalId,
          principalKind: 'agent',
          credentialId: credentialFor(letter),
          expiresAt: '2027-01-01T00:00:00.000Z',
          revocationVersion: 1,
          workspaceId: 'default',
          scopes: ['actions:read'],
        });
      const associated = readerFor('agent-reader', 'c');
      const unrelated = readerFor('agent-other', 'd');
      await harness.write((context) => {
        for (const definition of [
          ...CREDENTIAL_ASSOCIATION_PERSISTENCE_DEFINITIONS,
          ...ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS,
        ]) {
          harness.access.execute(context, definition.createStatement);
        }
        for (const [principalId, letter] of [
          ['agent-reader', 'c'],
          ['agent-other', 'd'],
        ] as const) {
          harness.access.execute(
            context,
            "INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, 'agent', 'Reader', ?, 'decision-seeded', ?, 1, 'default')",
            [principalId, enrolledHuman, iso(financialStart)],
          );
          harness.access.execute(
            context,
            'INSERT INTO stendar_identity_credentials (id, principal_id, verifier, scopes_json, expires_at, issued_at, revocation_version, revoked_at) VALUES (?, ?, zeroblob(32), ?, ?, ?, 1, NULL)',
            [
              credentialFor(letter),
              principalId,
              JSON.stringify(['actions:read']),
              '2027-01-01T00:00:00.000Z',
              iso(financialStart),
            ],
          );
        }
      });
      const ownerViewOperations = [
        { operationId: 'action.list', requiredScopes: ['actions:read'] },
        { operationId: 'action.read', requiredScopes: ['actions:read'] },
      ];
      const audit = makeAuditPersistence({ resource: harness.resource, access: harness.access });
      const appendAudit = (
        context: TransactionContext,
        record: Parameters<typeof appendAuditRecord>[1]['record'],
      ) => {
        appendAuditRecord(context, { persistence: audit, record });
      };
      const at = () => ({
        milliseconds: harness.readings.wallClockMilliseconds,
        recordedAt: iso(harness.readings.wallClockMilliseconds),
      });
      const ownerNow = HumanSessionPrincipalContextSchema.parse({
        ...human,
        authenticatedAt: iso(harness.readings.wallClockMilliseconds),
      });
      const association = await harness.write((context) =>
        createCredentialAssociation(context, {
          access: harness.access,
          grant: {
            principal: ownerNow,
            operationId: 'identity.owner.association.create',
            inputDigest: 'a'.repeat(64),
          },
          appendAudit,
          now: at(),
          credentialId: associated.kind === 'non-human-credential' ? associated.credentialId : '',
          scopes: ['actions:read'],
          expiresAt: iso(harness.readings.wallClockMilliseconds + 3_600_000),
          ownerViewOperations,
        }),
      );
      if (association.kind !== 'created') throw new Error(`expected an association`);
      const composition = makeActionsOperationComposition({
        grantAuthorization: ownerDecidesEveryGrant,
        ownerRepresentation: makeOwnerCredentialAssociations({
          resource: harness.resource,
          access: harness.access,
          clock: harness.clock,
          ownerViewOperations: () => ownerViewOperations,
        }).representation,
        owner: createActionsOwner({ resource: harness.resource, access: harness.access }),
        readDecisionMethod: makeProposalDecisionMethodReader(harness),
        acceptProposal: makeProposalAcceptance({
          ...coordination(harness),
          materialBuilders: { exchange: exchangeMaterial },
          runtimeInstanceId: runtime,
        }).acceptProposal,
        requestCancellation: makeCancellation(coordination(harness)).requestCancellation,
        withdrawProposal: makeCancellation(coordination(harness)).withdrawProposal,
        restartHold: makeRestartHoldPrograms(coordination(harness)),
        now: () => harness.readings.wallClockMilliseconds,
      });
      const first = await proposed(harness, composition, agentA, orders.routed, 'proposal-a');
      const second = await proposed(harness, composition, agentB, orders.routed, 'proposal-b');
      const listedIds = async (reader: VerifiedPrincipalContext) => {
        const listed = await invoke(composition, reader, actionListContract, {});
        if (listed.kind !== 'listed') throw new Error(`expected a list, got ${listed.kind}`);
        return listed.actions.map((action) => action.id).sort();
      };
      const usedRecords = () =>
        harness.query(
          "SELECT actor_id, subject_credential_ids_json FROM stendar_audit_records WHERE event_type = 'identity.owner.association.used' ORDER BY ordinal",
        );

      expect(await listedIds(associated)).toEqual([first.actionId, second.actionId].sort());
      expect(
        await invoke(composition, associated, actionReadContract, { actionId: second.actionId }),
      ).toEqual({ kind: 'visible', action: second.output.action, decisionMethod: null });
      expect(await listedIds(unrelated)).toEqual([]);
      expect(
        await invoke(composition, unrelated, actionReadContract, { actionId: first.actionId }),
      ).toEqual({ kind: 'unknown' });
      expect(await usedRecords()).toEqual([
        {
          actor_id: association.association.associationId,
          subject_credential_ids_json: JSON.stringify([credentialFor('c')]),
        },
        {
          actor_id: association.association.associationId,
          subject_credential_ids_json: JSON.stringify([credentialFor('c')]),
        },
      ]);

      const ownerPage = await invoke(composition, associated, actionListContract, { limit: 1 });
      if (ownerPage.kind !== 'listed') throw new Error(`expected a list, got ${ownerPage.kind}`);
      const restOfOwnerView = { limit: 1, cursor: ownerPage.nextCursor };
      expect(
        await invoke(composition, associated, actionListContract, restOfOwnerView),
      ).toMatchObject({ kind: 'listed', actions: [{ id: first.actionId }], nextCursor: null });

      await harness.write((context) =>
        revokeOwnerCredentialAssociation(context, {
          access: harness.access,
          grant: {
            principal: ownerNow,
            operationId: 'identity.owner.association.revoke',
            inputDigest: 'a'.repeat(64),
          },
          appendAudit,
          now: at(),
          associationId: association.association.associationId,
          expectedVersion: 1,
          ownerViewOperations,
        }),
      );
      expect(await listedIds(associated)).toEqual([]);
      expect(await invoke(composition, associated, actionListContract, restOfOwnerView)).toEqual({
        kind: 'invalid-request',
      });
      expect(
        await invoke(composition, associated, actionReadContract, { actionId: second.actionId }),
      ).toEqual({ kind: 'unknown' });
      expect(await usedRecords()).toHaveLength(4);
    });
  });

  it('listing with states scheduled returns only the caller scheduled actions and reusing its cursor without states is an invalid request', async () => {
    await withActions(async (harness, composition) => {
      const older = await proposed(harness, composition, agentA, orders.allowed, 'proposal-1');
      await proposed(harness, composition, agentA, orders.routed, 'proposal-2');
      await proposed(harness, composition, agentB, orders.allowed, 'proposal-3');
      const newer = await proposed(harness, composition, agentA, orders.allowed, 'proposal-4');

      const first = await invoke(composition, agentA, actionListContract, {
        states: ['scheduled'],
        limit: 1,
      });
      if (first.kind !== 'listed') throw new Error('expected a listed page');
      const rest = await invoke(composition, agentA, actionListContract, {
        states: ['scheduled'],
        limit: 1,
        cursor: first.nextCursor,
      });
      const unfiltered = await invoke(composition, agentA, actionListContract, {
        limit: 1,
        cursor: first.nextCursor,
      });

      expect(first).toMatchObject({
        kind: 'listed',
        actions: [{ id: newer.actionId, state: 'scheduled' }],
        nextCursor: matching.any(String),
      });
      expect(rest).toEqual({ kind: 'listed', actions: [older.output.action], nextCursor: null });
      expect(unfiltered).toEqual({ kind: 'invalid-request' });
    });
  });

  it('discloses every continuation cursor, never mistaking its random seal for a recovery code', async () => {
    await withActions(async (harness, composition) => {
      await proposed(harness, composition, agentA, orders.allowed, 'proposal-1');
      await proposed(harness, composition, agentA, orders.allowed, 'proposal-2');

      const cursors = new Set<string>();
      for (let listing = 0; listing < 6_000; listing += 1) {
        harness.readings.wallClockMilliseconds += 1;
        const page = await invoke(composition, agentA, actionListContract, { limit: 1 });
        if (page.kind !== 'listed' || page.nextCursor === null) {
          throw new Error('expected a continuation cursor');
        }
        cursors.add(page.nextCursor);
      }

      expect(cursors.size).toBe(6_000);
    });
  }, 120_000);

  it('cancelling a scheduled action stops it before any attempt and withdrawing an awaiting-approval action withdraws it', async () => {
    await withActions(async (harness, composition) => {
      const scheduled = await proposed(harness, composition, agentA, orders.allowed, 'proposal-1');
      const pending = await proposed(harness, composition, agentA, orders.routed, 'proposal-2');

      const cancelled = await invoke(
        composition,
        agentA,
        actionCancelContract,
        stopInput(scheduled.actionId, 'cancel-key-1'),
      );
      const withdrawn = await invoke(
        composition,
        agentA,
        actionWithdrawContract,
        stopInput(pending.actionId, 'withdraw-key-1'),
      );

      expect(scheduled.output.action).toMatchObject({ state: 'scheduled' });
      expect(cancelled).toMatchObject({
        kind: 'stopped',
        request: {
          id: matching.stringMatching(/^acr_[0-9a-f]{32}$/u),
          state: 'stopped_before_attempt',
        },
        action: {
          id: scheduled.actionId,
          state: 'cancelled',
          terminalCause: 'cancellation_requested',
        },
        replayed: false,
      });
      expect(pending.output.action).toMatchObject({ state: 'awaiting_approval' });
      expect(withdrawn).toMatchObject({
        kind: 'withdrawn',
        action: { id: pending.actionId, state: 'cancelled', terminalCause: 'requester_withdrawn' },
        replayed: false,
      });
    });
  });

  it('a human sets the restart hold from version 0 to 1 and reads it held with one restart-hold audit record', async () => {
    await withActions(async (harness, composition) => {
      const initial = await invoke(composition, human, actionRestartHoldReadContract, {});
      const set = await invoke(composition, human, actionRestartHoldSetContract, {
        expectedVersion: 0,
      });
      const read = await invoke(composition, human, actionRestartHoldReadContract, {});

      expect(initial).toEqual({
        kind: 'hold',
        held: false,
        version: 0,
        setByHumanId: null,
        recordedAt: null,
      });
      expect(set).toEqual({ kind: 'set', hold: { held: true, version: 1 } });
      expect(read).toEqual({
        kind: 'hold',
        held: true,
        version: 1,
        setByHumanId: String(enrolledHuman),
        recordedAt: iso(financialStart),
      });
      const audits = await restartHoldAudits(harness);
      expect(audits).toHaveLength(1);
      expect(audits[0]?.actor_id).toBe(String(enrolledHuman));
    });
  });

  it('a human clears a held restart hold with the clear operation and reads it lifted with a second restart-hold audit record', async () => {
    await withActions(async (harness, composition) => {
      await invoke(composition, human, actionRestartHoldSetContract, { expectedVersion: 0 });

      const cleared = await invoke(composition, human, actionRestartHoldClearContract, {
        expectedVersion: 1,
      });

      expect(cleared).toEqual({ kind: 'cleared', hold: { held: false, version: 2 } });
      expect(await invoke(composition, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: false,
        version: 2,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(2);
    });
  });

  it('refuses the restart-hold clear, which grants, when no owner decision is wired into the composition, and leaves the hold set', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const wired = compose(harness);
      await invoke(wired, human, actionRestartHoldSetContract, { expectedVersion: 0 });
      const unwired = compose(harness, undefined, 'absent');

      const refused = await dispatch(unwired, human, 'action.restart-hold.clear', {
        expectedVersion: 1,
      });

      expect(refused).toMatchObject({
        kind: 'invocation-rejected',
        code: 'OPERATION_UNAVAILABLE',
      });
      expect(JSON.stringify(refused)).toContain('no-owner-decision');
      expect(await invoke(wired, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: true,
        version: 1,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it('refuses the restart-hold clear when the owner decision names another operation or another input, or cannot be read, and leaves the hold set', async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const wired = compose(harness);
      await invoke(wired, human, actionRestartHoldSetContract, { expectedVersion: 0 });
      const decisions: readonly GrantAuthorization[] = [
        (request) =>
          Promise.resolve({
            kind: 'owner-decision',
            operationId: 'authority.emergency.resume',
            inputDigest: request.inputDigest,
          }),
        (request) =>
          Promise.resolve({
            kind: 'owner-decision',
            operationId: request.operationId,
            inputDigest: createHash('sha256').update('another input').digest('hex'),
          }),
        () => Promise.reject(new Error('owner record unreadable')),
      ];

      const refusals = [];
      for (const decision of decisions) {
        refusals.push(
          await dispatch(
            compose(harness, undefined, decision),
            human,
            'action.restart-hold.clear',
            {
              expectedVersion: 1,
            },
          ),
        );
      }

      expect(refusals).toEqual([
        matching.objectContaining({ kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' }),
        matching.objectContaining({ kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' }),
        matching.objectContaining({ kind: 'invocation-rejected', code: 'OPERATION_UNAVAILABLE' }),
      ]);
      expect(JSON.stringify(refusals[2])).toContain('owner-decision-unavailable');
      expect(await invoke(wired, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: true,
        version: 1,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it("refuses the restart-hold clear and its retry when the owner's authority changes before commit", async () => {
    await withFinancialDatabase(async (harness) => {
      await installGlobalRoute(harness);
      const wired = compose(harness);
      await invoke(wired, human, actionRestartHoldSetContract, { expectedVersion: 0 });
      let admissions = 0;
      const ownerDecisionsFromTheDatabase: GrantAuthorization = async (request) => {
        const decision = await harness.write((context) =>
          decideAsOwner(context, { access: harness.access, ...request }),
        );
        admissions += 1;
        if (admissions === 1) {
          await harness.execute(
            'UPDATE stendar_identity_humans SET authority_epoch = authority_epoch + 1 WHERE id = ?',
            [String(enrolledHuman)],
          );
        }
        return decision;
      };

      const composition = compose(harness, undefined, ownerDecisionsFromTheDatabase);
      const diagnostics: DisclosureDiagnostic[] = [];
      const clear = () =>
        dispatch(
          composition,
          human,
          'action.restart-hold.clear',
          { expectedVersion: 1 },
          diagnostics,
        );

      for (const attempt of [1, 2]) {
        expect(await clear()).toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_UNAVAILABLE',
          fieldIssues: [
            { path: ['operation'], message: matching.stringContaining('authority-stale') },
          ],
        });
        expect(admissions).toBe(attempt);
        expect(diagnostics).toEqual([]);
      }
      expect(await invoke(wired, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: true,
        version: 1,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it('the restart-hold set operation cannot lift a held restart hold, so only the clear operation widens', async () => {
    await withActions(async (harness, composition) => {
      await invoke(composition, human, actionRestartHoldSetContract, { expectedVersion: 0 });

      const lifted = await dispatch(composition, human, 'action.restart-hold.set', {
        held: false,
        expectedVersion: 1,
      });

      expect(lifted).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
      expect(await invoke(composition, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: true,
        version: 1,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it('a stale restart-hold version is a version conflict that leaves the hold unchanged', async () => {
    await withActions(async (harness, composition) => {
      await invoke(composition, human, actionRestartHoldSetContract, {
        expectedVersion: 0,
      });

      const stale = await invoke(composition, human, actionRestartHoldClearContract, {
        expectedVersion: 0,
      });

      expect(stale).toEqual({ kind: 'version_conflict', hold: { held: true, version: 1 } });
      expect(await invoke(composition, human, actionRestartHoldReadContract, {})).toMatchObject({
        held: true,
        version: 1,
      });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it('setting the restart hold succeeds while trusted time is uncertain', async () => {
    await withActions(async (harness, composition) => {
      const plan = await storedPlan(harness, agentA, orders.routed);
      await harness.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      harness.readings.wallClockMilliseconds = financialStart - 600_000;
      harness.readings.monotonicMilliseconds = financialStart + 1_000;

      const proposal = await invoke(
        composition,
        agentA,
        actionProposeContract,
        proposalInput(plan, 'proposal-key-1'),
      );
      const set = await invoke(composition, human, actionRestartHoldSetContract, {
        expectedVersion: 0,
      });

      expect(proposal).toMatchObject({ kind: 'rejected', reason: 'clock-uncertain' });
      expect(set).toEqual({ kind: 'set', hold: { held: true, version: 1 } });
      expect(await restartHoldAudits(harness)).toHaveLength(1);
    });
  });

  it('a credential without actions:propose sees action.propose as limited with MISSING_SCOPE', async () => {
    await withActions(async (_harness, composition) => {
      const definition = composition.registry.resolve(OperationIdSchema.parse('action.propose'));
      if (definition === undefined) throw new Error('expected action.propose to be registered');

      expect(
        assessOperationAvailability(readOnlyAgentA, definition.contract, [
          { family: 'actions', status: 'active', restoringUnit: null },
        ]),
      ).toMatchObject({ kind: 'limited', blocker: { code: 'MISSING_SCOPE' } });
      expect(
        await dispatch(composition, readOnlyAgentA, 'action.propose', {
          idempotencyKey: 'proposal-key-1',
          callerRequestId: 'caller-1',
          planId: `pln_${'0'.repeat(32)}`,
          planDigest: '0'.repeat(64),
        }),
      ).toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
    });
  });

  it('no operation output carries a correlation ID, an evidence payload, or a plan envelope field', async () => {
    await withActions(async (harness, composition) => {
      const { output, actionId } = await proposed(
        harness,
        composition,
        agentA,
        orders.sentinel,
        'proposal-key-1',
      );
      const attempt = await committedAttempt(harness, actionId);
      await harness.write((context) =>
        appendOutcomeEvidence(context, {
          access: harness.access,
          attemptId: attemptId(attempt.attemptId),
          evidence: [
            {
              kind: 'submission_accepted',
              payload: { note: evidenceSentinel },
              digest: sha256(evidenceSentinel),
              executionPosture: 'verification_fixture',
              sourceSequence: null,
              observedAt: iso(financialStart + 2_000),
            },
          ],
          recordedAt: iso(financialStart + 2_000),
        }),
      );

      const cancelled = await invoke(
        composition,
        agentA,
        actionCancelContract,
        stopInput(actionId, 'cancel-key-1'),
      );
      const cancellationAttempt = await harness.write((context) =>
        recordCancellationAttempt(context, {
          access: harness.access,
          actionId: actionIdOf(actionId),
          executionGeneration: attempt.executionGeneration,
          recordedAt: iso(financialStart + 3_000),
        }),
      );
      if (cancellationAttempt.kind !== 'recorded') {
        throw new Error(`expected a cancellation attempt ${cancellationAttempt.kind}`);
      }
      const read = await invoke(composition, agentA, actionReadContract, { actionId });
      const listed = await invoke(composition, agentA, actionListContract, {});

      expect(cancelled).toMatchObject({
        kind: 'requested',
        action: { attempts: [{ kind: 'submission', ordinal: 0 }] },
      });
      expect(read).toMatchObject({
        kind: 'visible',
        action: {
          attempts: [
            { kind: 'submission', ordinal: 0 },
            { kind: 'cancellation', ordinal: 1 },
          ],
        },
      });
      const serialized = JSON.stringify([output, cancelled, read, listed]);
      for (const forbidden of [
        envelopeSentinel,
        evidenceSentinel,
        cancellationAttempt.attempt.correlationId,
        '"correlationId"',
        '"envelope"',
        '"payload"',
        '"evidence"',
        '"memo"',
      ]) {
        expect(serialized.includes(forbidden), forbidden).toBe(false);
      }
    });
  });
});
