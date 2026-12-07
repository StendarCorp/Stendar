import { createHash } from 'node:crypto';
import {
  StoredPlanSchema,
  type PlanBuild,
  type PlanBuildResult,
  type PlanStorageResult,
  type ReadOnlyAccess,
  type StorePlan,
} from '@stendar/control/actions';
import {
  DEFAULT_CAPABILITY_CONTROLS,
  type CapabilityControlsDocument,
} from '@stendar/control/authority/capability-controls';
import {
  OperationContractBoundarySchema,
  parseDecimal,
  type OperationDefinition,
  type ValuationBasis,
  type ValuationBasisReader,
} from '@stendar/control/contracts';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeQuoteSchema,
  type ExchangeExecutionBinding,
  type ExchangeQuote,
} from '@stendar/feature-exchange';
import {
  createExchangeOperations,
  exchangeOperationScopeSources,
  exchangePlanContract,
  exchangeQuoteReadContract,
  type ExchangeOperationsDependencies,
} from '@stendar/feature-exchange/assembly';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const capabilityDigest = 'ab'.repeat(32);
const storageNowMilliseconds = Date.parse('2026-10-07T16:45:00.000Z');
const storedPlanId = `pln_${'a'.repeat(32)}`;

const limitBuyCanonicalJson =
  '{"accountId":"acct_1","baseAsset":"VTK","completion":{"kind":"exact","quantity":"10"},"executionBinding":{"bindingId":"binding_1","capabilityDigest":"abababababababababababababababababababababababababababababababab","connectorId":null,"revision":1},"executionPosture":"verification_fixture","feeAsset":"USD","feeBound":"0.25","feeRate":null,"feeSource":"binding_schedule","limitPrice":"1.05","orderType":"limit","permittedVariation":{"kind":"within_price_bound"},"quantity":"10","quoteAsset":"USD","requiredRecoveryStrength":"conclusive_lookup","schemaVersion":2,"side":"buy","timeInForce":"good_til_cancelled","validUntil":"2026-10-07T17:00:00.000Z","valuation":{"fee":{"kind":"control_currency"},"quote":{"kind":"control_currency"}},"workspaceId":"ws_1","worstPrice":null}';

const agentPrincipalFields = {
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-10-08T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'ws_1',
  scopes: ['exchange:plan'],
};

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse(agentPrincipalFields);

const unscopedAgent = NonHumanCredentialPrincipalContextSchema.parse({
  ...agentPrincipalFields,
  scopes: [],
});

const limitBuyInput = {
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  limitPrice: '1.05',
  timeInForce: 'good_til_cancelled',
  completion: { kind: 'exact', quantity: '10' },
  bindingId: 'binding_1',
  executionPosture: 'verification_fixture',
};

const { executionPosture: _executionPosture, ...versionOneLimitBuyInput } = limitBuyInput;

const observedQuote = ExchangeQuoteSchema.parse({
  instrumentId: 'VTK-USD',
  bid: '1.01',
  ask: '1.03',
  observedAt: '2026-10-07T16:44:30.000Z',
  sourceSequence: 7,
});

const postureReadiness = [{ control: { kind: 'requested_execution_posture' }, result: 'pass' }];

const plannedReadiness = [
  ...postureReadiness,
  { control: { kind: 'standing_authorization' }, result: 'informative' },
  { control: { kind: 'default_decision' }, result: 'informative' },
];

const expectedPreview = {
  revision: 'exchange-preview.v2',
  instrumentId: 'VTK-USD',
  side: 'buy',
  quantity: '10',
  orderType: 'limit',
  priceBound: '1.05',
  estimatedPrice: '1.03',
  feeBound: '0.25',
  worstCaseNotional: '10.75',
  completion: { kind: 'exact', quantity: '10' },
  validUntil: '2026-10-07T17:00:00.000Z',
  executionPosture: 'verification_fixture',
  bindingId: 'binding_1',
  quoteObservedAt: '2026-10-07T16:44:30.000Z',
  feeAsset: 'USD',
  feeRate: null,
  readiness: postureReadiness,
  warnings: [],
  providerEstimates: null,
  display: { requestedQuoteNotional: null },
};

const policyExpectation = {
  revision: 1,
  decision: 'approval_required',
  ruleName: null,
  control: 'default_decision',
} as const;

