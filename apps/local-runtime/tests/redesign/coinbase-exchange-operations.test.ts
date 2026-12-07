import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OperationIdSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import {
  authedClient,
  beginControlChangeDecision,
  cleanupCompositionHarness,
  decideControlChange,
  invokeSecret,
  pinnedClient,
  recordOf,
  textField,
  type InProcessDaemon,
} from './composition-harness.js';
import {
  actionRow,
  brokerage,
  brokerageOrders,
  buyInput,
  coinbaseConnectorId,
  connectionWorkspace,
  enrollFixtureConnection,
  humanInvoke,
  json,
  otherPortfolioUuid,
  permittingControls,
  plan,
  portfolioUuid,
  propose,
  seedPermittingControls,
  startFixture,
  waitFor,
  withDatabase,
} from './coinbase-exchange-fixture.js';
import {
  approveProposal,
  beginProposalDecision,
  issueAgent,
  M3_AGENT_SCOPES,
  type Human,
} from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const M5_OPERATIONS = [
  { operationId: 'authority.capability-controls.read', audience: 'any' },
  { operationId: 'authority.capability-controls.narrow', audience: 'human' },
  { operationId: 'authority.valuation-settings.read', audience: 'any' },
  { operationId: 'authority.valuation-settings.disable-parity', audience: 'human' },
] as const;

const HUMAN_ONLY_M5_OPERATIONS = M5_OPERATIONS.filter((entry) => entry.audience === 'human');

const AGENT_VISIBLE_M5_OPERATIONS = M5_OPERATIONS.filter((entry) => entry.audience === 'any');

const liveDisclosure = 'exchange.live.v2';
const weakRecoveryDisclosure = 'exchange.weak-recovery.v1';

const narrowedControls = { ...permittingControls, liveExecutionEnabled: false };

const humanDiscovery = async (daemon: InProcessDaemon, human: Human) =>
  (
    await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from('{}'),
      `discovery-${randomUUID()}`,
    ).capabilities()
  ).operations.map((operation) => operation.operationId);

const agentDiscovery = async (daemon: InProcessDaemon, secret: string) =>
  (
    await pinnedClient(daemon, { kind: 'non-human-credential', secret }).capabilities()
  ).operations.map((operation) => operation.operationId);

const agentRequest = async (
  daemon: InProcessDaemon,
  secret: string,
  proposal: Readonly<Record<string, unknown>>,
) => {
  const idempotencyKey = `control-change-${randomUUID()}`;
  return invokeSecret(
    daemon,
    secret,
    'authority.control-change.create',
    { idempotencyKey, callerRequestId: idempotencyKey, proposal },
    { idempotencyKey, requestId: idempotencyKey },
  );
};

const begunMaterial = async (daemon: InProcessDaemon, human: Human, created: unknown) => {
  const begun = recordOf(
    recordOf(await beginControlChangeDecision(daemon, human, created, `begin-${randomUUID()}`))
      ?.output,
  );
  if (begun?.kind !== 'begun') throw new Error(`decision did not begin ${JSON.stringify(begun)}`);
  return recordOf(recordOf(begun.prompt)?.material);
};

const readControls = async (daemon: InProcessDaemon, human: Human, bindingId: string) =>
  humanInvoke(
    daemon,
    human,
    'authority.capability-controls.read',
    { bindingIds: [bindingId] },
    'immediate',
  );

const narrow = (
  daemon: InProcessDaemon,
  human: Human,
  bindingId: string,
  expectedVersion: number,
) =>
  humanInvoke(
    daemon,
    human,
    'authority.capability-controls.narrow',
    { bindingId, document: narrowedControls, expectedVersion },
    'durable',
  );

const disconnect = (
  daemon: InProcessDaemon,
  human: Human,
  connectionId: string,
  acknowledgeOutstanding?: string,
) =>
  humanInvoke(
    daemon,
    human,
    'connections.disconnect',
    {
      connectionId,
      ...(acknowledgeOutstanding === undefined ? {} : { acknowledgeOutstanding }),
    },
    'durable',
  );

