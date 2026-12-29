import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';

import type {
  CoinbaseFixtureOrdersRecord,
  CoinbaseFixtureRecord,
} from '@stendar/verification-venue/coinbase';

import { observedStdout } from './financial-support.js';
import { runCliAtTerminal } from './scenario-support.js';
import { reportedFailure } from './failure-detail.js';
import { scenarioNamePattern, type ScenarioContext } from './types.js';

export const coinbaseFixtureProductId = 'BTC-USD';
const enableLivePrompt = 'Type enable to continue: ';

export interface CoinbaseFixtureKey {
  readonly keyName: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly fingerprint: string;
}

export const generateCoinbaseFixtureKey = (): CoinbaseFixtureKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem,
    fingerprint: createHash('sha256')
      .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

export const rememberCoinbaseFixtureKey = (
  context: Pick<ScenarioContext, 'rememberSecret'>,
  key: CoinbaseFixtureKey,
): void => {
  context.rememberSecret(key.privateKeyPem);
  context.rememberSecret(key.keyName);
  context.rememberSecret(key.fingerprint);
};

export interface CoinbaseFixtureReader {
  readonly requireFixture: (context: ScenarioContext) => void;
  readonly record: (context: ScenarioContext) => Promise<CoinbaseFixtureRecord>;
  readonly orders: (context: ScenarioContext) => Promise<CoinbaseFixtureOrdersRecord>;
  readonly createRequests: (context: ScenarioContext) => Promise<number>;
}

export const coinbaseFixtureReader = (scenarioName: string): CoinbaseFixtureReader => {
  const missing = () =>
    reportedFailure(
      `${scenarioNamePattern.test(scenarioName) ? scenarioName : 'scenario'} needs the Coinbase fixture: its daemon declares no coinbaseConfiguration`,
    );
  const record = async (context: ScenarioContext): Promise<CoinbaseFixtureRecord> => {
    if (context.readCoinbaseRecord === undefined) throw missing();
    return context.readCoinbaseRecord();
  };
  return {
    requireFixture: (context) => {
      if (context.readCoinbaseRecord === undefined || context.readCoinbaseOrders === undefined) {
        throw missing();
      }
    },
    record,
    orders: async (context) => {
      if (context.readCoinbaseOrders === undefined) throw missing();
      return context.readCoinbaseOrders();
    },
    createRequests: async (context) =>
      (await record(context)).requests.filter((request) => request.endpoint === 'create_order')
        .length,
  };
};

export const enableLiveArguments = (input: {
  readonly connectionId: string;
  readonly orderTypes: readonly ('limit' | 'market')[];
}): readonly string[] => [
  'capability-controls',
  'enable-live',
  input.connectionId,
  '--order-types',
  input.orderTypes.join(','),
  '--instruments',
  coinbaseFixtureProductId,
  '--per-order',
  '5000',
  '--rolling-notional',
  '100000/1d',
  '--rolling-orders',
  '20/1d',
  '--accept-weak-recovery',
];

export const enableLiveAtTerminal = async (context: ScenarioContext, args: readonly string[]) => {
  const run = await runCliAtTerminal(context, {
    args,
    confirmations: [{ prompt: enableLivePrompt, input: 'enable' }],
  });
  return {
    status: run.status,
    stdout: run.stdout,
    transcript: run.transcript,
    output: observedStdout({ stdout: run.stdout.trim().split('\n').at(-1) ?? '' }),
    confirmed: run.transcript.includes(enableLivePrompt),
  };
};