const recordingBinding = (events: string[], quote: ExchangeQuote | null = observedQuote) => {
  const quoteRequests: {
    readonly access: ReadOnlyAccess;
    readonly request: { readonly accountId: string; readonly instrumentId: string };
  }[] = [];
  const record =
    <Value>(name: string, value: Value) =>
    () =>
      Effect.sync(() => {
        events.push(name);
        return value;
      });
  const binding: ExchangeExecutionBinding = {
    bindingId: 'binding_1',
    revision: 1,
    capabilityFacts: ExchangeCapabilityFactsSchema.parse({
      idempotency: { kind: 'correlation_binding', windowMilliseconds: 600_000 },
      lookup: 'conclusive',
      ordering: 'source_sequence',
      recoveryStrength: 'conclusive_lookup',
      orderTypes: ['limit', 'market'],
      sides: ['buy', 'sell'],
      timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
      feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
      maximumFillsPerOrder: 25,
    }),
    capabilityDigest,
    executionPosture: 'verification_fixture',
    quote: (access, request) =>
      Effect.sync(() => {
        events.push('quote');
        quoteRequests.push({ access, request });
        return quote === null
          ? { kind: 'unavailable' as const }
          : { kind: 'quote' as const, quote };
      }),
    observe: record('observe', null),
    submit: record('submit', []),
    lookup: record('lookup', { kind: 'unavailable' as const }),
    cancel: record('cancel', []),
  };
  return { binding, quoteRequests };
};

const storedFrom = (built: PlanBuildResult): PlanStorageResult => {
  if (built.kind === 'blocked') return built;
  return {
    kind: 'stored',
    plan: StoredPlanSchema.parse({
      ...built.draft,
      id: storedPlanId,
      principalKind: 'agent',
      principalId: agentPrincipal.principalId,
      workspaceId: agentPrincipal.workspaceId,
      createdAt: new Date(storageNowMilliseconds).toISOString(),
    }),
    policyExpectation,
  };
};

const recordingStorePlan = (
  events: string[],
  respond: (build: PlanBuild) => PlanStorageResult = (build) =>
    storedFrom(build(storageNowMilliseconds)),
) => {
  const calls: { readonly principal: unknown; readonly built: PlanBuildResult }[] = [];
  const storePlan: StorePlan = (principal, build) =>
    Effect.sync(() => {
      events.push('storePlan');
      return respond((nowMilliseconds) => {
        const built = build(nowMilliseconds);
        calls.push({ principal, built });
        return built;
      });
    });
  return { storePlan, calls };
};

const dispatcherFor = (
  dependencies: ExchangeOperationsDependencies,
  operationId: 'exchange.plan' | 'exchange.quote.read' = 'exchange.plan',
) => {
  const registry = makeOperationRegistry(
    createExchangeOperations(dependencies) as readonly OperationDefinition[],
  );
  const dispatcher = makeOperationDispatcher({
    registry,
    disclosureProfiles: {
      'exchange.plan.result': (output) => output,
      'exchange.quote.read.result': (output) => output,
    },
  });
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
  if (operation === undefined) throw new Error(`${operationId} is not registered`);
  return (input: unknown, principal: VerifiedPrincipalContext = agentPrincipal) =>
    Effect.runPromise(
      dispatcher.dispatch({
        input,
        principal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: operation.operationId,
          contractVersion: operation.contractVersion,
          inputDigest: operation.inputDigest,
          outputDigest: operation.outputDigest,
          contractDigest: operation.contractDigest,
        }),
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace_01',
          requestId: 'request_01',
        }),
      }),
    );
};

const controlCurrencyOnly: ValuationBasisReader = {
  basisFor: ({ asset }) => Effect.succeed(asset === 'USD' ? { kind: 'control_currency' } : null),
};