const plannedFor = async (daemon: InProcessDaemon, secret: string, input: unknown) => {
  const planned = await plan(daemon, secret, input);
  if (planned?.kind !== 'planned') throw new Error(`expected a plan ${JSON.stringify(planned)}`);
  return planned;
};

const permittedConnection = async () => {
  const fixture = await startFixture();
  const connectionId = await enrollFixtureConnection(fixture.daemon, fixture.human);
  seedPermittingControls(
    fixture.layout,
    connectionId,
    connectionWorkspace(fixture.layout, connectionId),
  );
  return { ...fixture, connectionId };
};

const storedPlanCount = (layout: Parameters<typeof withDatabase>[0]) =>
  withDatabase(layout, (database) => {
    const row = recordOf(
      database.prepare('SELECT COUNT(*) AS plans FROM stendar_actions_plans').get(),
    );
    return row?.plans;
  });

const cancellationEvidence = (layout: Parameters<typeof withDatabase>[0]) =>
  withDatabase(layout, (database) =>
    database
      .prepare(
        "SELECT evidence_kind, evidence_json FROM stendar_actions_outcome_evidence WHERE evidence_kind LIKE 'cancellation_%' ORDER BY recorded_at, sequence",
      )
      .all()
      .map((row) => ({
        kind: recordOf(row)?.evidence_kind,
        evidence: JSON.parse(textField(row, 'evidence_json')) as unknown,
      })),
  );

const orderSearches = (requests: readonly { method: string; path: string }[]) =>
  requests.filter(
    (request) =>
      request.method === 'GET' && request.path === `${brokerage}/orders/historical/batch`,
  );

