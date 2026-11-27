import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import type {
  ProviderHttpRequest,
  ProviderHttpResponse,
  ProviderHttpTransport,
} from '@stendar/control/resources';
import {
  invokeOperation,
  recordOf,
  startInProcessDaemon,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';
import type { Human } from './exchange-lifecycle-flow.js';
import { vi } from 'vitest';

export const coinbaseConnectorId = 'coinbase-advanced-trade';

const keyPermissionsPath = '/api/v3/brokerage/key_permissions';
const accountsPath = '/api/v3/brokerage/accounts';

const json = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: {},
  body: JSON.stringify(body),
});

export const portfolioFor = (keyName: string): string => {
  const digest = createHash('sha256').update(keyName).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
};

const keyNameOf = (request: ProviderHttpRequest): string => {
  const token = (request.headers.authorization ?? '').slice('Bearer '.length);
  const header = recordOf(
    JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as unknown,
  );
  return typeof header?.kid === 'string' ? header.kid : '';
};

const account = (portfolio: string, currency: string, available: string) => ({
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
  retail_portfolio_id: portfolio,
});

export interface FixtureCoinbase extends ProviderHttpTransport {
  readonly rejectedKeys: Set<string>;
}

export const fixtureCoinbase = (balance = '100.00'): FixtureCoinbase => {
  const rejectedKeys = new Set<string>();
  return {
    rejectedKeys,
    send: (request) =>
      Effect.sync(() => {
        const keyName = keyNameOf(request);
        const portfolio = portfolioFor(keyName);
        if (request.path === keyPermissionsPath) {
          return json(200, {
            can_view: true,
            can_trade: true,
            can_transfer: false,
            portfolio_uuid: portfolio,
            portfolio_type: 'DEFAULT',
          });
        }
        if (request.path === accountsPath) {
          if (rejectedKeys.has(keyName)) return json(401, {});
          const accounts = [account(portfolio, 'USDC', balance)];
          return json(200, { accounts, has_next: false, cursor: '', size: accounts.length });
        }
        return json(404, {});
      }),
  };
};

export const startFixtureDaemon = (input: {
  readonly layout: CompositionLayout;
  readonly coinbase: FixtureCoinbase;
}) =>
  startInProcessDaemon({
    layout: input.layout,
    lineagePosture: 'verification_fixture',
    executionBindings: [
      recordingExecutionBindingAssembly({
        bindingId: 'verification-venue',
        executionPosture: 'verification_fixture',
      }).assembly,
    ],
    verificationTransports: new Map([[coinbaseConnectorId, input.coinbase]]),
  });

const humanInvoke = async (input: {
  readonly daemon: InProcessDaemon;
  readonly human: Human;
  readonly operationId: string;
  readonly operationInput: Readonly<Record<string, unknown>>;
  readonly label: string;
}) => {
  const idempotencyKey = `${input.label}-key`;
  const callerRequestId = `${input.label}-caller`;
  const output = recordOf(
    recordOf(
      await invokeOperation(
        input.daemon,
        input.human.privateKey,
        input.human.session,
        input.operationId,
        { ...input.operationInput, idempotencyKey, callerRequestId },
        `invoke-${input.label}`,
        { idempotencyKey, requestId: callerRequestId },
      ),
    )?.output,
  );
  if (output === undefined) throw new Error(`${input.operationId} returned no output`);
  return output;
};

export const connectFixture = async (input: {
  readonly daemon: InProcessDaemon;
  readonly human: Human;
  readonly keyName: string;
  readonly label?: string;
}): Promise<string> => {
  const { daemon, human } = input;
  const tag = createHash('sha256').update(input.keyName).digest('hex').slice(0, 12);
  const created = await humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.create',
    operationInput: {
      kind: 'new_connection',
      connectorId: coinbaseConnectorId,
      rail: 'verification_fixture',
      ...(input.label === undefined ? {} : { label: input.label }),
    },
    label: `create-${tag}`,
  });
  const requestId = textField(recordOf(created.record), 'recordId');
  const claimed = await humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId },
    label: `claim-${tag}`,
  });
  const fulfilled = await humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.fulfill',
    operationInput: {
      requestId,
      claimId: textField(recordOf(claimed.claim), 'claimId'),
      keyName: input.keyName,
      privateKeyPem: generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .privateKey.export({ format: 'pem', type: 'pkcs8' })
        .toString(),
    },
    label: `fulfill-${tag}`,
  });
  if (fulfilled.kind !== 'accepted') {
    throw new Error(`the fixture fulfillment was ${JSON.stringify(fulfilled)}`);
  }
  return textField(recordOf(fulfilled.record), 'recordId');
};

export const waitFor = async (
  condition: () => boolean | Promise<boolean>,
  failure: string,
  timeoutMs = 30_000,
) => {
  await vi.waitFor(
    async () => {
      if (!(await condition())) throw new Error(failure);
    },
    { timeout: timeoutMs, interval: 50 },
  );
};
