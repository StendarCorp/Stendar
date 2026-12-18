import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ExecutionUncertain,
  type ActionScopedAccess,
  type ExecutionPortBlocker,
  type ProviderEvidence,
  type ProviderEvidenceKind,
  type ReadOnlyAccess,
  type StoredPlan,
} from '@stendar/control/actions';
import { createActionRecord, recordCancellationRequest } from '@stendar/control/actions/assembly';
import { controlChangeRequestId } from '@stendar/control/authority/control-changes';
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { makeActionWorker } from '@stendar/control/coordination/action-worker';
import { makeCancellationAttempt } from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  makeInFlightPortCalls,
  makeOutcomeRecording,
} from '@stendar/control/coordination/outcome-recording';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import {
  advanceExecutionGeneration,
  commitAdmissionEpoch,
} from '@stendar/control/lifecycle/assembly';
import { runtimeInstanceId, type TransactionContext } from '@stendar/control/resources';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  ExchangeQuoteSchema,
  exchangeCapabilityDigest,
  exchangeEffectFactsV2,
  exchangeEvidence,
  exchangePlanDigestV2,
  type ExchangeEnvelopeV2,
  type ExchangeExecutionBinding,
  type ExchangeLookupResult,
} from '@stendar/feature-exchange';
import {
  makeExecutionPortCatalog,
  type ResolvableConnection,
} from '../../src/exchange-lifecycle/binding-resolver.js';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { matching } from '../../../../tests/matchers.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const workerInstance = 'resolver-worker-1';
const connectionId = 'con_0123456789abcdef0123456789abcdef';
const fixtureConnectionId = 'con_fedcba9876543210fedcba9876543210';
const staticBindingId = 'verification-venue';

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: `ncr_${'a'.repeat(32)}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose', 'actions:cancel'],
});

const capabilityFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
  lookup: 'conclusive',
  ordering: 'source_sequence',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 25,
});
const capabilityDigest = exchangeCapabilityDigest(capabilityFacts);

const envelopeFor = (input: {
  readonly bindingId: string;
  readonly revision: number;
  readonly posture: 'live_rail' | 'verification_fixture';
}): ExchangeEnvelopeV2 =>
  ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'default',
    accountId: 'venue-account-1',
    baseAsset: 'VTK',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '10',
    orderType: 'limit',
    limitPrice: '1',
    worstPrice: null,
    timeInForce: 'good_til_cancelled',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: '0.04',
    feeRate: null,
    completion: { kind: 'exact', quantity: '10' },
    executionBinding: {
      bindingId: input.bindingId,
      revision: input.revision,
      capabilityDigest,
      connectorId: null,
    },
    executionPosture: input.posture,
    requiredRecoveryStrength: 'conclusive_lookup',
    validUntil: iso(financialStart + 900_000),
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });

const connection = (overrides: Partial<ResolvableConnection> = {}): ResolvableConnection => ({
  connectionId,
  connectorId: 'coinbase-advanced-trade',
  connectorRevision: 1,
  rail: 'live_rail',
  state: 'active',
  version: 1,
  workspaceId: 'default',
  ...overrides,
});

const item = <Kind extends ProviderEvidenceKind>(
  kind: Kind,
  sourceSequence: number,
  payload: Parameters<typeof exchangeEvidence<Kind>>[0]['payload'],
) =>
  exchangeEvidence({
    kind,
    payload,
    sourceSequence,
    observedAt: iso(financialStart + sourceSequence * 1_000),
    executionPosture: 'live_rail',
  });

const orderRef = (actionId: string) => `order-${actionId}`;

const fullFill = (actionId: string): readonly ProviderEvidence[] => [
  item('submission_accepted', 1, { orderRef: orderRef(actionId), correlationId: actionId }),
  item('fill', 2, {
    orderRef: orderRef(actionId),
    fillRef: `${orderRef(actionId)}-f1`,
    quantity: '10',
    price: '1',
    fee: '0.01',
    feeAsset: 'USD',
  }),
  item('order_status', 3, {
    orderRef: orderRef(actionId),
    status: 'filled',
    filledQuantity: '10',
    remainingQuantity: '0',
  }),
];

type Submission = Effect.Effect<readonly ProviderEvidence[], ExecutionUncertain>;

interface VenueScript {
  submit: (access: ActionScopedAccess) => Submission;
  quoteAvailable: boolean;
}

interface VenueCalls {
  readonly quotes: string[];
  readonly submits: string[];
  readonly lookups: string[];
  readonly cancels: string[];
  readonly built: ResolvableConnection[];
}

const venue = () => {
  const calls: VenueCalls = { quotes: [], submits: [], lookups: [], cancels: [], built: [] };
  const script: VenueScript = {
    submit: (access) => Effect.succeed(fullFill(access.actionId)),
    quoteAvailable: true,
  };
  const bindingFor = (listed: ResolvableConnection): ExchangeExecutionBinding => {
    calls.built.push(listed);
    return {
      bindingId: listed.connectionId,
      revision: listed.connectorRevision,
      capabilityFacts,
      capabilityDigest,
      executionPosture: listed.rail,
      quote: (access: ReadOnlyAccess) =>
        Effect.sync(() => {
          calls.quotes.push(access.bindingId);
          return script.quoteAvailable
            ? {
                kind: 'quote' as const,
                quote: ExchangeQuoteSchema.parse({
                  instrumentId: 'VTK-USD',
                  bid: '0.99',
                  ask: '1',
                  observedAt: iso(financialStart),
                  sourceSequence: 1,
                }),
              }
            : { kind: 'unavailable' as const };
        }),
      observe: () => Effect.succeed(null),
      submit: (access) =>
        Effect.suspend(() => {
          calls.submits.push(access.actionId);
          return script.submit(access);
        }),
      lookup: (access) =>
        Effect.sync((): ExchangeLookupResult => {
          calls.lookups.push(access.bindingId);
          return { kind: 'unavailable' };
        }),
      cancel: (access) =>
        Effect.sync(() => {
          calls.cancels.push(access.actionId);
          return [item('cancellation_pending', 4, {})];
        }),
    };
  };
  return { calls, script, bindingFor };
};

interface World {
  connections: ResolvableConnection[];
}

const catalogFor = (
  world: World,
  bindingFor: (listed: ResolvableConnection) => ExchangeExecutionBinding,
  options: {
    readonly staticBindings?: ReadonlyMap<string, ExchangeExecutionBinding>;
    readonly lineageRails?: ReadonlyArray<'live_rail' | 'verification_fixture'>;
  } = {},
) =>
  makeExecutionPortCatalog({
    staticBindings: options.staticBindings ?? new Map(),
    lineageRails: options.lineageRails ?? ['live_rail'],
    listConnections: () => Effect.sync(() => [...world.connections]),
    bindingFor,
  });

type Catalog = ReturnType<typeof makeExecutionPortCatalog>;

const dependencies = (harness: FinancialHarness) => ({
  resource: harness.resource,
  access: harness.access,
  clock: harness.clock,
});

const lifecycleAccess = (harness: FinancialHarness) => ({
  queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
    harness.resource.writeTransaction(context).queryValue(sql, parameters),
  execute: harness.access.execute,
});

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

const prepareWorld = async (harness: FinancialHarness): Promise<Fence> => {
  await harness.write((context) => {
    for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, definition.createStatement);
    }
  });
  return harness.write((context) => ({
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
};

const createGrant = async (harness: FinancialHarness): Promise<string> => {
  const requestId = controlChangeRequestId(`ccr_${'1'.repeat(32)}`);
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
        proposal: {
          kind: 'create_standing_authorization',
          document: StandingAuthorizationDocumentSchema.parse({
            subject: { principalKind: 'agent', principalId: 'agent-1' },
            workspaceId: 'default',
            effectType: 'exchange',
            accounts: { kind: 'list', values: ['venue-account-1'] },
            instruments: { kind: 'list', values: ['VTK-USD'] },
            sides: { kind: 'any' },
            executionPostures: { kind: 'list', values: ['live_rail', 'verification_fixture'] },
            executionBindings: { kind: 'any' },
            perActionNotional: { kind: 'bounded', amount: '20' },
            rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
            rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
            expiry: { kind: 'no_expiry' },
            composition: { kind: 'standalone_only' },
            uncertainty: { kind: 'none' },
          }),
        },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: 'caller-grant-1',
        assignment: null,
      },
    }),
  );
  const rows = await harness.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE accepted_request_id = ?',
    [requestId],
  );
  return String(rows[0]?.id);
};

const scheduleExchange = async (
  harness: FinancialHarness,
  input: {
    readonly grant: string;
    readonly caller: string;
    readonly bindingId?: string;
    readonly revision?: number;
    readonly posture?: 'live_rail' | 'verification_fixture';
  },
): Promise<{ readonly actionId: string; readonly plan: StoredPlan }> => {
  const posture = input.posture ?? 'live_rail';
  const envelope = envelopeFor({
    bindingId: input.bindingId ?? connectionId,
    revision: input.revision ?? 1,
    posture,
  });
  const stored = await Effect.runPromise(
    makePlanStorage(dependencies(harness))(agent, () => ({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        envelope,
        digest: exchangePlanDigestV2(envelope),
        effectFacts: exchangeEffectFactsV2(envelope),
        preview: { summary: 'Buy VTK' },
        executionPosture: posture,
        validUntil: envelope.validUntil,
      },
    })),
  );
  if (stored.kind !== 'stored') throw new Error(`expected a stored plan ${stored.kind}`);
  const action = await harness.write((context) =>
    createActionRecord(context, {
      access: harness.access,
      plan: stored.plan,
      principal: agent,
      callerRequestId: input.caller,
      coverageCutoff: 1,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: {
          kind: 'standing_authorization',
          standingAuthorizationId: input.grant,
          standingAuthorizationVersion: 1,
        },
      },
      recordedAt: iso(financialStart),
    }),
  );
  return { actionId: action.record.id, plan: stored.plan };
};

const programs = (harness: FinancialHarness, portCatalog: Catalog) => {
  const base = dependencies(harness);
  const inFlight = makeInFlightPortCalls();
  const { commitOutcome } = makeOutcomeRecording({ ...base, ports: [], portCatalog });
  const cancellationAttempt = makeCancellationAttempt({
    ...base,
    ports: [],
    portCatalog,
    inFlight,
    commitOutcome,
  });
  const worker = makeActionWorker({
    ...base,
    ports: [],
    portCatalog,
    inFlight,
    executionStart: makeExecutionStart({
      ...base,
      materialBuilders: {},
      runtimeInstanceId: 'runtime-binding-resolver',
    }),
    commitment: makeCommitment(base),
    commitOutcome,
    cancellationAttempt,
  });
  const reconciliation = makeReconciliation({
    ...base,
    ports: [],
    portCatalog,
    inFlight,
    commitOutcome,
  });
  return { worker, reconciliation, cancellationAttempt };
};

const workerInput = (fence: Fence) => ({
  admissionEpoch: fence.admissionEpoch,
  executionGeneration: fence.executionGeneration,
  instanceId: workerInstance,
  activatedAt: iso(financialStart),
});

const parsedBlocker = (value: unknown): unknown => {
  if (value === null) return null;
  if (typeof value !== 'string') throw new TypeError('blocker_json must be text or null');
  return JSON.parse(value);
};

const actionRow = async (harness: FinancialHarness, actionId: string) => {
  const row = (
    await harness.query(
      'SELECT state, terminal_cause, blocker_json FROM stendar_actions_records WHERE id = ?',
      [actionId],
    )
  )[0];
  return {
    state: row?.state,
    terminalCause: row?.terminal_cause,
    blocker: parsedBlocker(row?.blocker_json),
  };
};

const AuditEvidenceSchema = z.looseObject({
  blocker: z.object({
    code: z.string(),
    message: z.string(),
    details: z.strictObject({ bindingId: z.string() }),
  }),
});

const blockedAudits = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT scope, evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.blocked' ORDER BY ordinal",
    )
  ).map((row) => ({
    scope: row.scope,
    blocker: AuditEvidenceSchema.parse(JSON.parse(String(row.evidence_json))).blocker,
  }));

const UNBLOCKED_EVENT = 'action.execution.unblocked';

const blockerHistory = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT scope, event_type, evidence_json FROM stendar_audit_records WHERE event_type IN ('action.execution.blocked', 'action.execution.unblocked') ORDER BY ordinal",
    )
  ).map((row) => ({
    scope: row.scope,
    blocker:
      row.event_type === UNBLOCKED_EVENT
        ? null
        : AuditEvidenceSchema.parse(JSON.parse(String(row.evidence_json))).blocker,
  }));

const reservationStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query(
      'SELECT status FROM stendar_authority_reservations WHERE action_id = ? ORDER BY rowid',
      [actionId],
    )
  ).map((row) => row.status);

const claimStatuses = async (harness: FinancialHarness, actionId: string) =>
  (
    await harness.query('SELECT status FROM stendar_actions_claims WHERE action_id = ?', [actionId])
  ).map((row) => row.status);

const bindingBlocker = (code: ExecutionPortBlocker, bindingId = connectionId): unknown =>
  matching.objectContaining({ code, details: { bindingId } });

const uncertainSubmit = (): Submission =>
  Effect.fail(new ExecutionUncertain({ reason: 'venue_response_lost' }));

const attemptedAction = async (
  harness: FinancialHarness,
  input: {
    readonly world: World;
    readonly scripted: ReturnType<typeof venue>;
    readonly catalog: Catalog;
    readonly fence: Fence;
  },
) => {
  const grant = await createGrant(harness);
  const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-attempted' });
  input.scripted.script.submit = uncertainSubmit;
  await Effect.runPromise(
    programs(harness, input.catalog).worker.runActionWorkerPass(workerInput(input.fence)),
  );
  expect(await actionRow(harness, actionId)).toStrictEqual({
    state: 'reconciliation_required',
    terminalCause: null,
    blocker: null,
  });
  return actionId;
};

afterEach(() => {
  removeFinancialDatabases();
});

describe('execution port catalog from connections', () => {
  it('a connection added to the list after the catalog was built resolves on the next refresh, before which it is BINDING_UNAVAILABLE', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const grant = await createGrant(harness);
      await prepareWorld(harness);
      const { plan } = await scheduleExchange(harness, { grant, caller: 'caller-added' });
      await Effect.runPromise(catalog.refresh());
      expect(catalog.portFor(plan, 'before_attempt')).toStrictEqual({
        kind: 'unavailable',
        blocker: 'BINDING_UNAVAILABLE',
      });
      expect(catalog.exchangeBinding(connectionId)).toBeNull();

      world.connections.push(connection());
      await Effect.runPromise(catalog.refresh());

      const resolved = catalog.portFor(plan, 'before_attempt');
      expect(resolved.kind).toBe('port');
      expect(resolved.kind === 'port' ? resolved.port.bindingId : null).toBe(connectionId);
      expect(catalog.exchangeBinding(connectionId)?.bindingId).toBe(connectionId);
    });
  });

  it('a connection whose version did not change keeps the same binding instance across refreshes and builds it once', async () => {
    const world: World = { connections: [connection()] };
    const scripted = venue();
    const catalog = catalogFor(world, scripted.bindingFor);
    await Effect.runPromise(catalog.refresh());
    const first = catalog.exchangeBinding(connectionId);

    await Effect.runPromise(catalog.refresh());

    expect(catalog.exchangeBinding(connectionId)).toBe(first);
    expect(scripted.calls.built).toHaveLength(1);
  });

  it('a connection whose version changed gets a newly built binding on the next refresh', async () => {
    const world: World = { connections: [connection()] };
    const scripted = venue();
    const catalog = catalogFor(world, scripted.bindingFor);
    await Effect.runPromise(catalog.refresh());
    const first = catalog.exchangeBinding(connectionId);
    world.connections = [connection({ version: 2 })];

    await Effect.runPromise(catalog.refresh());

    expect(catalog.exchangeBinding(connectionId)).not.toBe(first);
    expect(scripted.calls.built).toHaveLength(2);
  });

  it('the catalog never resolves a verification_fixture connection in an ordinary lineage and never builds its binding', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = {
        connections: [
          connection({ connectionId: fixtureConnectionId, rail: 'verification_fixture' }),
        ],
      };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor, { lineageRails: ['live_rail'] });
      const grant = await createGrant(harness);
      await prepareWorld(harness);
      const { plan } = await scheduleExchange(harness, {
        grant,
        caller: 'caller-fixture',
        bindingId: fixtureConnectionId,
        posture: 'verification_fixture',
      });

      await Effect.runPromise(catalog.refresh());

      expect(catalog.portFor(plan, 'before_attempt')).toStrictEqual({
        kind: 'unavailable',
        blocker: 'BINDING_UNAVAILABLE',
      });
      expect(catalog.portFor(plan, 'after_attempt')).toStrictEqual({
        kind: 'unavailable',
        blocker: 'BINDING_UNAVAILABLE',
      });
      expect(catalog.exchangeBinding(fixtureConnectionId)).toBeNull();
      expect(scripted.calls.built).toStrictEqual([]);
    });
  });

  it('a blocked or disconnected connection has no exchange binding for planning, and a blocked one builds no binding', async () => {
    const world: World = {
      connections: [
        connection({ state: 'blocked' }),
        connection({ connectionId: fixtureConnectionId, state: 'disconnected' }),
      ],
    };
    const scripted = venue();
    const catalog = catalogFor(world, scripted.bindingFor);

    await Effect.runPromise(catalog.refresh());

    expect(catalog.exchangeBinding(connectionId)).toBeNull();
    expect(catalog.exchangeBinding(fixtureConnectionId)).toBeNull();
    expect(scripted.calls.built).toStrictEqual([]);
  });

  it('a static binding resolves in both stages whatever its revision, and its exchange binding is returned for planning', async () => {
    await withFinancialDatabase(async (harness) => {
      const scripted = venue();
      const staticBinding = scripted.bindingFor(
        connection({ connectionId: staticBindingId, rail: 'verification_fixture' }),
      );
      const catalog = catalogFor({ connections: [] }, scripted.bindingFor, {
        staticBindings: new Map([[staticBindingId, staticBinding]]),
        lineageRails: ['verification_fixture'],
      });
      const grant = await createGrant(harness);
      await prepareWorld(harness);
      const { plan } = await scheduleExchange(harness, {
        grant,
        caller: 'caller-static',
        bindingId: staticBindingId,
        revision: 7,
        posture: 'verification_fixture',
      });
      await Effect.runPromise(catalog.refresh());

      for (const stage of ['before_attempt', 'after_attempt'] as const) {
        const resolved = catalog.portFor(plan, stage);
        expect(resolved.kind === 'port' ? resolved.port.bindingId : resolved).toBe(staticBindingId);
      }
      expect(catalog.exchangeBinding(staticBindingId)).toBe(staticBinding);
    });
  });

  it('a binding factory that throws or returns another binding ID or posture than its connection leaves that connection BINDING_UNAVAILABLE in both stages while the refresh succeeds', async () => {
    await withFinancialDatabase(async (harness) => {
      const scripted = venue();
      const grant = await createGrant(harness);
      await prepareWorld(harness);
      const { plan } = await scheduleExchange(harness, { grant, caller: 'caller-tampered' });
      for (const bindingFor of [
        (): ExchangeExecutionBinding => {
          throw new Error('client factory failed');
        },
        (listed: ResolvableConnection) => ({
          ...scripted.bindingFor(listed),
          bindingId: 'con_ffffffffffffffffffffffffffffffff',
        }),
        (listed: ResolvableConnection) => ({
          ...scripted.bindingFor(listed),
          executionPosture: 'verification_fixture' as const,
        }),
      ]) {
        const catalog = catalogFor({ connections: [connection()] }, bindingFor);

        await Effect.runPromise(catalog.refresh());

        for (const stage of ['before_attempt', 'after_attempt'] as const) {
          expect(catalog.portFor(plan, stage)).toStrictEqual({
            kind: 'unavailable',
            blocker: 'BINDING_UNAVAILABLE',
          });
        }
        expect(catalog.exchangeBinding(connectionId)).toBeNull();
      }
    });
  });

  it('a binding factory that throws is called again on the next refresh at the same connection version, and the connection resolves once the factory succeeds, while another connection resolves throughout', async () => {
    await withFinancialDatabase(async (harness) => {
      const scripted = venue();
      const otherConnectionId = 'con_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
      const factory = { failing: true, calls: 0 };
      const catalog = catalogFor(
        { connections: [connection(), connection({ connectionId: otherConnectionId })] },
        (listed) => {
          if (listed.connectionId !== connectionId) return scripted.bindingFor(listed);
          factory.calls += 1;
          if (factory.failing) throw new Error('client factory failed');
          return scripted.bindingFor(listed);
        },
      );
      const grant = await createGrant(harness);
      await prepareWorld(harness);
      const { plan } = await scheduleExchange(harness, { grant, caller: 'caller-unbuilt' });
      await Effect.runPromise(catalog.refresh());
      expect(catalog.portFor(plan, 'before_attempt')).toStrictEqual({
        kind: 'unavailable',
        blocker: 'BINDING_UNAVAILABLE',
      });
      expect(catalog.exchangeBinding(otherConnectionId)?.bindingId).toBe(otherConnectionId);
      factory.failing = false;

      await Effect.runPromise(catalog.refresh());

      const resolved = catalog.portFor(plan, 'before_attempt');
      expect(resolved.kind).toBe('port');
      expect(resolved.kind === 'port' ? resolved.port.bindingId : null).toBe(connectionId);
      expect(factory.calls).toBe(2);
      expect(catalog.exchangeBinding(otherConnectionId)?.bindingId).toBe(otherConnectionId);
    });
  });

  it('a binding factory that returns another binding ID than its connection is not called again while the connection version is unchanged', async () => {
    const scripted = venue();
    const world: World = { connections: [connection()] };
    const factory = { calls: 0 };
    const catalog = catalogFor(world, (listed) => {
      factory.calls += 1;
      return { ...scripted.bindingFor(listed), bindingId: 'con_ffffffffffffffffffffffffffffffff' };
    });

    await Effect.runPromise(catalog.refresh());
    await Effect.runPromise(catalog.refresh());
    expect(factory.calls).toBe(1);
    world.connections = [connection({ version: 2 })];
    await Effect.runPromise(catalog.refresh());

    expect(factory.calls).toBe(2);
    expect(catalog.exchangeBinding(connectionId)).toBeNull();
  });
});

describe('coordination with the execution port catalog', () => {
  it('before its attempt, a blocked connection leaves the action scheduled with BINDING_UNAVAILABLE, no claim, no reservation, and no venue call, and it succeeds once the connection is active again', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection({ state: 'blocked' })] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-blocked' });
      const { worker } = programs(harness, catalog);

      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        blocker: bindingBlocker('BINDING_UNAVAILABLE'),
      });
      expect(await claimStatuses(harness, actionId)).toStrictEqual([]);
      expect(await reservationStatuses(harness, actionId)).toStrictEqual([]);
      expect(scripted.calls.quotes).toStrictEqual([]);
      expect(await blockedAudits(harness)).toStrictEqual([
        { scope: 'default', blocker: bindingBlocker('BINDING_UNAVAILABLE') },
      ]);

      world.connections = [connection({ version: 2 })];
      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'succeeded',
        terminalCause: null,
        blocker: null,
      });
      expect(scripted.calls.submits).toStrictEqual([actionId]);
    });
  });

  it('a blocked action polled ten times records its blocker once with one audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection({ state: 'blocked' })] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-polled' });
      const { worker } = programs(harness, catalog);

      for (let poll = 0; poll < 10; poll += 1) {
        await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));
      }

      expect((await actionRow(harness, actionId)).blocker).toStrictEqual(
        bindingBlocker('BINDING_UNAVAILABLE'),
      );
      expect(await blockedAudits(harness)).toHaveLength(1);
    });
  });

  it('after the connection is active again the blocker clears, and a second outage records a new blocker and audit record', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection({ state: 'blocked' })] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-outages' });
      const { worker } = programs(harness, catalog);
      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      scripted.script.quoteAvailable = false;
      world.connections = [connection({ version: 2 })];
      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));
      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        blocker: null,
      });

      world.connections = [connection({ state: 'blocked', version: 3 })];
      await Effect.runPromise(worker.runActionWorkerPass(workerInput(fence)));

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        blocker: bindingBlocker('BINDING_UNAVAILABLE'),
      });
      expect(await blockedAudits(harness)).toHaveLength(2);
    });
  });

  it('a disconnected connection makes an unstarted action wait with BINDING_UNAVAILABLE', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection({ state: 'disconnected' })] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-gone' });

      await Effect.runPromise(
        programs(harness, catalog).worker.runActionWorkerPass(workerInput(fence)),
      );

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'scheduled',
        terminalCause: null,
        blocker: bindingBlocker('BINDING_UNAVAILABLE'),
      });
    });
  });

  it('after its attempt, a disconnected connection makes reconciliation report BINDING_DISCONNECTED, keep the reservation, and make no venue call', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const actionId = await attemptedAction(harness, { world, scripted, catalog, fence });
      world.connections = [connection({ state: 'disconnected', version: 2 })];

      await Effect.runPromise(
        programs(harness, catalog).reconciliation.reconcileOnce({
          executionGeneration: fence.executionGeneration,
        }),
      );

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'reconciliation_required',
        terminalCause: null,
        blocker: bindingBlocker('BINDING_DISCONNECTED'),
      });
      expect(await reservationStatuses(harness, actionId)).toStrictEqual(['active']);
      expect(scripted.calls.lookups).toStrictEqual([]);
      expect(await blockedAudits(harness)).toStrictEqual([
        { scope: 'default', blocker: bindingBlocker('BINDING_DISCONNECTED') },
      ]);
    });
  });

  it('an unstarted action whose plan names connector revision 1 against a binding at revision 2 ends plan_out_of_envelope without a submit', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection({ connectorRevision: 2 })] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-revision' });

      await Effect.runPromise(
        programs(harness, catalog).worker.runActionWorkerPass(workerInput(fence)),
      );

      expect(await actionRow(harness, actionId)).toMatchObject({
        state: 'plan_stale',
        terminalCause: 'plan_out_of_envelope',
      });
      expect(scripted.calls.submits).toStrictEqual([]);
    });
  });

  it('an action with an attempt at connector revision 1 against a binding at revision 2 reports CONNECTOR_REVISION_UNAVAILABLE and keeps its exposure', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const actionId = await attemptedAction(harness, { world, scripted, catalog, fence });
      world.connections = [connection({ connectorRevision: 2, version: 2 })];

      await Effect.runPromise(
        programs(harness, catalog).reconciliation.reconcileOnce({
          executionGeneration: fence.executionGeneration,
        }),
      );

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'reconciliation_required',
        terminalCause: null,
        blocker: bindingBlocker('CONNECTOR_REVISION_UNAVAILABLE'),
      });
      expect(await reservationStatuses(harness, actionId)).toStrictEqual(['active']);
      expect(scripted.calls.lookups).toStrictEqual([]);
    });
  });

  it('reconciliation clears a recovery blocker once the binding resolves again and looks the attempt up, and a second outage records a new blocker, with an audit record for each blocker change', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const actionId = await attemptedAction(harness, { world, scripted, catalog, fence });
      const { reconciliation } = programs(harness, catalog);
      const reconcile = () =>
        Effect.runPromise(
          reconciliation.reconcileOnce({ executionGeneration: fence.executionGeneration }),
        );
      world.connections = [connection({ state: 'blocked', version: 2 })];
      await reconcile();
      await reconcile();
      expect(await blockedAudits(harness)).toHaveLength(1);

      world.connections = [connection({ version: 3 })];
      await reconcile();
      expect((await actionRow(harness, actionId)).blocker).toBeNull();
      expect(scripted.calls.lookups).toStrictEqual([connectionId]);

      world.connections = [connection({ state: 'blocked', version: 4 })];
      await reconcile();

      expect(await actionRow(harness, actionId)).toStrictEqual({
        state: 'reconciliation_required',
        terminalCause: null,
        blocker: bindingBlocker('BINDING_UNAVAILABLE'),
      });
      expect(await blockerHistory(harness)).toStrictEqual([
        { scope: 'default', blocker: bindingBlocker('BINDING_UNAVAILABLE') },
        { scope: 'default', blocker: null },
        { scope: 'default', blocker: bindingBlocker('BINDING_UNAVAILABLE') },
      ]);
      expect(await reservationStatuses(harness, actionId)).toStrictEqual(['active']);
    });
  });

  it('a cancellation request for an attempted action whose binding is disconnected stays requested with no cancel call', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const actionId = await attemptedAction(harness, { world, scripted, catalog, fence });
      const requested = await harness.write((context) =>
        recordCancellationRequest(context, {
          access: harness.access,
          actionId,
          requester: agent,
          callerRequestId: 'caller-cancel-1',
          recordedAt: iso(financialStart),
        }),
      );
      if (requested.kind !== 'after_attempt')
        throw new Error(`expected a request ${requested.kind}`);
      world.connections = [connection({ state: 'disconnected', version: 2 })];

      const result = await Effect.runPromise(
        programs(harness, catalog).cancellationAttempt.runCancellationAttempt({
          requestId: requested.request.id,
          executionGeneration: fence.executionGeneration,
        }),
      );

      expect(result).toStrictEqual({
        kind: 'binding_unavailable',
        blocker: 'BINDING_DISCONNECTED',
      });
      expect(scripted.calls.cancels).toStrictEqual([]);
      expect(
        (
          await harness.query(
            'SELECT state FROM stendar_actions_cancellation_requests WHERE id = ?',
            [requested.request.id],
          )
        ).map((row) => row.state),
      ).toStrictEqual(['awaiting_attempt']);
      expect(await reservationStatuses(harness, actionId)).toStrictEqual(['active']);
    });
  });

  it('a cancellation attempt on a binding that resolves again clears the stored binding blocker with an audit record and calls cancel once', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const actionId = await attemptedAction(harness, { world, scripted, catalog, fence });
      world.connections = [connection({ state: 'disconnected', version: 2 })];
      await Effect.runPromise(
        programs(harness, catalog).reconciliation.reconcileOnce({
          executionGeneration: fence.executionGeneration,
        }),
      );
      expect((await actionRow(harness, actionId)).blocker).toStrictEqual(
        bindingBlocker('BINDING_DISCONNECTED'),
      );
      const requested = await harness.write((context) =>
        recordCancellationRequest(context, {
          access: harness.access,
          actionId,
          requester: agent,
          callerRequestId: 'caller-cancel-2',
          recordedAt: iso(financialStart),
        }),
      );
      if (requested.kind !== 'after_attempt')
        throw new Error(`expected a request ${requested.kind}`);
      world.connections = [connection({ version: 3 })];

      const result = await Effect.runPromise(
        programs(harness, catalog).cancellationAttempt.runCancellationAttempt({
          requestId: requested.request.id,
          executionGeneration: fence.executionGeneration,
        }),
      );

      expect(result.kind).toBe('completed');
      expect(scripted.calls.cancels).toStrictEqual([actionId]);
      expect((await actionRow(harness, actionId)).blocker).toBeNull();
      expect(await blockerHistory(harness)).toStrictEqual([
        { scope: 'default', blocker: bindingBlocker('BINDING_DISCONNECTED') },
        { scope: 'default', blocker: null },
      ]);
    });
  });

  it('evidence for an attempt is kept when a refresh during the submit finds its connection disconnected, and the outcome stays open in reconciliation_required with its reservation', async () => {
    await withFinancialDatabase(async (harness) => {
      const world: World = { connections: [connection()] };
      const scripted = venue();
      const catalog = catalogFor(world, scripted.bindingFor);
      const fence = await prepareWorld(harness);
      const grant = await createGrant(harness);
      const { actionId } = await scheduleExchange(harness, { grant, caller: 'caller-race' });
      scripted.script.submit = (access) =>
        Effect.suspend(() => {
          world.connections = [connection({ state: 'disconnected', version: 2 })];
          return Effect.as(catalog.refresh(), fullFill(access.actionId));
        });

      await Effect.runPromise(
        programs(harness, catalog).worker.runActionWorkerPass(workerInput(fence)),
      );

      expect(await actionRow(harness, actionId)).toMatchObject({
        state: 'reconciliation_required',
        terminalCause: null,
      });
      expect(await reservationStatuses(harness, actionId)).toStrictEqual(['active']);
      expect(
        (
          await harness.query(
            'SELECT COUNT(*) AS count FROM stendar_actions_outcome_evidence WHERE attempt_id IN (SELECT id FROM stendar_actions_attempts WHERE action_id = ?)',
            [actionId],
          )
        )[0]?.count,
      ).toBe(3);
    });
  });
});
