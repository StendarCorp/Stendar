import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Effect } from 'effect';
import { COINBASE_FIXTURE_STATE_FILE } from '../../tooling/verification-venue/src/coinbase/configuration.ts';
import type {
  CoinbaseFixtureConfigurationInput,
  CoinbaseFixtureRecord,
} from '../../tooling/verification-venue/src/coinbase/index.ts';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS } from '@stendar/control/lifecycle';
import { readEnrollmentBinding } from '@stendar/control/lifecycle/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import {
  EnrollmentClaimIdSchema,
  EnrollmentRequestIdSchema,
} from '../../harness/connections/src/index.ts';
import {
  readEnrollmentClaim,
  readEnrollmentRequest,
  validateEnrollmentClaim,
  type ConnectionsPersistenceAccess,
} from '../../harness/connections/src/assembly.ts';
import {
  beginHumanAuthentication,
  completeHumanAuthentication,
} from '../../interfaces/cli/src/integration/execute.ts';
import { locateInstallationEndpoint } from '../../interfaces/cli/src/integration/endpoints.ts';
import { readStoredHumanId, writeEnrollmentClient } from '@stendar/client-protocol/installation';
import { withProcessSessionKeyPkcs8 } from '../../interfaces/cli/src/integration/session-key.ts';
import { decryptScryptAesGcmPayload } from '../../apps/local-runtime/src/adapters/configured-protected-secret-custody.ts';
import { openSqliteProductDatabase } from '../../apps/local-runtime/src/adapters/sqlite-product-database.ts';
import { lookAfter, lookUntil } from '@stendar/control/resources/wait';
import {
  authedClient,
  authenticateHuman,
  baseVenueConfiguration,
  enrollThroughDescriptor,
  invokeOperation,
  invokeSecret,
  launchVerificationDaemon,
  issueAgentCredential,
  outputOf,
  readCoinbaseFixtureRecord,
  recordOf,
  recoverAsAgent as recoverAsExchangeAgent,
  custodyPassphrase,
  repositoryRoot,
  startVerificationDaemon,
  temporaryLayout,
  textField,
  type HumanSession,
  type DaemonLaunch,
  type TemporaryLayout,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';
import { Secret } from '@stendar/control/resources';

export const coinbaseConnectorId = 'coinbase-advanced-trade';

export interface GeneratedCoinbaseKey {
  readonly keyName: string;
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

export type FixtureSnapshot = CoinbaseFixtureConfigurationInput['balances'][number];

export interface FixtureResponse {
  readonly principal: 'human' | 'agent' | 'other-agent';
  readonly method: 'invoke' | 'recover';
  readonly operationId: string;
  readonly result: unknown;
}

export interface FixtureDaemon extends VerificationDaemon {
  readonly readyAtMilliseconds: number;
  readonly responses: FixtureResponse[];
}

export const generateCoinbaseKey = (): GeneratedCoinbaseKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
};

const generateEd25519Key = (): GeneratedCoinbaseKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    keyName: `organizations/${randomUUID()}/apiKeys/${randomUUID()}`,
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
};

export type FixtureFault = NonNullable<CoinbaseFixtureConfigurationInput['faults']>[number];

export const coinbaseFixtureConfiguration = (input: {
  readonly keys: readonly [GeneratedCoinbaseKey, ...GeneratedCoinbaseKey[]];
  readonly portfolioUuid: string;
  readonly permissions: CoinbaseFixtureConfigurationInput['permissions'];
  readonly balances: readonly [FixtureSnapshot, ...FixtureSnapshot[]];
  readonly changedPortfolioUuid?: string;
  readonly pageSize?: number;
  readonly faults?: readonly FixtureFault[];
}): CoinbaseFixtureConfigurationInput => ({
  keys: input.keys.map(({ keyName, publicKeyPem }) => ({ keyName, publicKeyPem })),
  portfolio: {
    uuid: input.portfolioUuid,
    type: 'DEFAULT',
    ...(input.changedPortfolioUuid === undefined
      ? {}
      : { changedPortfolioUuid: input.changedPortfolioUuid }),
  },
  permissions: input.permissions,
  balances: input.balances.map((snapshot) => [...snapshot]),
  ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }),
  ...(input.faults === undefined ? {} : { faults: [...input.faults] }),
});

export const startFixtureDaemon = async (input: {
  readonly layout: TemporaryLayout;
  readonly coinbaseConfiguration: CoinbaseFixtureConfigurationInput;
}): Promise<FixtureDaemon> => {
  const daemon = await startVerificationDaemon({
    layout: input.layout,
    venueConfiguration: baseVenueConfiguration(),
    coinbaseConfiguration: input.coinbaseConfiguration,
    entry: 'built',
  });
  return { ...daemon, readyAtMilliseconds: Date.now(), responses: [] };
};