const harness = ({
  quote,
  respond,
}: {
  readonly quote?: ExchangeQuote | null;
  readonly respond?: (build: PlanBuild) => PlanStorageResult;
} = {}) => {
  const events: string[] = [];
  const { binding, quoteRequests } = recordingBinding(events, quote);
  const { storePlan, calls } = recordingStorePlan(events, respond);
  const dependencies: ExchangeOperationsDependencies = {
    bindingSource: 'static',
    resolveBinding: ({ bindingId }) =>
      Effect.succeed(bindingId === binding.bindingId ? binding : null),
    valuation: controlCurrencyOnly,
    readControls: () => Effect.succeed(null),
    readOnlyAccess: (bindingId) => {
      events.push(`readOnlyAccess:${bindingId}`);
      return { bindingId } as ReadOnlyAccess;
    },
    storePlan,
  };
  const invoke = dispatcherFor(dependencies);
  const readQuote = dispatcherFor(dependencies, 'exchange.quote.read');
  return { events, quoteRequests, calls, invoke, readQuote };
};

const output = (result: unknown) => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  return (result as { readonly output: unknown }).output;
};

describe('exchange.plan contract', () => {
  it('passes the operation contract boundary and registers beside the quote read as the exchange scope sources', () => {
    expect(OperationContractBoundarySchema.safeParse(exchangePlanContract).success).toBe(true);
    const registry = makeOperationRegistry(
      createExchangeOperations({
        bindingSource: 'static',
        resolveBinding: () => Effect.succeed(null),
        valuation: controlCurrencyOnly,
        readControls: () => Effect.succeed(null),
        readOnlyAccess: (bindingId) => ({ bindingId }) as ReadOnlyAccess,
        storePlan: () => Effect.die(new Error('storePlan is not called during registration')),
      }) as readonly OperationDefinition[],
    );
    expect(registry.describe(exchangePlanContract.operationId)).toMatchObject({
      operationId: 'exchange.plan',
      owner: 'feature.exchange',
      contractVersion: 1,
    });
    expect(exchangeOperationScopeSources).toEqual([
      exchangePlanContract,
      exchangeQuoteReadContract,
    ]);
  });

  it('rejects an agent without the exchange:plan scope before planning', async () => {
    const { events, invoke } = harness();

    await expect(invoke(limitBuyInput, unscopedAgent)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'MISSING_SCOPE',
    });
    expect(events).toEqual([]);
  });

  it.each([
    ['a limit order with a worst price', { ...limitBuyInput, worstPrice: '1.1' }],
    ['a market order without a worst price', { ...limitBuyInput, orderType: 'market' }],
    ['a zero quantity', { ...limitBuyInput, quantity: '0' }],
    ['a retired version 1 input without an execution posture', versionOneLimitBuyInput],
  ])('rejects %s as invalid input without quoting or storing', async (_case, input) => {
    const { events, invoke } = harness();

    await expect(invoke(input)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
    });
    expect(events).toEqual([]);
  });
});