describe('M5 operations in the production composition', () => {
  it('lists the capability-control and valuation-setting operations to a human, shows an agent with no scope only the two reads, and refuses the human-only operations to that agent as OPERATION_UNKNOWN', async () => {
    const { daemon, human } = await startFixture();
    const { credentialSecret: unscopedSecret } = await issueAgent(daemon, human, 'unscoped', [
      'audit:read',
    ]);

    expect(await humanDiscovery(daemon, human)).toEqual(
      matching.arrayContaining(M5_OPERATIONS.map((entry) => entry.operationId)),
    );
    const agentVisible = await agentDiscovery(daemon, unscopedSecret);
    expect(agentVisible).toEqual(
      matching.arrayContaining(AGENT_VISIBLE_M5_OPERATIONS.map((entry) => entry.operationId)),
    );
    for (const { operationId } of HUMAN_ONLY_M5_OPERATIONS) {
      expect(agentVisible).not.toContain(operationId);
      const client = pinnedClient(daemon, { kind: 'non-human-credential', secret: unscopedSecret });
      expect(await client.describe(OperationIdSchema.parse(operationId))).toEqual({
        kind: 'operation-unavailable',
      });
      expect(
        await client.invoke({
          operation: OperationReferenceSchema.parse({
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId,
            contractVersion: 1,
            inputDigest: 'a'.repeat(64),
            outputDigest: 'b'.repeat(64),
            contractDigest: 'c'.repeat(64),
          }),
          input: {},
        }),
      ).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    }
    expect(
      recordOf(await invokeSecret(daemon, unscopedSecret, 'authority.valuation-settings.read', {})),
    ).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'setting',
        setting: { asset: 'USDC', connectorId: coinbaseConnectorId, enabled: true, version: 0 },
      },
    });
  }, 240_000);

  it('lets an agent request wider capability controls and USDC parity back on, and a human accept each in one session, comparing the controls with the stored version and storing both at their next versions', async () => {
    const { daemon, human, secret } = await startFixture();
    const connectionId = await enrollFixtureConnection(daemon, human);
    expect(
      await humanInvoke(
        daemon,
        human,
        'authority.valuation-settings.disable-parity',
        { expectedVersion: 0 },
        'durable',
      ),
    ).toMatchObject({ kind: 'disabled', setting: { enabled: false, version: 1 } });

    const controlsRequest = await agentRequest(daemon, secret, {
      kind: 'change_capability_controls',
      bindingId: connectionId,
      document: permittingControls,
      expectedVersion: 0,
    });
    const valuationRequest = await agentRequest(daemon, secret, {
      kind: 'change_valuation_settings',
      setting: { asset: 'USDC', connectorId: coinbaseConnectorId, enabled: true },
      expectedVersion: 1,
    });

    const material = await begunMaterial(daemon, human, controlsRequest);
    expect(recordOf(material?.changes)?.kind).toBe('compared');
    expect(
      (Array.isArray(material?.disclosures) ? material.disclosures : []).map(
        (disclosure) => recordOf(disclosure)?.code,
      ),
    ).toEqual([liveDisclosure, weakRecoveryDisclosure]);
    for (const created of [controlsRequest, valuationRequest]) {
      expect(
        await decideControlChange(daemon, human, created, 'accepted', `accept-${randomUUID()}`),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'decided', outcome: 'accepted' },
      });
    }

    expect(await readControls(daemon, human, connectionId)).toMatchObject({
      kind: 'controls',
      controls: [
        { kind: 'controls', bindingId: connectionId, document: permittingControls, version: 1 },
      ],
    });
    expect(
      await humanInvoke(daemon, human, 'authority.valuation-settings.read', {}, 'immediate'),
    ).toMatchObject({ kind: 'setting', setting: { enabled: true, version: 2 } });
  }, 240_000);

  it('denies a proposal at acceptance with CAPABILITY_CONTROL_DENIED when a human narrows the connection controls after planning, so the action never reaches approval', async () => {
    const { layout, daemon, human, secret, connectionId, transport } = await permittedConnection();
    const planned = await plannedFor(daemon, secret, buyInput(connectionId));
    expect(await narrow(daemon, human, connectionId, 1)).toMatchObject({
      kind: 'narrowed',
      version: 2,
    });

    const actionId = await propose(daemon, secret, planned);

    expect(actionRow(layout, actionId)).toMatchObject({
      state: 'denied',
      blocker: {
        code: 'CAPABILITY_CONTROL_DENIED',
        details: {
          control: {
            kind: 'capability_control',
            bindingId: connectionId,
            field: 'liveExecutionEnabled',
          },
        },
      },
    });
    expect(brokerageOrders(transport)).toEqual([]);
  }, 240_000);

  it('holds an approved action at execution start with CAPABILITY_CONTROL_WITHDRAWN when a human narrows the connection controls before approval, sending no order', async () => {
    const { layout, daemon, human, secret, connectionId, transport } = await permittedConnection();
    const actionId = await propose(
      daemon,
      secret,
      await plannedFor(daemon, secret, buyInput(connectionId)),
    );
    expect(actionRow(layout, actionId).state).toBe('awaiting_approval');
    await narrow(daemon, human, connectionId, 1);

    await approveProposal(daemon, human, actionId);
    await waitFor(
      () => actionRow(layout, actionId).blocker !== null,
      'execution start never recorded a blocker',
    );

    expect(actionRow(layout, actionId)).toMatchObject({
      state: 'scheduled',
      blocker: {
        code: 'CAPABILITY_CONTROL_WITHDRAWN',
        details: {
          control: {
            kind: 'capability_control',
            bindingId: connectionId,
            field: 'liveExecutionEnabled',
          },
        },
      },
    });
    expect(brokerageOrders(transport)).toEqual([]);
  }, 240_000);

  it('denies a proposal at acceptance when the connection that owns its binding is recorded in another workspace than the plan, even though the plan workspace permits it', async () => {
    const { layout, daemon, secret, connectionId, transport } = await permittedConnection();
    const planned = await plannedFor(daemon, secret, buyInput(connectionId));
    withDatabase(layout, (database) => {
      database
        .prepare('UPDATE stendar_connections_records SET workspace_id = ? WHERE connection_id = ?')
        .run('other-workspace', connectionId);
    });
    expect(await plan(daemon, secret, buyInput(connectionId))).toMatchObject({
      kind: 'blocked',
      blocker: { code: 'EXECUTION_BINDING_UNKNOWN' },
    });

    const actionId = await propose(daemon, secret, planned);

    expect(actionRow(layout, actionId)).toMatchObject({
      state: 'denied',
      blocker: { code: 'CAPABILITY_CONTROL_DENIED' },
    });
    expect(brokerageOrders(transport)).toEqual([]);
  }, 240_000);

  it('holds an approved action at execution start with CAPABILITY_CONTROL_WITHDRAWN when the connection that owns its binding is recorded in another workspace than the plan, sending no order', async () => {
    const { layout, daemon, human, secret, connectionId, transport } = await permittedConnection();
    const actionId = await propose(
      daemon,
      secret,
      await plannedFor(daemon, secret, buyInput(connectionId)),
    );
    expect(actionRow(layout, actionId).state).toBe('awaiting_approval');
    withDatabase(layout, (database) => {
      database
        .prepare('UPDATE stendar_connections_records SET workspace_id = ? WHERE connection_id = ?')
        .run('other-workspace', connectionId);
    });

    await approveProposal(daemon, human, actionId);
    await waitFor(
      () => actionRow(layout, actionId).blocker !== null,
      'execution start never recorded a blocker',
    );

    expect(actionRow(layout, actionId)).toMatchObject({
      state: 'scheduled',
      blocker: { code: 'CAPABILITY_CONTROL_WITHDRAWN' },
    });
    expect(brokerageOrders(transport)).toEqual([]);
  }, 240_000);

  it('refuses to disconnect a connection with an open action until the human sends the acknowledgment token it returned, then disconnects and turns live execution off for the binding', async () => {
    const { daemon, human, secret, connectionId } = await permittedConnection();
    const actionId = await propose(
      daemon,
      secret,
      await plannedFor(daemon, secret, buyInput(connectionId)),
    );

    const refused = await disconnect(daemon, human, connectionId);
    expect(refused).toMatchObject({
      kind: 'rejected',
      reason: 'outstanding_obligations',
      actions: [{ actionId, state: 'awaiting_approval' }],
      openActionCount: 1,
    });
    const acknowledgment = textField(refused, 'acknowledgment');
    expect(acknowledgment).toMatch(/^[0-9a-f]{64}$/u);
    expect(await disconnect(daemon, human, connectionId, 'f'.repeat(64))).toMatchObject({
      kind: 'rejected',
      reason: 'outstanding_obligations',
      acknowledgment,
    });
    expect(await readControls(daemon, human, connectionId)).toMatchObject({
      controls: [{ document: { liveExecutionEnabled: true, allowLiveTrading: true }, version: 1 }],
    });

    expect(await disconnect(daemon, human, connectionId, acknowledgment)).toMatchObject({
      kind: 'accepted',
    });

    expect(await readControls(daemon, human, connectionId)).toMatchObject({
      controls: [
        { document: { liveExecutionEnabled: false, allowLiveTrading: false }, version: 2 },
      ],
    });
  }, 240_000);

  it('blocks a plan whose account is not the connection account and stores no plan', async () => {
    const { layout, daemon, secret, connectionId, transport } = await permittedConnection();
    const before = storedPlanCount(layout);

    expect(
      await plan(daemon, secret, {
        ...buyInput(connectionId),
        accountId: `coinbase:fixture:${otherPortfolioUuid}`,
      }),
    ).toMatchObject({ kind: 'blocked', blocker: { code: 'PLAN_INPUT_INVALID' } });

    expect(storedPlanCount(layout)).toBe(before);
    expect(brokerageOrders(transport)).toEqual([]);
  }, 240_000);

  it('lets an agent with connections:read find the account a connection trades in the connection list and plan a market buy on that connection and account', async () => {
    const { daemon, human, connectionId } = await permittedConnection();
    const { credentialSecret } = await issueAgent(daemon, human, 'account-reader', [
      ...M3_AGENT_SCOPES,
      'connections:read',
    ]);

    const listed = recordOf(
      recordOf(await invokeSecret(daemon, credentialSecret, 'connections.list', {}))?.output,
    );
    const items: readonly unknown[] = Array.isArray(listed?.items) ? listed.items : [];
    const [connection] = items;
    expect(connection).toMatchObject({
      connectionId,
      accountId: `coinbase:fixture:${portfolioUuid}`,
    });
    const { accountId: _fixtureAccount, ...withoutAccount } = buyInput(connectionId);

    expect(
      await plan(daemon, credentialSecret, {
        ...withoutAccount,
        bindingId: textField(connection, 'connectionId'),
        accountId: textField(connection, 'accountId'),
      }),
    ).toMatchObject({ kind: 'planned', preview: { bindingId: connectionId } });
  }, 240_000);

  it("lets an agent with exchange:plan read the Coinbase bid and ask for a connection's pair with exchange.quote.read, which its discovery lists, and stores no plan", async () => {
    const { layout, daemon, secret, connectionId } = await permittedConnection();
    const before = storedPlanCount(layout);

    expect(await agentDiscovery(daemon, secret)).toContain('exchange.quote.read');
    expect(
      recordOf(
        await invokeSecret(daemon, secret, 'exchange.quote.read', {
          bindingId: connectionId,
          accountId: `coinbase:fixture:${portfolioUuid}`,
          baseAsset: 'BTC',
          quoteAsset: 'USD',
        }),
      )?.output,
    ).toEqual({
      kind: 'quote',
      instrumentId: 'BTC-USD',
      bid: '99.5',
      ask: '100.5',
      observedAt: matching.any(String),
    });
    expect(storedPlanCount(layout)).toBe(before);
  }, 240_000);

  it('sets the worst price of a market buy the agent gave none to 101.5, the Coinbase ask of 100.5 plus the default 1% margin, and tells the deciding human that Stendar set it', async () => {
    const { daemon, human, secret, connectionId } = await permittedConnection();
    const { worstPrice: _agentBound, ...withoutWorstPrice } = buyInput(connectionId);

    const planned = await plannedFor(daemon, secret, withoutWorstPrice);
    expect(planned.preview).toMatchObject({
      orderType: 'market',
      priceBound: '101.5',
      priceBoundSetBy: 'stendar',
      priceBoundQuote: '100.5',
      priceBoundMargin: '0.01',
    });
    const actionId = await propose(daemon, secret, planned);
    const { challenge } = await beginProposalDecision(daemon, human, actionId);

    expect(recordOf(recordOf(challenge.prompt)?.material)?.lines).toEqual(
      matching.arrayContaining([
        { label: 'Worst price', value: '101.5 USD', disclosureClass: 'terms' },
        {
          label: 'Worst price set by',
          value: 'Stendar, from the ask of 100.5 USD plus a 1% margin',
          disclosureClass: 'terms',
        },
      ]),
    );
  }, 240_000);

  it('searches Coinbase by client order ID for an order whose submission response was lost, in reconciliation and again when the agent cancels it, and never sends the order twice', async () => {
    const { layout, daemon, human, secret, connectionId, transport } = await permittedConnection();
    transport.answer('POST', `${brokerage}/orders`, json(500, {}));
    transport.answer(
      'GET',
      `${brokerage}/orders/historical/batch`,
      json(200, { orders: [], has_next: false }),
    );
    const actionId = await propose(
      daemon,
      secret,
      await plannedFor(daemon, secret, buyInput(connectionId)),
    );

    await approveProposal(daemon, human, actionId);
    await waitFor(
      () => orderSearches(transport.requests).length > 0,
      'reconciliation never searched for the lost order',
    );

    expect(brokerageOrders(transport)).toHaveLength(1);
    expect(actionRow(layout, actionId).state).toBe('reconciliation_required');

    const cancelKey = `cancel-${randomUUID()}`;
    expect(
      await invokeSecret(
        daemon,
        secret,
        'action.cancel',
        { idempotencyKey: cancelKey, callerRequestId: cancelKey, actionId },
        { idempotencyKey: cancelKey, requestId: cancelKey },
      ),
    ).toMatchObject({ output: { kind: 'requested' } });
    await waitFor(
      () => cancellationEvidence(layout).length > 0,
      'the cancellation attempt recorded no evidence',
    );

    expect(cancellationEvidence(layout)).toEqual([
      { kind: 'cancellation_rejected', evidence: { reason: 'order_not_found' } },
    ]);
    expect(orderSearches(transport.requests)).toHaveLength(2);
    expect(brokerageOrders(transport)).toHaveLength(1);
  }, 240_000);
});