const recoveryHoldBootstrap = [
  "import { Effect } from 'effect';",
  `import { runVerificationEntry } from ${JSON.stringify(pathToFileURL(path.join(repositoryRoot, 'tooling/verification-venue/dist/entrypoint.js')).href)};`,
  `import { configuredProtectedSecretCustody } from ${JSON.stringify(pathToFileURL(path.join(repositoryRoot, 'apps/local-runtime/dist/adapters/configured-protected-secret-custody.js')).href)};`,
  'const controller = new AbortController();',
  "process.once('SIGTERM', () => controller.abort());",
  "process.once('SIGINT', () => controller.abort());",
  'const configuration = await new Promise((resolve, reject) => {',
  "  process.once('disconnect', () => reject(new Error('private fixture channel disconnected')));",
  "  process.once('message', (message) => {",
  "    if (message === null || typeof message !== 'object' || message.kind !== 'initialize' || typeof message.nonce !== 'string' || typeof message.handle !== 'string') {",
  "      reject(new Error('invalid private recovery fixture configuration'));",
  '      return;',
  '    }',
  '    resolve(message);',
  '  });',
  '});',
  'const send = (kind) => new Promise((resolve, reject) => {',
  '  process.send({ kind, nonce: configuration.nonce }, (error) => error ? reject(error) : resolve());',
  '});',
  'const released = new Promise((resolve) => {',
  "  process.on('message', (message) => {",
  "    if (message !== null && typeof message === 'object' && message.kind === 'release-recovery-enumeration' && message.nonce === configuration.nonce) resolve();",
  '  });',
  '});',
  'const protectedSecretCustody = (input) => configuredProtectedSecretCustody(input).pipe(Effect.map((configured) => ({',
  '  ...configured,',
  '  custody: {',
  '    ...configured.custody,',
  '    listHandles: (input) => configured.custody.listHandles(input).pipe(Effect.flatMap((handles) => {',
  "      if (input.purpose !== 'provider-credential' || !handles.includes(configuration.handle)) return Effect.succeed(handles);",
  '      return Effect.gen(function* () {',
  "        yield* Effect.promise(() => send('recovery-enumeration-held'));",
  '        yield* Effect.promise(() => released);',
  "        yield* Effect.promise(() => send('recovery-enumeration-returned'));",
  '        return handles;',
  '      });',
  '    })),',
  '  },',
  '})));',
  'const code = await runVerificationEntry({ signal: controller.signal, protectedSecretCustody });',
  'process.exit(code);',
].join('\n');

const recoveryHoldTimeoutMilliseconds = 30_000;

const recoveryMessage = (input: {
  readonly launch: DaemonLaunch;
  readonly nonce: string;
  readonly kind: 'recovery-enumeration-held' | 'recovery-enumeration-returned';
}): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = input.launch.child;
    const finish = (cause?: Error) => {
      clearTimeout(timer);
      child.off('message', received);
      child.off('exit', exited);
      child.off('error', finish);
      if (cause === undefined) resolve();
      else reject(cause);
    };
    const received = (message: unknown) => {
      const parsed = recordOf(message);
      if (parsed?.kind === input.kind && parsed.nonce === input.nonce) finish();
    };
    const exited = () =>
      finish(
        new Error(`the recovery fixture exited before ${input.kind}\n${input.launch.stderr()}`),
      );
    const timer = setTimeout(
      () =>
        finish(
          new Error(`the recovery fixture never reported ${input.kind}\n${input.launch.stderr()}`),
        ),
      recoveryHoldTimeoutMilliseconds,
    );
    child.on('message', received);
    child.once('exit', exited);
    child.once('error', finish);
    if (child.exitCode !== null || child.signalCode !== null) exited();
  });

export const launchFixtureDaemonWithRecoveryHold = (input: {
  readonly layout: TemporaryLayout;
  readonly coinbaseConfiguration: CoinbaseFixtureConfigurationInput;
  readonly handle: string;
  readonly onLaunch: (launch: DaemonLaunch) => void;
}) => {
  const nonce = randomUUID();
  const launch = launchVerificationDaemon({
    ...input,
    venueConfiguration: baseVenueConfiguration(),
    launch: {
      kind: 'built-bootstrap',
      bootstrap: {
        source: recoveryHoldBootstrap,
        privateEnvironment: [],
      },
    },
  });
  const held = recoveryMessage({ launch, nonce, kind: 'recovery-enumeration-held' });
  void held.catch(() => undefined);
  const initialized = new Promise<void>((resolve, reject) => {
    launch.child.send(
      {
        kind: 'initialize',
        nonce,
        handle: input.handle,
      },
      (cause: Error | null) => (cause === null ? resolve() : reject(cause)),
    );
  });
  const ready = launch.ready.then(
    (daemon): FixtureDaemon => ({
      ...daemon,
      responses: [],
      readyAtMilliseconds: Date.now(),
    }),
  );
  void ready.catch(() => undefined);
  return {
    ...launch,
    ready,
    held: initialized.then(() => held),
    release: async (): Promise<void> => {
      const finished = recoveryMessage({ launch, nonce, kind: 'recovery-enumeration-returned' });
      launch.child.send({ kind: 'release-recovery-enumeration', nonce });
      await finished;
    },
  };
};

export interface DurableIdentity {
  readonly idempotencyKey: string;
  readonly callerRequestId: string;
}

export const freshDurableIdentity = (label: string): DurableIdentity => {
  const token = `${label}-${randomUUID()}`;
  return { idempotencyKey: `${token}-key`, callerRequestId: `${token}-caller` };
};

const invocationOf = (input: {
  readonly operationId: string;
  readonly operationInput: Readonly<Record<string, unknown>>;
  readonly durable?: DurableIdentity;
}) => ({
  label: `${input.operationId}-${randomUUID()}`,
  operationInput:
    input.durable === undefined
      ? input.operationInput
      : { ...input.operationInput, ...input.durable },
  envelope:
    input.durable === undefined
      ? {}
      : { idempotencyKey: input.durable.idempotencyKey, requestId: input.durable.callerRequestId },
});

const requiredOutput = (
  operationId: string,
  result: unknown,
): Readonly<Record<string, unknown>> => {
  const output = outputOf(result);
  if (output === undefined) {
    throw new Error(`${operationId} returned no output ${JSON.stringify(result)}`);
  }
  return output;
};

const recorded = <Result>(input: {
  readonly daemon: FixtureDaemon;
  readonly principal: FixtureResponse['principal'];
  readonly method: FixtureResponse['method'];
  readonly operationId: string;
  readonly result: Result;
}): Result => {
  input.daemon.responses.push({
    principal: input.principal,
    method: input.method,
    operationId: input.operationId,
    result: input.result,
  });
  return input.result;
};