describe('exchange.plan handler', () => {
  it('returns the stored plan identity, digest, preview, validity, and informative policy expectation', async () => {
    const { invoke } = harness();

    expect(output(await invoke(limitBuyInput))).toEqual({
      kind: 'planned',
      planId: storedPlanId,
      planDigest: sha256(limitBuyCanonicalJson),
      preview: expectedPreview,
      validUntil: '2026-10-07T17:00:00.000Z',
      policyExpectation,
      readiness: plannedReadiness,
    });
  });

  it('hands storePlan the verified principal and a build that yields the exchange plan draft at the trusted time', async () => {
    const { calls, invoke } = harness();

    await invoke(limitBuyInput);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.principal).toEqual(agentPrincipal);
    expect(calls[0]?.built).toMatchObject({
      kind: 'plan',
      draft: {
        effectType: 'exchange',
        digest: sha256(limitBuyCanonicalJson),
        executionPosture: 'verification_fixture',
        validUntil: '2026-10-07T17:00:00.000Z',
        preview: expectedPreview,
        effectFacts: {
          effectType: 'exchange',
          workspaceId: 'ws_1',
          bindingId: 'binding_1',
          worstCaseNotional: '10.75',
        },
        envelope: { workspaceId: 'ws_1', feeBound: '0.25', validUntil: '2026-10-07T17:00:00.000Z' },
      },
    });
  });

  it('quotes with minted read-only access before storing once and makes no other binding call', async () => {
    const { events, quoteRequests, invoke } = harness();

    await invoke(limitBuyInput);

    expect(events).toEqual(['readOnlyAccess:binding_1', 'quote', 'storePlan']);
    expect(quoteRequests).toEqual([
      {
        access: { bindingId: 'binding_1' },
        request: { accountId: 'acct_1', instrumentId: 'VTK-USD' },
      },
    ]);
  });

  it('returns EXECUTION_BINDING_UNKNOWN without Coinbase guidance when a static binding source lacks the binding, without quoting or calling storePlan', async () => {
    const { events, calls, invoke } = harness();

    expect(output(await invoke({ ...limitBuyInput, bindingId: 'constructor' }))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'EXECUTION_BINDING_UNKNOWN',
        message: 'no execution binding with this binding ID is available',
      },
    });
    expect(events).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a compact recovery-code shape', 'MarketDataSyncAgent2'],
    ['a grouped recovery-code shape', 'ABCD-EFGH-JKMN-PQRS-TVWX'],
  ])(
    'refuses an accountId with %s as SECRET_MATERIAL_SHAPED naming accountId without quoting, storing, or echoing the value',
    async (_case, accountId) => {
      const { events, calls, invoke } = harness();

      const result = await invoke({ ...limitBuyInput, accountId });

      expect(output(result)).toEqual({
        kind: 'blocked',
        blocker: {
          code: 'SECRET_MATERIAL_SHAPED',
          message: matching.stringContaining('accountId'),
        },
      });
      expect(JSON.stringify(result)).not.toContain(accountId);
      expect(events).toEqual([]);
      expect(calls).toEqual([]);
    },
  );

  it('passes a blocker returned by storePlan through with the readiness built before storage after one storePlan call', async () => {
    const blocker = { code: 'POLICY_DENIED', message: 'policy denies this plan' };
    const { events, invoke } = harness({ respond: () => ({ kind: 'blocked', blocker }) });

    expect(output(await invoke(limitBuyInput))).toEqual({
      kind: 'blocked',
      blocker,
      readiness: postureReadiness,
    });
    expect(events.filter((event) => event === 'storePlan')).toHaveLength(1);
  });

  it('returns VALUATION_UNAVAILABLE for a quote asset without a valuation rule before storePlan', async () => {
    const { events, invoke } = harness();

    expect(output(await invoke({ ...limitBuyInput, quoteAsset: 'EUR' }))).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'VALUATION_UNAVAILABLE', control: { kind: 'valuation_rule', asset: 'EUR' } },
    });
    expect(events).not.toContain('storePlan');
  });

  it('passes clock uncertainty from storePlan through', async () => {
    const clock = { state: 'stabilizing', retryAfterMilliseconds: 1_000 } as const;
    const { invoke } = harness({ respond: () => ({ kind: 'clock_uncertain', clock }) });

    expect(output(await invoke(limitBuyInput))).toEqual({ kind: 'clock_uncertain', clock });
  });

  it('maps a plan storage rejection to the PLAN_REJECTED blocker', async () => {
    const { invoke } = harness({
      respond: (build) => {
        build(storageNowMilliseconds);
        return { kind: 'rejected', reason: 'digest_mismatch' };
      },
    });

    expect(output(await invoke(limitBuyInput))).toEqual({
      kind: 'blocked',
      blocker: { code: 'PLAN_REJECTED', message: matching.stringMatching(/\S/u) },
      readiness: postureReadiness,
    });
  });

  it('plans without an estimated price when the binding has no quote', async () => {
    const { invoke } = harness({ quote: null });

    expect(output(await invoke(limitBuyInput))).toMatchObject({
      kind: 'planned',
      planDigest: sha256(limitBuyCanonicalJson),
      preview: { estimatedPrice: null, quoteObservedAt: null },
    });
  });
});

const quoteReadInput = {
  bindingId: 'binding_1',
  accountId: 'acct_1',
  baseAsset: 'VTK',
  quoteAsset: 'USD',
};

