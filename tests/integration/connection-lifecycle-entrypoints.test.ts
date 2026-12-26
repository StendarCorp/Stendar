import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditEventTypes,
  authenticateHuman,
  baseVenueConfiguration,
  directoryDigest,
  readStateRecords,
  humanCapabilities,
  invokeOperation,
  outputOf,
  readCoinbaseFixtureRecord,
  recordOf,
  removeTemporaryLayouts,
  runUntilExit,
  startProductionDaemon,
  startVerificationDaemon,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  writeVenueConfiguration,
  type DaemonEndpoints,
  type HumanSession,
  type RunningDaemon,
  type TemporaryLayout,
} from './exchange-lifecycle-harness.ts';
import { lookUntil } from '../../tooling/verify-stendar/src/wait.ts';

const testTimeoutMilliseconds = 240_000;
const trustedClockWaitMilliseconds = 90_000;
const trustedClockPollMilliseconds = 500;
const cleanupKillMilliseconds = 30_000;
const coinbaseConnectorId = 'coinbase-advanced-trade';
const keyName = 'organizations/org-626/apiKeys/key-626';
const portfolioUuid = '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
const coinbaseFixtureStateFile = 'verification-coinbase.sqlite';

const generatedKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
};

const fixtureConfiguration = (publicKeyPem: string) => ({
  keys: [{ keyName, publicKeyPem }],
  portfolio: { uuid: portfolioUuid, type: 'DEFAULT' as const },
  permissions: { canView: true, canTrade: true, canTransfer: false },
  balances: [
    [
      { currency: 'USDC', available: '250', hold: '0' },
      { currency: 'BTC', available: '1', hold: '0' },
    ],
  ],
});

const invokeAsHuman = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly operationId: string;
  readonly operationInput: Readonly<Record<string, unknown>>;
  readonly durable: boolean;
}) => {
  const label = `${input.operationId}-${randomUUID()}`;
  const idempotencyKey = `${label}-key`;
  const callerRequestId = `${label}-caller`;
  const output = outputOf(
    await invokeOperation(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      input.operationId,
      input.durable
        ? { ...input.operationInput, idempotencyKey, callerRequestId }
        : input.operationInput,
      label,
      input.durable ? { idempotencyKey, requestId: callerRequestId } : {},
    ),
  );
  if (output === undefined) throw new Error(`${input.operationId} returned no output`);
  return output;
};

const waitForTrustedClock = async (daemon: DaemonEndpoints, human: HumanSession) => {
  const { clock } = await lookUntil(
    () =>
      invokeAsHuman({
        daemon,
        human,
        operationId: 'lifecycle.status',
        operationInput: {},
        durable: false,
      }),
    (status) => status.clock === 'trusted',
    { within: trustedClockWaitMilliseconds, pause: trustedClockPollMilliseconds },
  );
  if (clock !== 'trusted') throw new Error(`the daemon clock stayed ${String(clock)}`);
};

const createFixtureRequest = async (daemon: DaemonEndpoints, human: HumanSession) =>
  textField(
    recordOf(
      (
        await invokeAsHuman({
          daemon,
          human,
          operationId: 'connections.enrollment-request.create',
          operationInput: {
            kind: 'new_connection',
            connectorId: coinbaseConnectorId,
            rail: 'verification_fixture',
          },
          durable: true,
        })
      ).record,
    ),
    'recordId',
  );

const claimAndFulfill = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly requestId: string;
  readonly privateKeyPem: string;
}) => {
  const claimed = await invokeAsHuman({
    daemon: input.daemon,
    human: input.human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId: input.requestId },
    durable: true,
  });
  const claimId = textField(recordOf(claimed.claim), 'claimId');
  return invokeAsHuman({
    daemon: input.daemon,
    human: input.human,
    operationId: 'connections.enrollment-request.fulfill',
    operationInput: {
      requestId: input.requestId,
      claimId,
      keyName,
      privateKeyPem: input.privateKeyPem,
    },
    durable: true,
  });
};

const signedFixtureRequest = (endpoint: 'key_permissions' | 'accounts') => ({
  endpoint,
  method: 'GET',
  path: `/api/v3/brokerage/${endpoint}`,
  kid: keyName,
  jwtVerified: true,
  status: 200,
  fault: null,
});