interface Invocation {
  readonly daemon: FixtureDaemon;
  readonly operationId: string;
  readonly operationInput: Readonly<Record<string, unknown>>;
  readonly durable?: DurableIdentity;
}

interface AgentInvocation extends Invocation {
  readonly secret: string;
  readonly principal?: 'agent' | 'other-agent';
}

interface HumanInvocation extends Invocation {
  readonly human: HumanSession;
}

export const invokeRawAsAgent = async (input: AgentInvocation): Promise<unknown> => {
  const { operationInput, envelope } = invocationOf(input);
  return recorded({
    daemon: input.daemon,
    principal: input.principal ?? 'agent',
    method: 'invoke',
    operationId: input.operationId,
    result: await invokeSecret(
      input.daemon,
      input.secret,
      input.operationId,
      operationInput,
      envelope,
    ),
  });
};

export const invokeRawAsHuman = async (input: HumanInvocation): Promise<unknown> => {
  const { label, operationInput, envelope } = invocationOf(input);
  return recorded({
    daemon: input.daemon,
    principal: 'human',
    method: 'invoke',
    operationId: input.operationId,
    result: await invokeOperation(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      input.operationId,
      operationInput,
      label,
      envelope,
    ),
  });
};

export const invokeAsAgent = async (
  input: AgentInvocation,
): Promise<Readonly<Record<string, unknown>>> =>
  requiredOutput(input.operationId, await invokeRawAsAgent(input));

export const invokeAsHuman = async (
  input: HumanInvocation,
): Promise<Readonly<Record<string, unknown>>> =>
  requiredOutput(input.operationId, await invokeRawAsHuman(input));

const recoverAsHuman = async (input: {
  readonly daemon: FixtureDaemon;
  readonly human: HumanSession;
  readonly operationId: string;
  readonly idempotencyKey: string;
}): Promise<unknown> => {
  const recovery = {
    operationId: OperationIdSchema.parse(input.operationId),
    idempotencyKey: input.idempotencyKey,
    requestId: `recover-${randomUUID()}`,
  };
  return recorded({
    daemon: input.daemon,
    principal: 'human',
    method: 'recover',
    operationId: input.operationId,
    result: await authedClient(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      Buffer.from(JSON.stringify(recovery)),
      recovery.requestId,
    ).recover(recovery),
  });
};

export const recoverAsAgent = async (input: {
  readonly daemon: FixtureDaemon;
  readonly secret: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly principal?: 'agent' | 'other-agent';
}): Promise<unknown> =>
  recorded({
    daemon: input.daemon,
    principal: input.principal ?? 'agent',
    method: 'recover',
    operationId: input.operationId,
    result: await recoverAsExchangeAgent(input),
  });

const trustedClockPollMilliseconds = 500;
const trustedClockMarginMilliseconds = 30_000;

const waitForTrustedClock = async (
  daemon: FixtureDaemon,
  readStatus: () => Promise<Readonly<Record<string, unknown>>>,
): Promise<void> => {
  const expected = daemon.readyAtMilliseconds + TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS;
  const { clock } = await lookUntil(readStatus, (status) => status.clock === 'trusted', {
    within: expected + trustedClockMarginMilliseconds - Date.now(),
    pause: trustedClockPollMilliseconds,
  });
  if (clock !== 'trusted') throw new Error(`the daemon clock stayed ${JSON.stringify(clock)}`);
};

export const waitForTrustedTime = (daemon: FixtureDaemon, human: HumanSession): Promise<void> =>
  waitForTrustedClock(daemon, () =>
    invokeAsHuman({ daemon, human, operationId: 'lifecycle.status', operationInput: {} }),
  );

export const waitForTrustedTimeAsAgent = (daemon: FixtureDaemon, secret: string): Promise<void> =>
  waitForTrustedClock(daemon, () =>
    invokeAsAgent({ daemon, secret, operationId: 'lifecycle.status', operationInput: {} }),
  );

const fixtureRequestInput = {
  kind: 'new_connection',
  connectorId: coinbaseConnectorId,
  rail: 'verification_fixture',
} as const;

export const fulfillInputOf = (input: {
  readonly requestId: string;
  readonly claimId: string;
  readonly key: GeneratedCoinbaseKey;
}) => ({
  requestId: input.requestId,
  claimId: input.claimId,
  keyName: input.key.keyName,
  privateKeyPem: input.key.privateKeyPem,
});

export const claimFixtureRequest = async (
  daemon: FixtureDaemon,
  input: { readonly human: HumanSession; readonly requestId: string },
): Promise<{
  readonly claimed: Readonly<Record<string, unknown>>;
  readonly claimIdentity: DurableIdentity;
}> => {
  const claimIdentity = freshDurableIdentity('claim');
  const claimed = await invokeAsHuman({
    daemon,
    human: input.human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId: input.requestId },
    durable: claimIdentity,
  });
  return { claimed, claimIdentity };
};

export const claimAndFulfill = async (
  daemon: FixtureDaemon,
  input: {
    readonly human: HumanSession;
    readonly requestId: string;
    readonly key: GeneratedCoinbaseKey;
  },
): Promise<{
  readonly claimed: Readonly<Record<string, unknown>>;
  readonly fulfilled: Readonly<Record<string, unknown>>;
  readonly claimIdentity: DurableIdentity;
  readonly fulfillIdentity: DurableIdentity;
}> => {
  const { claimed, claimIdentity } = await claimFixtureRequest(daemon, input);
  const fulfillIdentity = freshDurableIdentity('fulfill');
  const fulfilled = await invokeAsHuman({
    daemon,
    human: input.human,
    operationId: 'connections.enrollment-request.fulfill',
    operationInput: fulfillInputOf({
      requestId: input.requestId,
      claimId: textField(recordOf(claimed.claim), 'claimId'),
      key: input.key,
    }),
    durable: fulfillIdentity,
  });
  return { claimed, fulfilled, claimIdentity, fulfillIdentity };
};