describe('exchange.quote.read', () => {
  it('passes the operation contract boundary as a read that an agent with the exchange:plan scope can use', () => {
    expect(OperationContractBoundarySchema.safeParse(exchangeQuoteReadContract).success).toBe(true);
    expect(exchangeQuoteReadContract).toMatchObject({
      operationId: 'exchange.quote.read',
      owner: 'feature.exchange',
      stateEffect: { kind: 'read' },
      access: { audience: 'any', requiredScopes: ['exchange:plan'] },
    });
  });

  it("returns the binding's bid, ask, and observation time for the named pair, quoting once with read-only access for the binding and the named account and storing nothing", async () => {
    const { events, quoteRequests, readQuote } = harness();

    expect(output(await readQuote(quoteReadInput))).toEqual({
      kind: 'quote',
      instrumentId: 'VTK-USD',
      bid: '1.01',
      ask: '1.03',
      observedAt: '2026-10-07T16:44:30.000Z',
    });
    expect(events).toEqual(['readOnlyAccess:binding_1', 'quote']);
    expect(quoteRequests).toEqual([
      {
        access: { bindingId: 'binding_1' },
        request: { accountId: 'acct_1', instrumentId: 'VTK-USD' },
      },
    ]);
  });

  it('rejects an agent without the exchange:plan scope before quoting', async () => {
    const { events, readQuote } = harness();

    await expect(readQuote(quoteReadInput, unscopedAgent)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'MISSING_SCOPE',
    });
    expect(events).toEqual([]);
  });

  it('answers EXECUTION_BINDING_UNKNOWN for a binding the source does not resolve, without quoting', async () => {
    const { events, readQuote } = harness();

    expect(output(await readQuote({ ...quoteReadInput, bindingId: 'binding_9' }))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'EXECUTION_BINDING_UNKNOWN',
        message: 'no execution binding with this binding ID is available',
      },
    });
    expect(events).toEqual([]);
  });

  it('answers QUOTE_UNAVAILABLE when the venue gives no quote for the pair', async () => {
    const { readQuote } = harness({ quote: null });

    expect(output(await readQuote(quoteReadInput))).toEqual({
      kind: 'blocked',
      blocker: { code: 'QUOTE_UNAVAILABLE', message: matching.stringMatching(/\S/u) },
    });
  });

  it('refuses a secret-shaped accountId as SECRET_MATERIAL_SHAPED without quoting or echoing the value', async () => {
    const { events, readQuote } = harness();
    const accountId = 'ABCD-EFGH-JKMN-PQRS-TVWX';

    const result = await readQuote({ ...quoteReadInput, accountId });

    expect(output(result)).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'SECRET_MATERIAL_SHAPED' },
    });
    expect(JSON.stringify(result)).not.toContain(accountId);
    expect(events).toEqual([]);
  });
});

