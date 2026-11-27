import { generateKeyPairSync, randomUUID } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import type {
  ProviderHttpRequest,
  ProviderHttpResponse,
  ProviderHttpTransport,
} from '@stendar/control/resources';
import {
  authenticateHuman,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';
import { M3_AGENT_SCOPES, issueAgent, type Human } from './exchange-lifecycle-flow.js';
import { vi } from 'vitest';

export const coinbaseConnectorId = 'coinbase-advanced-trade';
export const fixtureHost = 'coinbase.verification.invalid';
export const brokerage = '/api/v3/brokerage';
export const tickerPath = '/market-data/products/BTC-USD/ticker';
export const keyName = 'organizations/org-663/apiKeys/key-663';
export const portfolioUuid = '0c6a3b1e-5d2f-4a7b-9c8e-1f2a3b4c5d6e';
export const otherPortfolioUuid = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
export const fixtureAccountId = `coinbase:fixture:${portfolioUuid}`;
export const json = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: {},
  body: JSON.stringify(body),
});

export const accountBody = (currency: string, available: string) => ({
  uuid: randomUUID(),
  name: `${currency} Wallet`,
  currency,
  available_balance: { value: available, currency },
  default: false,
  active: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  deleted_at: null,
  type: 'ACCOUNT_TYPE_CRYPTO',
  ready: true,
  hold: { value: '0', currency },
  retail_portfolio_id: portfolioUuid,
});

export interface CoinbaseFixture extends ProviderHttpTransport {
  readonly requests: ProviderHttpRequest[];
  readonly rejectCredential: () => void;
  readonly answer: (method: string, requestPath: string, response: ProviderHttpResponse) => void;
}

export const coinbaseFixture = (): CoinbaseFixture => {
  const requests: ProviderHttpRequest[] = [];
  const state = { rejected: false };
  const answers = new Map<string, ProviderHttpResponse>();
  const respond = (request: ProviderHttpRequest): ProviderHttpResponse => {
    const answered = answers.get(`${request.method} ${request.path}`);
    if (answered !== undefined) return answered;
    if (request.path === tickerPath) {
      return json(200, {
        bid: '99.50',
        ask: '100.50',
        time: new Date().toISOString(),
        trade_id: 663,
      });
    }
    if (state.rejected) return json(401, {});
    switch (request.path) {
      case `${brokerage}/key_permissions`:
        return json(200, {
          can_view: true,
          can_trade: true,
          can_transfer: false,
          portfolio_uuid: portfolioUuid,
          portfolio_type: 'DEFAULT',
        });
      case `${brokerage}/accounts`:
        return json(200, {
          accounts: [accountBody('BTC', '0.5'), accountBody('USD', '1000.00')],
          has_next: false,
          cursor: '',
          size: 2,
        });
      case `${brokerage}/transaction_summary`:
        return json(200, { fee_tier: { maker_fee_rate: '0.004', taker_fee_rate: '0.006' } });
      case `${brokerage}/products/BTC-USD`:
        return json(200, {
          base_increment: '0.00000001',
          base_min_size: '0.00000001',
          quote_increment: '0.01',
          status: 'online',
        });
      case `${brokerage}/orders/preview`:
        return json(200, {
          commission_total: '0.01',
          errs: [],
          est_average_filled_price: '100.50',
        });
      default:
        return json(404, {});
    }
  };
  return {
    requests,
    rejectCredential: () => {
      state.rejected = true;
    },
    answer: (method, requestPath, response) => {
      answers.set(`${method} ${requestPath}`, response);
    },
    send: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return respond(request);
      }),
  };
};

export const startFixtureDaemon = (layout: CompositionLayout, transport: ProviderHttpTransport) =>
  startInProcessDaemon({
    layout,
    lineagePosture: 'verification_fixture',
    executionBindings: [
      recordingExecutionBindingAssembly({
        bindingId: 'verification-venue',
        executionPosture: 'verification_fixture',
      }).assembly,
    ],
    verificationTransports: new Map([[coinbaseConnectorId, transport]]),
  });

export const humanInvoke = async (
  daemon: InProcessDaemon,
  human: Human,
  operationId: string,
  operationInput: Readonly<Record<string, unknown>>,
  execution: 'durable' | 'immediate',
) => {
  const label = `${operationId}-${randomUUID()}`;
  const durable = execution === 'durable';
  const idempotencyKey = `${label}-key`;
  const callerRequestId = `${label}-caller`;
  const invoked = recordOf(
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      operationId,
      durable ? { ...operationInput, idempotencyKey, callerRequestId } : operationInput,
      `invoke-${label}`,
      durable ? { idempotencyKey, requestId: callerRequestId } : {},
    ),
  );
  const output = recordOf(invoked?.output);
  if (output === undefined) {
    throw new Error(`${operationId} returned no output ${JSON.stringify(invoked)}`);
  }
  return output;
};