export const createFixtureRequest = async (
  daemon: FixtureDaemon,
  human: HumanSession,
): Promise<string> => {
  const created = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.enrollment-request.create',
    operationInput: fixtureRequestInput,
    durable: freshDurableIdentity('create'),
  });
  return textField(recordOf(created.record), 'recordId');
};

export const enrollFixtureConnection = async (
  daemon: FixtureDaemon,
  input: { readonly human: HumanSession; readonly key: GeneratedCoinbaseKey },
): Promise<{
  readonly requestId: string;
  readonly connectionId: string;
  readonly fulfilled: Readonly<Record<string, unknown>>;
}> => {
  await waitForTrustedTime(daemon, input.human);
  const requestId = await createFixtureRequest(daemon, input.human);
  const { fulfilled } = await claimAndFulfill(daemon, { ...input, requestId });
  if (fulfilled.kind !== 'accepted') {
    throw new Error(`the fixture connection was not enrolled ${JSON.stringify(fulfilled)}`);
  }
  return { requestId, connectionId: textField(recordOf(fulfilled.record), 'recordId'), fulfilled };
};

const providerHandlePattern = /pcr_[0-9a-f]{32}/gu;

const layoutValue = (layout: TemporaryLayout, name: string): string => {
  const value = layout.env[name];
  if (value === undefined || value.length === 0) throw new Error(`the test layout has no ${name}`);
  return value;
};

export const custodyFileProviderHandles = async (
  layout: TemporaryLayout,
): Promise<readonly string[]> => {
  const stored: unknown = JSON.parse(
    await readFile(layoutValue(layout, 'STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE'), 'utf8'),
  );
  const plaintext = await decryptScryptAesGcmPayload({
    passphrase: Secret.fromText(custodyPassphrase),
    payload: stored,
  });
  return [...new Set(plaintext.toString('utf8').match(providerHandlePattern) ?? [])].sort();
};

export type FixtureRequest = CoinbaseFixtureRecord['requests'][number];

export type FixtureRequests = readonly FixtureRequest[] | 'fixture_never_opened';

export const fixtureRequestsOf = async (daemon: FixtureDaemon): Promise<FixtureRequests> =>
  existsSync(path.join(daemon.stateDirectory, COINBASE_FIXTURE_STATE_FILE))
    ? (await Effect.runPromise(readCoinbaseFixtureRecord(daemon.stateDirectory))).requests
    : 'fixture_never_opened';

const productTableCountScript = [
  "import Database from 'better-sqlite3';",
  'const [databasePath, ...tables] = process.argv.slice(1);',
  'const database = new Database(databasePath, { readonly: true, fileMustExist: true });',
  'const counts = Object.fromEntries(tables.map((table) => [table, database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));',
  'database.close();',
  'process.stdout.write(JSON.stringify(counts));',
].join('\n');

const tableCountsOf = (
  tables: readonly string[],
  output: unknown,
): Readonly<Record<string, number>> => {
  const counts = recordOf(output);
  return Object.fromEntries(
    tables.map((table) => {
      const count = counts?.[table];
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
        throw new Error(`the product database returned no row count for ${table}`);
      }
      return [table, count];
    }),
  );
};

const localRuntimeNodeOutput = (args: readonly string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      args,
      { cwd: path.join(repositoryRoot, 'apps/local-runtime'), encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });

export const productTableRowCounts = async (
  daemon: FixtureDaemon,
  tables: readonly string[],
): Promise<Readonly<Record<string, number>>> => {
  const stdout = await localRuntimeNodeOutput([
    '--input-type=module',
    '--eval',
    productTableCountScript,
    path.join(daemon.stateDirectory, 'product.sqlite'),
    ...tables,
  ]);
  return tableCountsOf(tables, JSON.parse(stdout));
};

const observationWaitMilliseconds = 30_000;
const observationPollMilliseconds = 250;
const fiberIdlePollMilliseconds = 1_000;
export const threeFiberPollsMilliseconds = 3 * fiberIdlePollMilliseconds;

export const waitForObservationSettled = async (
  daemon: FixtureDaemon,
  human: HumanSession,
  connectionId: string,
): Promise<Readonly<Record<string, unknown>>> => {
  const settled = (read: Readonly<Record<string, unknown>>) => {
    const observation = recordOf(recordOf(read.connection)?.observation);
    return (
      observation !== undefined &&
      observation.health !== 'unobserved' &&
      observation.refreshRequestedAtMilliseconds === null
    );
  };
  const read = await lookUntil(
    () =>
      invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.read',
        operationInput: { connectionId },
      }),
    settled,
    { within: observationWaitMilliseconds, pause: observationPollMilliseconds },
  );
  if (!settled(read)) {
    throw new Error(`the observation of ${connectionId} did not settle ${JSON.stringify(read)}`);
  }
  return read;
};