describe('exchange.plan handler with version 2 input', () => {
  const connectionBindingId = `con_${'a'.repeat(32)}`;
  const parity: ValuationBasis = {
    kind: 'stablecoin_parity',
    asset: 'USDC',
    connectorId: 'coinbase-advanced-trade',
    rate: '1',
  };
  const valuation: ValuationBasisReader = {
    basisFor: ({ asset, connectorId }) =>
      Effect.succeed(
        asset === 'USD'
          ? { kind: 'control_currency' }
          : asset === 'USDC' && connectorId === 'coinbase-advanced-trade'
            ? parity
            : null,
      ),
  };
  const openControls: CapabilityControlsDocument = {
    liveExecutionEnabled: true,
    allowLiveTrading: true,
    liveOrderTypes: ['limit', 'market'],
    instruments: { kind: 'any' },
    limits: {
      perOrderNotional: { kind: 'unbounded' },
      rollingNotional: { kind: 'unbounded' },
      rollingOrderCount: { kind: 'unbounded' },
    },
    weakRecovery: 'accepted',
  };
  const btcLimitBuy = {
    accountId: 'acct_1',
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '0.01',
    orderType: 'limit',
    limitPrice: '60000',
    timeInForce: 'good_til_cancelled',
    bindingId: connectionBindingId,
    executionPosture: 'verification_fixture',
  };
  const btcLimitBuyCanonicalJson =
    '{"accountId":"acct_1","baseAsset":"BTC","completion":{"kind":"exact","quantity":"0.01"},"executionBinding":{"bindingId":"con_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","capabilityDigest":"abababababababababababababababababababababababababababababababab","connectorId":"coinbase-advanced-trade","revision":3},"executionPosture":"verification_fixture","feeAsset":"USDC","feeBound":"3.6","feeRate":"0.006","feeSource":"binding_schedule","limitPrice":"60000","orderType":"limit","permittedVariation":{"kind":"within_price_bound"},"quantity":"0.01","quoteAsset":"USD","requiredRecoveryStrength":"none","schemaVersion":2,"side":"buy","timeInForce":"good_til_cancelled","validUntil":"2026-10-07T17:00:00.000Z","valuation":{"fee":{"asset":"USDC","connectorId":"coinbase-advanced-trade","kind":"stablecoin_parity","rate":"1"},"quote":{"kind":"control_currency"}},"workspaceId":"ws_1","worstPrice":null}';

  const coinbaseShapedBinding = (events: string[]): ExchangeExecutionBinding => ({
    ...recordingBinding(events).binding,
    bindingId: connectionBindingId,
    capabilityFacts: ExchangeCapabilityFactsSchema.parse({
      idempotency: { kind: 'none' },
      lookup: 'none',
      ordering: 'provider_timestamp',
      recoveryStrength: 'none',
      orderTypes: ['limit', 'market'],
      sides: ['buy', 'sell'],
      timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
      orderShapes: [
        { orderType: 'limit', timeInForce: 'good_til_cancelled' },
        { orderType: 'market', timeInForce: 'immediate_or_cancel' },
      ],
      feeSchedule: { kind: 'rate_of_notional', feeAssetRule: 'settlement_asset' },
      maximumFillsPerOrder: 1000,
    }),
    planningContext: () =>
      Effect.sync(() => {
        events.push('planningContext');
        return {
          connectorId: 'coinbase-advanced-trade',
          connectorRevision: 3,
          accountId: 'acct_1',
          settlementAsset: 'USDC',
          canTrade: true,
          feeRate: parseDecimal('0.006'),
          baseIncrement: parseDecimal('0.00000001'),
          baseMinimumSize: parseDecimal('0.00000001'),
        };
      }),
    providerPreview: () =>
      Effect.sync(() => {
        events.push('providerPreview');
        return null;
      }),
  });

  const versionTwoHarness = ({
    controls = openControls,
    respond,
    known = true,
    owner = 'ws_1',
  }: {
    readonly controls?: CapabilityControlsDocument | null;
    readonly respond?: (build: PlanBuild) => PlanStorageResult;
    readonly known?: boolean;
    readonly owner?: string;
  } = {}) => {
    const events: string[] = [];
    const binding = coinbaseShapedBinding(events);
    const { storePlan, calls } = recordingStorePlan(events, respond);
    const controlReads: { readonly bindingId: string; readonly workspaceId: string }[] = [];
    const invoke = dispatcherFor({
      bindingSource: 'connections',
      resolveBinding: ({ bindingId, workspaceId }) =>
        Effect.sync(() => {
          events.push(`resolveBinding:${bindingId}:${workspaceId}`);
          return known && bindingId === binding.bindingId && workspaceId === owner ? binding : null;
        }),
      valuation,
      readControls: (request) =>
        Effect.sync(() => {
          controlReads.push(request);
          return controls;
        }),
      readOnlyAccess: (bindingId) => ({ bindingId }) as ReadOnlyAccess,
      storePlan,
    });
    return { events, calls, controlReads, invoke };
  };

  const capabilityFields = [
    'liveExecutionEnabled',
    'allowLiveTrading',
    'liveOrderTypes',
    'instruments',
    'limits.perOrderNotional',
    'limits.rollingNotional',
    'limits.rollingOrderCount',
    'weakRecovery',
  ] as const;
  const builtReadiness = (result: 'pass' | 'fail') => [
    { control: { kind: 'requested_execution_posture' }, result: 'pass' },
    ...capabilityFields.map((field) => ({
      control: { kind: 'capability_control', bindingId: connectionBindingId, field },
      result,
    })),
    { control: { kind: 'provider_permission', permission: 'can_trade' }, result: 'pass' },
  ];

  it('stores the worked-example plan with its digest and a 603.6 worst case, and appends approval and policy to readiness as informative', async () => {
    const { calls, invoke } = versionTwoHarness();
    const result = output(await invoke(btcLimitBuy));
    const draft = calls[0]?.built.kind === 'plan' ? calls[0].built.draft : null;
    expect(draft?.digest).toBe(sha256(btcLimitBuyCanonicalJson));
    expect(draft?.effectFacts.worstCaseNotional).toBe('603.6');
    expect(draft?.preview).toMatchObject({
      revision: 'exchange-preview.v2',
      readiness: builtReadiness('pass'),
    });
    expect(result).toMatchObject({
      kind: 'planned',
      planId: storedPlanId,
      planDigest: sha256(btcLimitBuyCanonicalJson),
      preview: { revision: 'exchange-preview.v2', feeBound: '3.6', worstCaseNotional: '603.6' },
      policyExpectation,
      readiness: [
        ...builtReadiness('pass'),
        { control: { kind: 'standing_authorization' }, result: 'informative' },
        { control: { kind: 'default_decision' }, result: 'informative' },
      ],
    });
  });

  it("reads the binding's capability controls in the verified principal's workspace", async () => {
    const { controlReads, invoke } = versionTwoHarness();
    await invoke(btcLimitBuy);
    expect(controlReads).toEqual([{ bindingId: connectionBindingId, workspaceId: 'ws_1' }]);
  });

  it('returns a planning blocker with its readiness and control without calling storePlan', async () => {
    const { calls, events, invoke } = versionTwoHarness({ controls: DEFAULT_CAPABILITY_CONTROLS });
    expect(output(await invoke(btcLimitBuy))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'WEAK_RECOVERY_NOT_ACCEPTED',
        message: matching.any(String),
        control: {
          kind: 'capability_control',
          bindingId: connectionBindingId,
          field: 'weakRecovery',
        },
      },
      readiness: builtReadiness('fail').slice(0, 9),
    });
    expect(calls).toEqual([]);
    expect(events).not.toContain('storePlan');
  });

  it('a blocked result raised inside the build carries the readiness built before storage and no approval or policy entry', async () => {
    const { invoke } = versionTwoHarness();
    expect(output(await invoke({ ...btcLimitBuy, validityMilliseconds: 1 }))).toEqual({
      kind: 'blocked',
      blocker: { code: 'PLAN_VALIDITY_OUT_OF_RANGE', message: matching.any(String) },
      readiness: builtReadiness('pass'),
    });
  });

  it('refuses a live limit order with ORDER_TYPE_PAUSED before resolving the binding, reading its controls, quoting, or calling storePlan', async () => {
    const { calls, controlReads, events, invoke } = versionTwoHarness();
    expect(output(await invoke({ ...btcLimitBuy, executionPosture: 'live_rail' }))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'ORDER_TYPE_PAUSED',
        message:
          'live limit orders are paused in the beta. Plan a market order with --worst-price instead',
      },
    });
    expect(events).toEqual([]);
    expect(controlReads).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('hands a live market order to planning, which refuses the live_rail posture on a fixture binding with PLAN_INPUT_INVALID', async () => {
    const { events, invoke } = versionTwoHarness();
    const { limitPrice: _limitPrice, ...withoutLimitPrice } = btcLimitBuy;
    expect(
      output(
        await invoke({
          ...withoutLimitPrice,
          orderType: 'market',
          worstPrice: '60000',
          timeInForce: 'immediate_or_cancel',
          executionPosture: 'live_rail',
        }),
      ),
    ).toMatchObject({ kind: 'blocked', blocker: { code: 'PLAN_INPUT_INVALID' } });
    expect(events).toEqual([`resolveBinding:${connectionBindingId}:ws_1`]);
  });

  it('returns EXECUTION_BINDING_UNKNOWN naming stendar connections add coinbase when a connections binding source does not resolve the binding', async () => {
    const { events, invoke } = versionTwoHarness({ known: false });
    expect(output(await invoke(btcLimitBuy))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'EXECUTION_BINDING_UNKNOWN',
        message:
          'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase',
      },
    });
    expect(events).toEqual([`resolveBinding:${connectionBindingId}:ws_1`]);
  });

  it('returns EXECUTION_BINDING_UNKNOWN for a binding another workspace owns, resolving it in the workspace of the verified principal, without reading its controls, quoting, or calling storePlan', async () => {
    const { calls, controlReads, events, invoke } = versionTwoHarness({ owner: 'ws_2' });
    expect(output(await invoke(btcLimitBuy))).toEqual({
      kind: 'blocked',
      blocker: {
        code: 'EXECUTION_BINDING_UNKNOWN',
        message:
          'no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase',
      },
    });
    expect(events).toEqual([`resolveBinding:${connectionBindingId}:ws_1`]);
    expect(controlReads).toEqual([]);
    expect(calls).toEqual([]);
  });
});