export const enrollFixtureConnection = async (daemon: InProcessDaemon, human: Human) => {
  const created = await humanInvoke(
    daemon,
    human,
    'connections.enrollment-request.create',
    { kind: 'new_connection', connectorId: coinbaseConnectorId, rail: 'verification_fixture' },
    'durable',
  );
  const requestId = textField(recordOf(created.record), 'recordId');
  const claimed = await humanInvoke(
    daemon,
    human,
    'connections.enrollment-request.claim',
    { requestId },
    'durable',
  );
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const fulfilled = await humanInvoke(
    daemon,
    human,
    'connections.enrollment-request.fulfill',
    {
      requestId,
      claimId: textField(recordOf(claimed.claim), 'claimId'),
      keyName,
      privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    },
    'durable',
  );
  if (fulfilled.kind !== 'accepted') {
    throw new Error(`expected an accepted fulfillment ${JSON.stringify(fulfilled)}`);
  }
  return textField(recordOf(fulfilled.record), 'recordId');
};

export const waitFor = async (condition: () => boolean | Promise<boolean>, failure: string) => {
  await vi.waitFor(
    async () => {
      if (!(await condition())) throw new Error(failure);
    },
    { timeout: 60_000, interval: 25 },
  );
};

export const databasePath = (layout: CompositionLayout) =>
  path.join(layout.stateDirectory, 'product.sqlite');

export const withDatabase = <A>(
  layout: CompositionLayout,
  use: (database: Database.Database) => A,
): A => {
  const database = new Database(databasePath(layout), { fileMustExist: true, timeout: 5_000 });
  try {
    return use(database);
  } finally {
    database.close();
  }
};

export const connectionWorkspace = (layout: CompositionLayout, connectionId: string): string =>
  withDatabase(layout, (database) => {
    const row = recordOf(
      database
        .prepare('SELECT workspace_id FROM stendar_connections_records WHERE connection_id = ?')
        .get(connectionId),
    );
    return textField(row, 'workspace_id');
  });

export const permittingControls = {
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

export const seedPermittingControls = (
  layout: CompositionLayout,
  bindingId: string,
  workspaceId: string,
) =>
  withDatabase(layout, (database) => {
    database
      .prepare(
        'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, 1, ?)',
      )
      .run(bindingId, workspaceId, JSON.stringify(permittingControls), new Date().toISOString());
  });

export const actionRow = (layout: CompositionLayout, actionId: string) =>
  withDatabase(layout, (database) => {
    const row = recordOf(
      database
        .prepare('SELECT state, blocker_json FROM stendar_actions_records WHERE id = ?')
        .get(actionId),
    );
    const blocker = row?.blocker_json;
    return {
      state: row?.state,
      blocker: typeof blocker === 'string' ? (JSON.parse(blocker) as unknown) : null,
    };
  });

export const sellInput = (bindingId: string) => ({
  accountId: fixtureAccountId,
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'sell',
  quantity: '0.01',
  orderType: 'market',
  worstPrice: '90',
  timeInForce: 'immediate_or_cancel',
  bindingId,
  executionPosture: 'verification_fixture',
});

export const buyInput = (bindingId: string) => ({
  ...sellInput(bindingId),
  side: 'buy',
  worstPrice: '110',
});

export const plan = async (daemon: InProcessDaemon, secret: string, input: unknown) =>
  recordOf(recordOf(await invokeSecret(daemon, secret, 'exchange.plan', input))?.output);

export const propose = async (
  daemon: InProcessDaemon,
  secret: string,
  planned: Readonly<Record<string, unknown>>,
) => {
  const idempotencyKey = `propose-${randomUUID()}`;
  const proposed = await invokeSecret(
    daemon,
    secret,
    'action.propose',
    {
      idempotencyKey,
      callerRequestId: idempotencyKey,
      planId: textField(planned, 'planId'),
      planDigest: textField(planned, 'planDigest'),
    },
    { idempotencyKey, requestId: idempotencyKey },
  );
  const action = recordOf(recordOf(proposed)?.output)?.action;
  if (action === undefined)
    throw new Error(`expected a proposed action ${JSON.stringify(proposed)}`);
  return textField(action, 'id');
};

export const brokerageOrders = (transport: CoinbaseFixture) =>
  transport.requests.filter(
    (request) => request.method === 'POST' && request.path === `${brokerage}/orders`,
  );

export const startFixture = async () => {
  const layout = temporaryLayout();
  const transport = coinbaseFixture();
  const daemon = await startFixtureDaemon(layout, transport);
  const human = await authenticateHuman(daemon, 'global');
  const agent = await issueAgent(daemon, human, 'coinbase-binding-agent', M3_AGENT_SCOPES);
  return { layout, transport, daemon, human, secret: agent.credentialSecret };
};