const layoutFile = (layout: TemporaryLayout, name: string, content: string): string => {
  const filePath = path.join(layout.root, name);
  writeFileSync(filePath, content);
  return filePath;
};

const firstStderrLine = (stderr: string): string | undefined =>
  stderr.split('\n').find((line) => line.length > 0);

const stopOrKill = async (daemon: RunningDaemon): Promise<void> => {
  const killTimer = setTimeout(() => {
    daemon.child.kill('SIGKILL');
  }, cleanupKillMilliseconds);
  await stopDaemonWithDetails(daemon);
  clearTimeout(killTimer);
};

describe('connection lifecycle through the built entrypoints', () => {
  const startedDaemons: RunningDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map(stopOrKill));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'the built verification entry with a fixture configuration lets a human enroll a fixture connection, and the fixture records its signed key-permissions and accounts requests',
    async () => {
      const key = generatedKey();
      const layout = temporaryLayout();
      const daemon = await startVerificationDaemon({
        layout,
        venueConfiguration: baseVenueConfiguration(),
        coinbaseConfiguration: fixtureConfiguration(key.publicKeyPem),
        entry: 'built',
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      await waitForTrustedClock(daemon, human);

      const requestId = await createFixtureRequest(daemon, human);
      const fulfilled = await claimAndFulfill({
        daemon,
        human,
        requestId,
        privateKeyPem: key.privateKeyPem,
      });

      expect(fulfilled).toMatchObject({ kind: 'accepted' });
      const record = await Effect.runPromise(readCoinbaseFixtureRecord(layout.stateDirectory));
      expect(record.requests.slice(0, 2)).toMatchObject([
        signedFixtureRequest('key_permissions'),
        signedFixtureRequest('accounts'),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the built verification entry exits with CoinbaseConfigurationInvalid and its reason for every invalid fixture configuration and changes no file in the state or config directory',
    async () => {
      const layout = temporaryLayout();
      const prepared = await startVerificationDaemon({
        layout,
        venueConfiguration: baseVenueConfiguration(),
        entry: 'built',
      });
      startedDaemons.push(prepared);
      await stopDaemonWithDetails(prepared);
      const stateBefore = await directoryDigest(layout.stateDirectory);
      const configBefore = await directoryDigest(layout.configDirectory);
      const venuePath = writeVenueConfiguration(layout, baseVenueConfiguration());
      const valid = JSON.stringify(fixtureConfiguration(generatedKey().publicKeyPem));
      const rsaPublicKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .publicKey.export({ format: 'pem', type: 'spki' })
        .toString();
      const invalidConfigurations: ReadonlyArray<readonly [string, string]> = [
        ['missing', 'coinbase.json'],
        ['unreadable', path.join(layout.root, 'absent.json')],
        ['unreadable', layoutFile(layout, 'oversized.json', valid.padEnd(65_537, ' '))],
        ['malformed', layoutFile(layout, 'malformed.json', '{"keys":')],
        [
          'schema',
          layoutFile(layout, 'rsa-key.json', JSON.stringify(fixtureConfiguration(rsaPublicKeyPem))),
        ],
      ];

      const outcomes = [];
      for (const [, configurationPath] of invalidConfigurations) {
        const refused = await runUntilExit({
          command: 'verification',
          layout,
          extraEnv: {
            STENDAR_VERIFICATION_VENUE_CONFIG: venuePath,
            STENDAR_VERIFICATION_COINBASE_CONFIG: configurationPath,
          },
        });
        outcomes.push({ code: refused.code, stderr: firstStderrLine(refused.stderr) });
      }

      expect(outcomes).toEqual(
        invalidConfigurations.map(([reason]) => ({
          code: 1,
          stderr: `CoinbaseConfigurationInvalid ${reason}`,
        })),
      );
      expect(await directoryDigest(layout.stateDirectory)).toBe(stateBefore);
      expect(await directoryDigest(layout.configDirectory)).toBe(configBefore);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the built verification entry with a valid fixture configuration refuses an ordinary lineage with LineagePostureMismatch, creates no fixture state, and keeps the stored records and the config directory',
    async () => {
      const layout = temporaryLayout();
      const production = await startProductionDaemon({ layout });
      startedDaemons.push(production);
      await stopDaemonWithDetails(production);
      const stateBefore = readStateRecords(layout);
      const configBefore = await directoryDigest(layout.configDirectory);
      const venuePath = writeVenueConfiguration(layout, baseVenueConfiguration());
      const coinbasePath = layoutFile(
        layout,
        'coinbase.json',
        JSON.stringify(fixtureConfiguration(generatedKey().publicKeyPem)),
      );

      const refused = await runUntilExit({
        command: 'verification',
        layout,
        extraEnv: {
          STENDAR_VERIFICATION_VENUE_CONFIG: venuePath,
          STENDAR_VERIFICATION_COINBASE_CONFIG: coinbasePath,
        },
      });

      expect(refused.code).toBe(1);
      expect(
        refused.stderr.split('\n').some((line) => line.startsWith('LineagePostureMismatch')),
      ).toBe(true);
      expect(existsSync(path.join(layout.stateDirectory, coinbaseFixtureStateFile))).toBe(false);
      expect(readStateRecords(layout)).toEqual(stateBefore);
      expect(await directoryDigest(layout.configDirectory)).toBe(configBefore);
    },
    testTimeoutMilliseconds,
  );

  it(
    'a fixture store that cannot open fails the fulfillment as provider_unreachable with the request still pending, and the next fixture-rail request opens it again',
    async () => {
      const key = generatedKey();
      const layout = temporaryLayout();
      const blockedStore = path.join(layout.stateDirectory, coinbaseFixtureStateFile);
      mkdirSync(blockedStore);
      const daemon = await startVerificationDaemon({
        layout,
        venueConfiguration: baseVenueConfiguration(),
        coinbaseConfiguration: fixtureConfiguration(key.publicKeyPem),
        entry: 'built',
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      await waitForTrustedClock(daemon, human);
      const requestId = await createFixtureRequest(daemon, human);

      const unreachable = await claimAndFulfill({
        daemon,
        human,
        requestId,
        privateKeyPem: key.privateKeyPem,
      });
      rmSync(blockedStore, { recursive: true });
      const retried = await claimAndFulfill({
        daemon,
        human,
        requestId,
        privateKeyPem: key.privateKeyPem,
      });

      expect(unreachable).toMatchObject({
        kind: 'failed',
        reason: 'provider_unreachable',
        request: { state: 'pending' },
      });
      expect(retried).toMatchObject({ kind: 'accepted' });
      const record = await Effect.runPromise(readCoinbaseFixtureRecord(layout.stateDirectory));
      expect(record.requests.slice(0, 2)).toMatchObject([
        signedFixtureRequest('key_permissions'),
        signedFixtureRequest('accounts'),
      ]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the built production entry composes no Coinbase fixture when a valid fixture configuration is named in its environment: discovery has no fixture operation, no execution binding is assembled, a verification_fixture request is refused, and no fixture state exists',
    async () => {
      const layout = temporaryLayout();
      const coinbasePath = layoutFile(
        layout,
        'coinbase.json',
        JSON.stringify(fixtureConfiguration(generatedKey().publicKeyPem)),
      );
      const daemon = await startProductionDaemon({
        layout,
        extraEnv: { STENDAR_VERIFICATION_COINBASE_CONFIG: coinbasePath },
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      await waitForTrustedClock(daemon, human);

      const operationIds = (await humanCapabilities({ daemon, human })).map(
        (operation) => operation.operationId,
      );
      const created = await invokeAsHuman({
        daemon,
        human,
        operationId: 'connections.enrollment-request.create',
        operationInput: {
          kind: 'new_connection',
          connectorId: coinbaseConnectorId,
          rail: 'verification_fixture',
        },
        durable: true,
      });
      const eventTypes = await auditEventTypes({ daemon, human });
      await stopDaemonWithDetails(daemon);

      expect(operationIds).toContain('connections.enrollment-request.create');
      expect(operationIds.filter((operationId) => operationId.startsWith('fixture.'))).toEqual([]);
      expect(eventTypes).not.toContain('lifecycle.execution-binding.assembled');
      expect(created).toMatchObject({ kind: 'rejected', reason: 'rail_not_allowed_in_lineage' });
      expect(existsSync(path.join(layout.stateDirectory, coinbaseFixtureStateFile))).toBe(false);
    },
    testTimeoutMilliseconds,
  );
});