export const listHumanBalances = async (
  daemon: FixtureDaemon,
  human: HumanSession,
): Promise<readonly Readonly<Record<string, unknown>>[]> => {
  const listed = await invokeAsHuman({
    daemon,
    human,
    operationId: 'books.balances.list',
    operationInput: {},
  });
  if (listed.kind !== 'listed' || !Array.isArray(listed.items) || listed.nextCursor !== null) {
    throw new Error(`expected one page of balances ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item) => {
    const balance = recordOf(item);
    if (balance === undefined) throw new Error(`expected a balance record ${JSON.stringify(item)}`);
    return balance;
  });
};

export const faultPortfolioUuid = '5b2e8d14-9c3a-4f71-8e26-0a4d7c9b1f35';
export const faultChangedPortfolioUuid = 'e8a41c7f-2d93-4b5e-a6f0-9137c2d4b8e1';
export const neverServedCurrency = 'ZXQSENTINEL';

export const faultSnapshots = [
  [
    { currency: 'USD', available: '1201.25', hold: '0' },
    { currency: 'BTC', available: '0.07316', hold: '0' },
  ],
  [
    { currency: 'USD', available: '2302.75', hold: '45.5031' },
    { currency: 'BTC', available: '0.18427', hold: '0' },
  ],
  [
    { currency: 'USD', available: '3403.125', hold: '0' },
    { currency: 'BTC', available: '0.29538', hold: '0.01093' },
  ],
  [
    { currency: 'USD', available: '4504.25', hold: '67.2519' },
    { currency: 'BTC', available: '0.40649', hold: '0' },
  ],
  [
    { currency: 'USD', available: '5605.5', hold: '0' },
    { currency: 'BTC', available: '0.51751', hold: '0' },
  ],
  [
    { currency: 'USD', available: '27182.81828', hold: '0' },
    { currency: neverServedCurrency, available: '31415.92653', hold: '0' },
  ],
] as const satisfies readonly [FixtureSnapshot, ...FixtureSnapshot[]];

export type FaultSnapshot = (typeof faultSnapshots)[number];

export const snapshotServedToFirstPageRead = (ordinal: number): FaultSnapshot => {
  const snapshot = faultSnapshots[ordinal - 1];
  if (snapshot === undefined) throw new Error(`the fixture defines no snapshot ${ordinal}`);
  return snapshot;
};

export const faultSnapshotAmounts: readonly string[] = [
  ...new Set(
    faultSnapshots.flatMap((snapshot) =>
      snapshot.flatMap(({ available, hold }) => [available, hold]),
    ),
  ),
].filter((amount) => amount !== '0');

const viewAndTrade = { canView: true, canTrade: true, canTransfer: false } as const;

export interface FaultFixtureOptions {
  readonly faults?: readonly FixtureFault[];
  readonly permissions?: CoinbaseFixtureConfigurationInput['permissions'];
  readonly pageSize?: number;
}

export interface FaultFixture {
  readonly daemon: FixtureDaemon;
  readonly human: HumanSession;
  readonly key: GeneratedCoinbaseKey;
  readonly secondKey: GeneratedCoinbaseKey;
  readonly configuration: CoinbaseFixtureConfigurationInput;
  readonly configurationPath: string;
}

export const startFaultFixture = async (
  options: FaultFixtureOptions,
  track: (daemon: FixtureDaemon) => void,
): Promise<FaultFixture> => {
  const key = generateCoinbaseKey();
  const secondKey = generateCoinbaseKey();
  const layout = temporaryLayout();
  const configuration = coinbaseFixtureConfiguration({
    keys: [key, secondKey],
    portfolioUuid: faultPortfolioUuid,
    changedPortfolioUuid: faultChangedPortfolioUuid,
    permissions: options.permissions ?? viewAndTrade,
    balances: faultSnapshots,
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
    ...(options.faults === undefined ? {} : { faults: options.faults }),
  });
  const daemon = await startFixtureDaemon({ layout, coinbaseConfiguration: configuration });
  track(daemon);
  const human = await authenticateHuman(daemon, 'global');
  await waitForTrustedTime(daemon, human);
  return {
    daemon,
    human,
    key,
    secondKey,
    configuration,
    configurationPath: path.join(layout.root, 'coinbase.json'),
  };
};

export type FulfillmentFaultRow =
  | {
      readonly kind: 'unconnected_portfolio';
      readonly fixture: FaultFixtureOptions;
      readonly submittedKey: 'p256' | 'ed25519';
    }
  | { readonly kind: 'connected_portfolio' };

export const fulfillmentFaultRows = {
  keyPermissionsResetAfterWrite: {
    kind: 'unconnected_portfolio',
    fixture: {
      faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'reset_after_write' }],
    },
    submittedKey: 'p256',
  },
  keyPermissionsStatus401: {
    kind: 'unconnected_portfolio',
    fixture: { faults: [{ endpoint: 'key_permissions', occurrence: 1, kind: 'status_401' }] },
    submittedKey: 'p256',
  },
  keyCannotView: {
    kind: 'unconnected_portfolio',
    fixture: { permissions: { canView: false, canTrade: true, canTransfer: false } },
    submittedKey: 'p256',
  },
  keyCanTransfer: {
    kind: 'unconnected_portfolio',
    fixture: { permissions: { canView: true, canTrade: true, canTransfer: true } },
    submittedKey: 'p256',
  },
  ed25519PrivateKey: { kind: 'unconnected_portfolio', fixture: {}, submittedKey: 'ed25519' },
  portfolioAlreadyConnected: { kind: 'connected_portfolio' },
} as const satisfies Record<string, FulfillmentFaultRow>;

const enrollSettledConnection = async (fixture: FaultFixture): Promise<string> => {
  const { connectionId } = await enrollFixtureConnection(fixture.daemon, {
    human: fixture.human,
    key: fixture.key,
  });
  await waitForObservationSettled(fixture.daemon, fixture.human, connectionId);
  return connectionId;
};

const prepareFulfillmentFault = async (
  row: FulfillmentFaultRow,
  track: (daemon: FixtureDaemon) => void,
) => {
  switch (row.kind) {
    case 'connected_portfolio': {
      const fixture = await startFaultFixture({}, track);
      return {
        fixture,
        firstConnectionId: await enrollSettledConnection(fixture),
        submittedKey: fixture.secondKey,
      };
    }
    case 'unconnected_portfolio': {
      const fixture = await startFaultFixture(row.fixture, track);
      return {
        fixture,
        firstConnectionId: null,
        submittedKey: row.submittedKey === 'p256' ? fixture.key : generateEd25519Key(),
      };
    }
  }
};

export interface FulfillmentFaultEvidence {
  readonly fixture: FaultFixture;
  readonly submittedKey: GeneratedCoinbaseKey;
  readonly firstConnectionId: string | null;
  readonly requestId: string;
  readonly handlesBefore: readonly string[];
  readonly fulfilled: Readonly<Record<string, unknown>>;
  readonly claimReplay: Readonly<Record<string, unknown>>;
  readonly requestRead: Readonly<Record<string, unknown>>;
  readonly connections: Readonly<Record<string, unknown>>;
  readonly handlesAfter: readonly string[];
  readonly fixtureRequests: FixtureRequests;
}

export const runFulfillmentFault = async (
  row: FulfillmentFaultRow,
  track: (daemon: FixtureDaemon) => void,
): Promise<FulfillmentFaultEvidence> => {
  const { fixture, firstConnectionId, submittedKey } = await prepareFulfillmentFault(row, track);
  const { daemon, human } = fixture;
  const handlesBefore = await custodyFileProviderHandles(daemon.layout);
  const requestId = await createFixtureRequest(daemon, human);
  const { fulfilled, claimIdentity } = await claimAndFulfill(daemon, {
    human,
    requestId,
    key: submittedKey,
  });
  const claimReplay = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId },
    durable: claimIdentity,
  });
  const requestRead = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.enrollment-request.read',
    operationInput: { requestId },
  });
  const connections = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.list',
    operationInput: {},
  });
  const handlesAfter = await custodyFileProviderHandles(daemon.layout);
  const fixtureRequests = await lookAfter(threeFiberPollsMilliseconds, () =>
    fixtureRequestsOf(daemon),
  );
  return {
    fixture,
    submittedKey,
    firstConnectionId,
    requestId,
    handlesBefore,
    fulfilled,
    claimReplay,
    requestRead,
    connections,
    handlesAfter,
    fixtureRequests,
  };
};

export const observationFaultRows = {
  accountsPage2Status500: {
    pageSize: 1,
    faults: [{ endpoint: 'accounts', occurrence: 3, page: 2, kind: 'status_500' }],
  },
  accountsStatus401: { faults: [{ endpoint: 'accounts', occurrence: 2, kind: 'status_401' }] },
  keyPermissionsPortfolioChange: {
    faults: [{ endpoint: 'key_permissions', occurrence: 2, kind: 'portfolio_change' }],
  },
} as const satisfies Record<string, FaultFixtureOptions>;

export interface ObservationFaultEvidence {
  readonly fixture: FaultFixture;
  readonly connectionId: string;
  readonly settled: Readonly<Record<string, unknown>>;
  readonly balances: readonly Readonly<Record<string, unknown>>[];
  readonly requestsAtSettle: FixtureRequests;
  readonly requestsAfterPolls: FixtureRequests;
  readonly refresh: Readonly<Record<string, unknown>>;
}

export const runObservationFault = async (
  row: FaultFixtureOptions,
  track: (daemon: FixtureDaemon) => void,
): Promise<ObservationFaultEvidence> => {
  const fixture = await startFaultFixture(row, track);
  const { daemon, human } = fixture;
  const { connectionId } = await enrollFixtureConnection(daemon, { human, key: fixture.key });
  const settled = await waitForObservationSettled(daemon, human, connectionId);
  const balances = await listHumanBalances(daemon, human);
  const requestsAtSettle = await fixtureRequestsOf(daemon);
  const requestsAfterPolls = await lookAfter(threeFiberPollsMilliseconds, () =>
    fixtureRequestsOf(daemon),
  );
  const refresh = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.observe',
    operationInput: { connectionId },
    durable: freshDurableIdentity('refresh-after-fault'),
  });
  return {
    fixture,
    connectionId,
    settled,
    balances,
    requestsAtSettle,
    requestsAfterPolls,
    refresh,
  };
};

export const connectionAgentScopes = ['connections:request', 'connections:read'];

export interface LostResponseEvidence {
  readonly fixture: FaultFixture;
  readonly agentSecret: string;
  readonly createIdentity: DurableIdentity;
  readonly createReplay: Readonly<Record<string, unknown>>;
  readonly createRecovery: unknown;
  readonly requestId: string;
  readonly fulfillIdentity: DurableIdentity;
  readonly fulfillInput: Readonly<Record<string, unknown>>;
  readonly fulfillReplay: Readonly<Record<string, unknown>>;
  readonly fulfillRecovery: unknown;
  readonly requestRead: Readonly<Record<string, unknown>>;
  readonly requestList: Readonly<Record<string, unknown>>;
  readonly settled: Readonly<Record<string, unknown>>;
  readonly handles: readonly string[];
  readonly fixtureRequests: FixtureRequests;
}

export const runLostResponses = async (
  track: (daemon: FixtureDaemon) => void,
): Promise<LostResponseEvidence> => {
  const fixture = await startFaultFixture({}, track);
  const { daemon, human, key } = fixture;
  const agentSecret = await issueAgentCredential({ daemon, human, scopes: connectionAgentScopes });
  const createIdentity = freshDurableIdentity('lost-create');
  const createAsAgent = () =>
    invokeAsAgent({
      daemon,
      secret: agentSecret,
      operationId: 'connections.enrollment-request.create',
      operationInput: fixtureRequestInput,
      durable: createIdentity,
    });
  await createAsAgent();
  const createReplay = await createAsAgent();
  const createRecovery = await recoverAsAgent({
    daemon,
    secret: agentSecret,
    operationId: 'connections.enrollment-request.create',
    idempotencyKey: createIdentity.idempotencyKey,
  });
  const requestId = textField(recordOf(createReplay.record), 'recordId');
  const claimed = await invokeAsHuman({
    daemon,
    human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId },
    durable: freshDurableIdentity('lost-claim'),
  });
  const fulfillIdentity = freshDurableIdentity('lost-fulfill');
  const fulfillInput = fulfillInputOf({
    requestId,
    claimId: textField(recordOf(claimed.claim), 'claimId'),
    key,
  });
  const fulfillAsHuman = () =>
    invokeAsHuman({
      daemon,
      human,
      operationId: 'connections.enrollment-request.fulfill',
      operationInput: fulfillInput,
      durable: fulfillIdentity,
    });
  await fulfillAsHuman();
  const fulfillReplay = await fulfillAsHuman();
  const fulfillRecovery = await recoverAsHuman({
    daemon,
    human,
    operationId: 'connections.enrollment-request.fulfill',
    idempotencyKey: fulfillIdentity.idempotencyKey,
  });
  const requestRead = await invokeAsAgent({
    daemon,
    secret: agentSecret,
    operationId: 'connections.enrollment-request.read',
    operationInput: { requestId },
  });
  const requestList = await invokeAsAgent({
    daemon,
    secret: agentSecret,
    operationId: 'connections.enrollment-request.list',
    operationInput: {},
  });
  const settled = await waitForObservationSettled(
    daemon,
    human,
    textField(requestRead.request, 'fulfilledConnectionId'),
  );
  return {
    fixture,
    agentSecret,
    createIdentity,
    createReplay,
    createRecovery,
    requestId,
    fulfillIdentity,
    fulfillInput,
    fulfillReplay,
    fulfillRecovery,
    requestRead,
    requestList,
    settled,
    handles: await custodyFileProviderHandles(daemon.layout),
    fixtureRequests: await fixtureRequestsOf(daemon),
  };
};

const builtCliEntry = path.join(repositoryRoot, 'interfaces/cli/dist/bin/stendar.js');
const cliHumanPassphrase = 'correct horse battery connection restart';
const cliPassphraseDescriptor = 3;
const cliKeyDescriptor = 4;

interface DescriptorInput {
  readonly fd: number;
  readonly content: string;
}

export interface BuiltCliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const cliFailureKillMilliseconds = 5_000;

const launchBuiltCli = (input: {
  readonly layout: TemporaryLayout;
  readonly args: readonly string[];
  readonly stdio: ('ignore' | 'pipe')[];
}) => ({
  child: spawn(process.execPath, [builtCliEntry, ...input.args], {
    cwd: repositoryRoot,
    env: { PATH: process.env.PATH, ...input.layout.env },
    stdio: input.stdio,
  }),
  inputReady: Promise.resolve(),
});

const runBuiltCli = (input: {
  readonly layout: TemporaryLayout;
  readonly args: readonly string[];
  readonly descriptors: readonly DescriptorInput[];
}): Promise<BuiltCliResult> => {
  const highestDescriptor = Math.max(2, ...input.descriptors.map(({ fd }) => fd));
  const stdio = Array.from({ length: highestDescriptor + 1 }, (_, fd) =>
    fd === 0 ? ('ignore' as const) : ('pipe' as const),
  );
  const { child, inputReady } = launchBuiltCli({
    layout: input.layout,
    args: input.args,
    stdio,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (cause: Error) => {
      failure ??= cause;
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        killTimer ??= setTimeout(() => {
          child.kill('SIGKILL');
        }, cliFailureKillMilliseconds);
      }
    };
    child.once('error', (cause) => fail(new Error('the built CLI failed to start', { cause })));
    child.once('close', (code) => {
      clearTimeout(killTimer);
      if (failure === undefined) resolve({ code, stdout, stderr });
      else reject(failure);
    });
    void inputReady.then(
      () => {
        for (const { fd, content } of input.descriptors) {
          const stream = child.stdio[fd];
          if (stream === null || stream === undefined || !('end' in stream)) {
            fail(new Error(`descriptor ${String(fd)} has no writable pipe`));
            return;
          }
          stream.on('error', (cause) =>
            fail(new Error(`built CLI input descriptor ${String(fd)} failed`, { cause })),
          );
          try {
            stream.end(content);
          } catch (cause) {
            fail(new Error(`built CLI input descriptor ${String(fd)} failed`, { cause }));
            return;
          }
        }
      },
      (cause: unknown) => fail(new Error('the CLI input channel was not ready', { cause })),
    );
  });
};

const locatedEndpoint = (layout: TemporaryLayout) => {
  const endpoint = locateInstallationEndpoint({ platform: process.platform, env: layout.env });
  if (endpoint.kind !== 'located') throw new Error('the test layout names no installation');
  return endpoint;
};

export const loginCliHuman = async (daemon: FixtureDaemon): Promise<HumanSession> => {
  const endpoint = locatedEndpoint(daemon.layout);
  const stored = readStoredHumanId(endpoint);
  if (stored.kind !== 'present' || stored.record.humanId === undefined) {
    throw new Error('stendar setup recorded no human');
  }
  const humanId = stored.record.humanId;
  const { privateKey } = generateKeyPairSync('ed25519');
  const pkcs8 = new Uint8Array(privateKey.export({ format: 'der', type: 'pkcs8' }));
  const { challenge, session } = await Effect.runPromise(
    withProcessSessionKeyPkcs8(pkcs8, (key) =>
      Effect.gen(function* () {
        const begun = yield* beginHumanAuthentication({ endpoint, key, humanId });
        const completed = yield* completeHumanAuthentication({
          endpoint,
          key,
          passphrase: cliHumanPassphrase,
          challenge: begun,
        });
        return { challenge: begun, session: completed };
      }),
    ),
  );
  return {
    privateKey,
    humanId: challenge.humanId,
    admissionEpoch: challenge.admissionEpoch,
    session: { sessionId: session.sessionId, runtimeInstanceId: session.runtimeInstanceId },
  };
};

export const enrollCliHuman = async (daemon: FixtureDaemon): Promise<HumanSession> => {
  const enrolled = await enrollThroughDescriptor(daemon, {
    passphrase: cliHumanPassphrase,
    routeChoice: 'global',
  });
  writeEnrollmentClient(daemon.layout.configDirectory, {
    version: 'enrollment-client.v1',
    attemptId: enrolled.attemptId,
    humanId: enrolled.humanId,
    receipt: enrolled.receipt,
  });
  return loginCliHuman(daemon);
};

export const fulfillWithCli = (input: {
  readonly daemon: FixtureDaemon;
  readonly requestId: string;
  readonly key: GeneratedCoinbaseKey;
}): Promise<BuiltCliResult> =>
  runBuiltCli({
    layout: input.daemon.layout,
    args: [
      'connections',
      'fulfill',
      input.requestId,
      '--key-fd',
      String(cliKeyDescriptor),
      '--secret-fd',
      String(cliPassphraseDescriptor),
      '--key-name',
      input.key.keyName,
      '--automation',
    ],
    descriptors: [
      { fd: cliPassphraseDescriptor, content: `${cliHumanPassphrase}\n` },
      { fd: cliKeyDescriptor, content: input.key.privateKeyPem },
    ],
  });

const productDatabasePath = (layout: TemporaryLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const secretEffectReadScript = [
  "import Database from 'better-sqlite3';",
  'const database = new Database(process.argv[1], { readonly: true, fileMustExist: true });',
  'try {',
  "  const rows = database.prepare('SELECT kind, state, credential_handle AS credentialHandle FROM stendar_connections_secret_effects ORDER BY created_at, secret_effect_id').all();",
  '  process.stdout.write(JSON.stringify(rows));',
  '} finally {',
  '  database.close();',
  '}',
].join('\n');

export const secretEffectRecords = async (layout: TemporaryLayout) => {
  const stdout = await localRuntimeNodeOutput([
    '--input-type=module',
    '--eval',
    secretEffectReadScript,
    productDatabasePath(layout),
  ]);
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error(`expected secret-effect rows ${stdout}`);
  return rows.map((row: unknown) => ({
    kind: textField(row, 'kind'),
    state: textField(row, 'state'),
    credentialHandle: textField(row, 'credentialHandle'),
  }));
};

const withClaimOwnerRead = <A>(input: {
  readonly layout: TemporaryLayout;
  readonly read: (input: {
    readonly context: TransactionContext;
    readonly access: ConnectionsPersistenceAccess;
  }) => A;
}): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: productDatabasePath(input.layout),
          busyTimeoutMs: 5_000,
        });
        if (resource.kind !== 'healthy') throw new Error('the claim owner database is not healthy');
        const access: ConnectionsPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        return yield* resource.read((context) =>
          Effect.sync(() => input.read({ context, access })),
        );
      }),
    ),
  );

export const captureEnrollmentClaimOwner = (input: {
  readonly layout: TemporaryLayout;
  readonly requestId: string;
  readonly claimId: string;
}) =>
  withClaimOwnerRead({
    layout: input.layout,
    read: ({ context, access }) => {
      const requestId = EnrollmentRequestIdSchema.parse(input.requestId);
      const claimId = EnrollmentClaimIdSchema.parse(input.claimId);
      const request = readEnrollmentRequest(context, { access, requestId });
      const claim = readEnrollmentClaim(context, { access, claimId });
      const binding = readEnrollmentBinding(context, access);
      if (
        request === null ||
        claim === null ||
        binding.admissionEpoch === null ||
        binding.installationId === null
      )
        throw new Error('the real CLI claim owner witness is unavailable');
      const principal = {
        kind: 'human' as const,
        humanId: claim.humanId,
        sessionId: claim.sessionId,
        workspaceId: request.workspaceId,
      };
      const validationInstantMilliseconds = Date.now();
      return {
        requestId,
        claimId,
        principal,
        admissionEpoch: binding.admissionEpoch,
        installationId: binding.installationId,
        validationInstantMilliseconds,
        expiresAtMilliseconds: claim.expiresAtMilliseconds,
        validity: validateEnrollmentClaim(context, {
          access,
          requestId,
          claimId,
          principal,
          admissionEpoch: binding.admissionEpoch,
          nowMilliseconds: validationInstantMilliseconds,
        }),
      };
    },
  });

export const validatePriorClaimAtCurrentEpoch = (input: {
  readonly layout: TemporaryLayout;
  readonly owner: Awaited<ReturnType<typeof captureEnrollmentClaimOwner>>;
}) =>
  withClaimOwnerRead({
    layout: input.layout,
    read: ({ context, access }) => {
      const binding = readEnrollmentBinding(context, access);
      if (binding.admissionEpoch === null || binding.installationId === null)
        throw new Error('the restarted admission epoch is unavailable');
      return {
        admissionEpoch: binding.admissionEpoch,
        installationId: binding.installationId,
        validity: validateEnrollmentClaim(context, {
          access,
          requestId: input.owner.requestId,
          claimId: input.owner.claimId,
          principal: input.owner.principal,
          admissionEpoch: binding.admissionEpoch,
          nowMilliseconds: input.owner.validationInstantMilliseconds,
        }),
      };
    },
  });
