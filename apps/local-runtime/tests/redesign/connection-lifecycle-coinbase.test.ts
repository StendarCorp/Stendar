import { generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Effect, Exit } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDecimal } from '@stendar/control/contracts';
import {
  ProtectedSecretMissing,
  ProviderTransportNotSent,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import {
  CONNECTIONS_FIBER_IDLE_POLL_MILLISECONDS,
  ConnectionRecordSchema,
  type ConnectionRecord,
  type ConnectionSigner,
  type EnrollmentVerification,
  type ObservationRead,
} from '@stendar/connections';
import {
  coinbaseEnrollmentVerifier,
  coinbaseObservationReader,
} from '../../src/connections/coinbase.js';
import { connectionTransportFor } from '../../src/connections/programs.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';

afterEach(() => cleanupCompositionHarness());

const coinbaseConnectorId = 'coinbase-advanced-trade';
const fixtureHost = 'coinbase.verification.invalid';
const liveHost = 'api.coinbase.com';
const keyPermissionsPath = '/api/v3/brokerage/key_permissions';
const accountsPath = '/api/v3/brokerage/accounts';
const keyName = 'organizations/org-624/apiKeys/key-624';
const portfolioUuid = '0c6a3b1e-5d2f-4a7b-9c8e-1f2a3b4c5d6e';
const otherPortfolioUuid = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
const fixtureBooksAccountId = `coinbase:fixture:${portfolioUuid}`;
const connectionId = `con_${'a'.repeat(32)}`;
const observedAt = '2026-11-04T18:00:00.000Z';
const signedAtMilliseconds = Date.parse(observedAt);
const twoFiberPollsMilliseconds = 2 * CONNECTIONS_FIBER_IDLE_POLL_MILLISECONDS + 500;
const fixtureDestination = {
  kind: 'connector_rail',
  rail: 'verification_fixture',
  host: fixtureHost,
} as const;

interface ScriptedTransport extends ProviderHttpTransport {
  readonly requests: ProviderHttpRequest[];
  readonly interrupted: ProviderHttpRequest[];
}

const scriptedTransport = (
  respond: (
    request: ProviderHttpRequest,
    index: number,
  ) => Effect.Effect<ProviderHttpResponse, ProviderTransportNotSent>,
): ScriptedTransport => {
  const requests: ProviderHttpRequest[] = [];
  const interrupted: ProviderHttpRequest[] = [];
  return {
    requests,
    interrupted,
    send: (request) =>
      Effect.suspend(() => {
        requests.push(request);
        return respond(request, requests.length - 1);
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted.push(request)))),
  };
};

const json = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: {},
  body: JSON.stringify(body),
});

const keyPermissionsBody = (portfolio: string) => ({
  can_view: true,
  can_trade: true,
  can_transfer: false,
  portfolio_uuid: portfolio,
  portfolio_type: 'DEFAULT',
});

const accountBody = (currency: string, available: string, hold: string) => ({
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
  hold: { value: hold, currency },
  retail_portfolio_id: portfolioUuid,
});

const accountsPage = (
  accounts: readonly ReturnType<typeof accountBody>[],
  next: string | null = null,
) => ({
  accounts,
  has_next: next !== null,
  cursor: next ?? '',
  size: accounts.length,
});

const recordedAccounts = () =>
  json(200, accountsPage([accountBody('BTC', '0.5', '0.25'), accountBody('USDC', '100.00', '0')]));

interface CoinbaseRoutes {
  readonly keyPermissions?: () => ProviderHttpResponse;
  readonly accounts?: (cursor: string | null) => ProviderHttpResponse;
}

const coinbaseResponse = (
  request: ProviderHttpRequest,
  routes: CoinbaseRoutes = {},
): ProviderHttpResponse => {
  if (request.path === keyPermissionsPath) {
    return routes.keyPermissions?.() ?? json(200, keyPermissionsBody(portfolioUuid));
  }
  if (request.path === accountsPath) {
    const cursor = request.query.find(([name]) => name === 'cursor')?.[1] ?? null;
    return routes.accounts?.(cursor) ?? recordedAccounts();
  }
  return json(404, {});
};

const coinbaseFixture = (routes: CoinbaseRoutes = {}) =>
  scriptedTransport((request) => Effect.succeed(coinbaseResponse(request, routes)));

interface GeneratedKey {
  readonly privateKeyPem: string;
  readonly publicKey: KeyObject;
  readonly signer: ConnectionSigner;
}

const generatedKey = (): GeneratedKey => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey,
    signer: (payload) =>
      Effect.sync(() => sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' })),
  };
};

const decodeSegment = (segment: string | undefined): unknown =>
  JSON.parse(Buffer.from(segment ?? '', 'base64url').toString('utf8'));

const expectSignedFor = (request: ProviderHttpRequest, publicKey: KeyObject) => {
  const authorization = request.headers.authorization ?? '';
  expect(authorization.startsWith('Bearer ')).toBe(true);
  const [header, claims, signature] = authorization.slice('Bearer '.length).split('.');
  expect(
    verify(
      'sha256',
      Buffer.from(`${header ?? ''}.${claims ?? ''}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature ?? '', 'base64url'),
    ),
  ).toBe(true);
  expect(decodeSegment(header)).toMatchObject({ alg: 'ES256', typ: 'JWT', kid: keyName });
  expect(decodeSegment(claims)).toMatchObject({
    iss: 'cdp',
    sub: keyName,
    uri: `GET ${fixtureHost}${request.path}`,
  });
};

const brokerageRequest = (
  rail: 'live_rail' | 'verification_fixture',
  host: string,
): ProviderHttpRequest => ({
  destination: { kind: 'connector_rail', rail, host },
  method: 'GET',
  path: keyPermissionsPath,
  pathTemplate: keyPermissionsPath,
  query: [],
  headers: {},
  body: null,
  timeoutMilliseconds: 10_000,
  credential: { kind: 'caller_signed' },
});

describe('connection transport selection by rail', () => {
  it('sends a live_rail request only to the network transport and a verification_fixture request only to the Coinbase verification transport', async () => {
    const network = coinbaseFixture();
    const verification = coinbaseFixture();
    const transportFor = connectionTransportFor({
      networkTransport: network,
      verificationTransports: new Map([[coinbaseConnectorId, verification]]),
    });
    const live = brokerageRequest('live_rail', liveHost);
    const fixture = brokerageRequest('verification_fixture', fixtureHost);

    await Effect.runPromise(transportFor('live_rail').send(live));
    await Effect.runPromise(transportFor('verification_fixture').send(fixture));

    expect(network.requests).toEqual([live]);
    expect(verification.requests).toEqual([fixture]);
  });

  it('refuses a verification_fixture request with ProviderTransportNotSent rail_not_allowed and reaches no transport when no Coinbase verification transport is supplied', async () => {
    const network = coinbaseFixture();
    const otherConnector = coinbaseFixture();
    const transportFor = connectionTransportFor({
      networkTransport: network,
      verificationTransports: new Map([['other-connector', otherConnector]]),
    });

    const exit = await Effect.runPromiseExit(
      transportFor('verification_fixture').send(
        brokerageRequest('verification_fixture', fixtureHost),
      ),
    );

    expect(exit).toStrictEqual(
      Exit.fail(new ProviderTransportNotSent({ reason: 'rail_not_allowed', host: fixtureHost })),
    );
    expect(network.requests).toEqual([]);
    expect(otherConnector.requests).toEqual([]);
  });
});

const fixtureOnly = (transport: ProviderHttpTransport) => {
  const network = coinbaseFixture();
  return {
    network,
    transportFor: connectionTransportFor({
      networkTransport: network,
      verificationTransports: new Map([[coinbaseConnectorId, transport]]),
    }),
    nowMilliseconds: () => Effect.succeed(signedAtMilliseconds),
  };
};

const verifyWith = (transport: ProviderHttpTransport, signer: ConnectionSigner) =>
  coinbaseEnrollmentVerifier(fixtureOnly(transport)).verify({
    rail: 'verification_fixture',
    keyName,
    sign: signer,
    confirmedSettlementAsset: null,
  });

describe('Coinbase enrollment verifier', () => {
  it('maps a verified key to the portfolio UUID, portfolio type, fixture books account, permissions, and detected settlement asset after signed key-permissions and first-accounts requests to the fixture host', async () => {
    const key = generatedKey();
    const fixture = coinbaseFixture();
    const selection = fixtureOnly(fixture);

    const verification = await Effect.runPromise(
      coinbaseEnrollmentVerifier(selection).verify({
        rail: 'verification_fixture',
        keyName,
        sign: key.signer,
        confirmedSettlementAsset: null,
      }),
    );

    expect(verification).toStrictEqual({
      kind: 'verified',
      providerAccountRef: portfolioUuid,
      accountKind: 'DEFAULT',
      booksAccountId: fixtureBooksAccountId,
      settlementAsset: 'USDC',
      permissions: { canView: true, canTrade: true, canTransfer: false },
    } satisfies EnrollmentVerification);
    expect(fixture.requests.map((request) => [request.destination, request.path])).toEqual([
      [fixtureDestination, keyPermissionsPath],
      [fixtureDestination, accountsPath],
    ]);
    for (const request of fixture.requests) expectSignedFor(request, key.publicKey);
    expect(selection.network.requests).toEqual([]);
  });

  it('keeps the credential_rejected reason when Coinbase answers key permissions with 401', async () => {
    const fixture = coinbaseFixture({ keyPermissions: () => json(401, {}) });

    expect(await Effect.runPromise(verifyWith(fixture, generatedKey().signer))).toStrictEqual({
      kind: 'failed',
      reason: 'credential_rejected',
    } satisfies EnrollmentVerification);
  });
});

const fixtureConnection = (): ConnectionRecord =>
  ConnectionRecordSchema.parse({
    connectionId,
    workspaceId: 'workspace-624',
    connectorId: coinbaseConnectorId,
    connectorRevision: 1,
    rail: 'verification_fixture',
    label: null,
    accountBinding: {
      providerAccountRef: portfolioUuid,
      accountKind: 'DEFAULT',
      booksAccountId: fixtureBooksAccountId,
    },
    settlementAsset: 'USDC',
    credential: {
      handle: `pcr_${'b'.repeat(32)}`,
      keyName,
      fingerprint: 'c'.repeat(64),
      algorithm: 'ecdsa-p256',
    },
    permissions: {
      canView: true,
      canTrade: true,
      canTransfer: false,
      observedAt: '2026-11-04T17:00:00.000Z',
    },
    warnings: ['shared_key_risk'],
    transferOverride: false,
    state: 'active',
    blockedReason: null,
    createdAt: '2026-11-04T17:00:00.000Z',
    updatedAt: '2026-11-04T17:00:00.000Z',
    version: 1,
  });

const readWith = (transport: ProviderHttpTransport, signer: ConnectionSigner) =>
  coinbaseObservationReader(fixtureOnly(transport)).read({
    connection: fixtureConnection(),
    sign: signer,
    observedAt,
  });

const fixtureProvenance = { bindingId: connectionId, sourceSequence: null, observedAt };

const fixtureBalance = (asset: string, available: string, held: string) => ({
  accountId: fixtureBooksAccountId,
  asset,
  available: parseDecimal(available),
  held: parseDecimal(held),
  executionPosture: 'verification_fixture' as const,
  provenance: fixtureProvenance,
});

describe('Coinbase observation reader', () => {
  it("returns one snapshot of every listed account's balance for the connection's portfolio, bound to the connection and its observation time", async () => {
    const key = generatedKey();
    const fixture = coinbaseFixture({
      accounts: (cursor) =>
        cursor === null
          ? json(200, accountsPage([accountBody('BTC', '0.5', '0.25')], 'page-2'))
          : json(200, accountsPage([accountBody('USDC', '100.00', '0')])),
    });

    const read = await Effect.runPromise(readWith(fixture, key.signer));

    expect(read).toStrictEqual({
      kind: 'snapshot',
      providerAccountRef: portfolioUuid,
      permissions: { canView: true, canTrade: true, canTransfer: false },
      batch: {
        accounts: [],
        instruments: [],
        cash: [],
        holdings: [],
        balances: [fixtureBalance('BTC', '0.5', '0.25'), fixtureBalance('USDC', '100', '0')],
        completeBalanceSnapshots: [
          {
            accountId: fixtureBooksAccountId,
            executionPosture: 'verification_fixture',
            provenance: fixtureProvenance,
          },
        ],
      },
    } satisfies ObservationRead);
    expect(fixture.requests.map((request) => request.path)).toEqual([
      keyPermissionsPath,
      accountsPath,
      accountsPath,
    ]);
    for (const request of fixture.requests) expectSignedFor(request, key.publicKey);
  });

  it('returns a snapshot naming the other portfolio with an empty batch, and lists no accounts, when the key now reaches another portfolio', async () => {
    const fixture = coinbaseFixture({
      keyPermissions: () => json(200, keyPermissionsBody(otherPortfolioUuid)),
    });

    const read = await Effect.runPromise(readWith(fixture, generatedKey().signer));

    expect(read).toStrictEqual({
      kind: 'snapshot',
      providerAccountRef: otherPortfolioUuid,
      permissions: { canView: true, canTrade: true, canTransfer: false },
      batch: {
        accounts: [],
        instruments: [],
        cash: [],
        holdings: [],
        balances: [],
        completeBalanceSnapshots: [],
      },
    } satisfies ObservationRead);
    expect(fixture.requests.map((request) => request.path)).toEqual([keyPermissionsPath]);
  });

  it('returns credential_rejected when Coinbase answers an accounts page with 401', async () => {
    const fixture = coinbaseFixture({ accounts: () => json(401, {}) });

    expect(await Effect.runPromise(readWith(fixture, generatedKey().signer))).toStrictEqual({
      kind: 'failed',
      reason: 'credential_rejected',
    } satisfies ObservationRead);
  });

  it('returns snapshot_too_large when the portfolio lists more than one thousand accounts', async () => {
    const fixture = coinbaseFixture({
      accounts: (cursor) => {
        const page = Number(cursor ?? '0');
        return page < 4
          ? json(
              200,
              accountsPage(
                Array.from({ length: 250 }, () => accountBody('BTC', '1', '0')),
                String(page + 1),
              ),
            )
          : json(200, accountsPage([accountBody('BTC', '1', '0')]));
      },
    });

    expect(await Effect.runPromise(readWith(fixture, generatedKey().signer))).toStrictEqual({
      kind: 'failed',
      reason: 'snapshot_too_large',
    } satisfies ObservationRead);
  });

  it.each([
    ['a 500 answer', () => Effect.succeed(json(500, {}))],
    [
      'a request that never left the process',
      () => Effect.fail(new ProviderTransportNotSent({ reason: 'connect', host: fixtureHost })),
    ],
  ] as const)('returns provider_unreachable for %s', async (_case, accounts) => {
    const transport = scriptedTransport((request) =>
      request.path === accountsPath ? accounts() : Effect.succeed(coinbaseResponse(request)),
    );

    expect(await Effect.runPromise(readWith(transport, generatedKey().signer))).toStrictEqual({
      kind: 'failed',
      reason: 'provider_unreachable',
    } satisfies ObservationRead);
  });

  it('fails with ProtectedSecretMissing and sends nothing when the stored key is missing from custody', async () => {
    const fixture = coinbaseFixture();
    const missing = new ProtectedSecretMissing({ purpose: 'provider-credential' });

    const exit = await Effect.runPromiseExit(readWith(fixture, () => Effect.fail(missing)));

    expect(exit).toStrictEqual(Exit.fail(missing));
    expect(fixture.requests).toEqual([]);
  });
});

const controlledDaemonTime = () => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  const testClock = Effect.runSync(Effect.scoped(TestClock.make()));
  return {
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: testClock,
    },
    advance: async (milliseconds: number) => {
      elapsed += milliseconds;
      await Effect.runPromise(testClock.adjust(milliseconds));
    },
  };
};

const startFixtureDaemon = (input: {
  readonly layout: CompositionLayout;
  readonly verificationTransports: ReadonlyMap<string, ProviderHttpTransport>;
  readonly controlledTime?: ReturnType<typeof controlledDaemonTime>['controlledTime'];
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
    verificationTransports: input.verificationTransports,
    ...(input.controlledTime === undefined ? {} : { controlledTime: input.controlledTime }),
  });

type Human = Awaited<ReturnType<typeof authenticateHuman>>;

const humanInvoke = async (input: {
  readonly daemon: InProcessDaemon;
  readonly human: Human;
  readonly operationId: string;
  readonly operationInput: Readonly<Record<string, unknown>>;
  readonly label: string;
  readonly execution: 'durable' | 'immediate';
}) => {
  const idempotencyKey = `${input.label}-key`;
  const callerRequestId = `${input.label}-caller`;
  const durable = input.execution === 'durable';
  const invoked = recordOf(
    await invokeOperation(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      input.operationId,
      durable ? { ...input.operationInput, idempotencyKey, callerRequestId } : input.operationInput,
      `invoke-${input.label}`,
      durable ? { idempotencyKey, requestId: callerRequestId } : {},
    ),
  );
  const output = recordOf(invoked?.output);
  if (output === undefined) {
    throw new Error(`${input.operationId} returned no output ${JSON.stringify(invoked)}`);
  }
  return output;
};

const fulfillFixtureRequest = async (
  daemon: InProcessDaemon,
  human: Human,
  privateKeyPem: string,
) => {
  const created = await humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.create',
    operationInput: {
      kind: 'new_connection',
      connectorId: coinbaseConnectorId,
      rail: 'verification_fixture',
    },
    label: 'create',
    execution: 'durable',
  });
  const requestId = textField(recordOf(created.record), 'recordId');
  const claimed = await humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.claim',
    operationInput: { requestId },
    label: 'claim',
    execution: 'durable',
  });
  const claimId = textField(recordOf(claimed.claim), 'claimId');
  return humanInvoke({
    daemon,
    human,
    operationId: 'connections.enrollment-request.fulfill',
    operationInput: { requestId, claimId, keyName, privateKeyPem },
    label: 'fulfill',
    execution: 'durable',
  });
};

const fulfilledConnectionId = (fulfilled: Readonly<Record<string, unknown>>) => {
  if (fulfilled.kind !== 'accepted') {
    throw new Error(`expected an accepted fulfillment ${JSON.stringify(fulfilled)}`);
  }
  return textField(recordOf(fulfilled.record), 'recordId');
};

const waitFor = async (
  condition: () => boolean | Promise<boolean>,
  failure: string,
  timeoutMs = 20_000,
) => {
  await vi.waitFor(
    async () => {
      if (!(await condition())) throw new Error(failure);
    },
    { timeout: timeoutMs, interval: 25 },
  );
};

const listedBalances = async (daemon: InProcessDaemon, human: Human) => {
  const listed = await humanInvoke({
    daemon,
    human,
    operationId: 'books.balances.list',
    operationInput: {},
    label: 'balances',
    execution: 'immediate',
  });
  if (listed.kind !== 'listed' || !Array.isArray(listed.items)) {
    throw new Error(`expected listed balances ${JSON.stringify(listed)}`);
  }
  return listed.items.map((item: unknown) => {
    const balance = recordOf(item);
    return {
      accountId: balance?.accountId,
      asset: balance?.asset,
      available: balance?.available,
      held: balance?.held,
      executionPosture: balance?.executionPosture,
      bindingId: recordOf(balance?.provenance)?.bindingId,
    };
  });
};

const readConnection = async (daemon: InProcessDaemon, human: Human, id: string) =>
  recordOf(
    (
      await humanInvoke({
        daemon,
        human,
        operationId: 'connections.read',
        operationInput: { connectionId: id },
        label: `read-${randomUUID()}`,
        execution: 'immediate',
      })
    ).connection,
  );

const recordedBalance = (bindingId: string, asset: string, available: string, held: string) => ({
  accountId: fixtureBooksAccountId,
  asset,
  available,
  held,
  executionPosture: 'verification_fixture',
  bindingId,
});

const providerTransportDiagnostics = (daemon: InProcessDaemon) =>
  daemon.logLines().filter((line) => line.includes('provider transport request'));

const startedLines = (daemon: InProcessDaemon) =>
  daemon
    .logLines()
    .map((line) => recordOf(JSON.parse(line) as unknown)?.msg)
    .filter(
      (message): message is string =>
        typeof message === 'string' && message.startsWith('exchange lifecycle started '),
    );

describe('Coinbase fixture enrollment in the production composition', () => {
  it('sends exactly the key-permissions and first-accounts requests to the fixture host during fulfillment, each signed with a valid ES256 JWT for the entered key', async () => {
    const transport = scriptedTransport((request, index) =>
      index < 2 ? Effect.succeed(coinbaseResponse(request)) : Effect.never,
    );
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      verificationTransports: new Map([[coinbaseConnectorId, transport]]),
    });
    const human = await authenticateHuman(daemon, 'global');
    const key = generatedKey();

    const fulfilled = await fulfillFixtureRequest(daemon, human, key.privateKeyPem);
    await waitFor(() => transport.requests.length >= 3, 'the fiber never started observing');
    await delay(twoFiberPollsMilliseconds);
    const duringFulfillment = transport.requests.slice(0, 2);

    expect(fulfilled.kind).toBe('accepted');
    expect(transport.requests).toHaveLength(3);
    expect(
      duringFulfillment.map((request) => ({
        destination: request.destination,
        path: request.path,
        cursor: request.query.find(([name]) => name === 'cursor') ?? null,
      })),
    ).toEqual([
      { destination: fixtureDestination, path: keyPermissionsPath, cursor: null },
      { destination: fixtureDestination, path: accountsPath, cursor: null },
    ]);
    for (const request of duringFulfillment) expectSignedFor(request, key.publicKey);
    expect(providerTransportDiagnostics(daemon)).toEqual([]);
  }, 120_000);

  it('observes the new connection once after fulfillment and lists its recorded balances with posture verification_fixture', async () => {
    const transport = coinbaseFixture();
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      verificationTransports: new Map([[coinbaseConnectorId, transport]]),
    });
    const human = await authenticateHuman(daemon, 'global');
    const id = fulfilledConnectionId(
      await fulfillFixtureRequest(daemon, human, generatedKey().privateKeyPem),
    );

    await waitFor(() => transport.requests.length >= 4, 'the fiber never observed the connection');
    await delay(twoFiberPollsMilliseconds);

    expect(transport.requests.slice(2).map((request) => request.path)).toEqual([
      keyPermissionsPath,
      accountsPath,
    ]);
    expect(await listedBalances(daemon, human)).toEqual([
      recordedBalance(id, 'BTC', '0.5', '0.25'),
      recordedBalance(id, 'USDC', '100', '0'),
    ]);
  }, 120_000);

  it('blocks the connection with credential_rejected when Coinbase answers the observation accounts request with 401', async () => {
    let accountsAnswered = 0;
    const transport = coinbaseFixture({
      accounts: () => {
        accountsAnswered += 1;
        return accountsAnswered === 1 ? recordedAccounts() : json(401, {});
      },
    });
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      verificationTransports: new Map([[coinbaseConnectorId, transport]]),
    });
    const human = await authenticateHuman(daemon, 'global');
    const id = fulfilledConnectionId(
      await fulfillFixtureRequest(daemon, human, generatedKey().privateKeyPem),
    );

    await waitFor(
      async () => (await readConnection(daemon, human, id))?.state === 'blocked',
      'the connection was never blocked',
    );

    expect(await readConnection(daemon, human, id)).toMatchObject({
      state: 'blocked',
      blockedReason: 'credential_rejected',
    });
    expect(await listedBalances(daemon, human)).toEqual([]);
  }, 120_000);

  it('fails a fixture fulfillment with the typed provider_unreachable result and reaches no transport when no Coinbase verification transport is composed', async () => {
    const otherConnector = coinbaseFixture();
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      verificationTransports: new Map([['other-connector', otherConnector]]),
    });
    const human = await authenticateHuman(daemon, 'global');

    const fulfilled = await fulfillFixtureRequest(daemon, human, generatedKey().privateKeyPem);

    expect(fulfilled).toMatchObject({ kind: 'failed', reason: 'provider_unreachable' });
    expect(otherConnector.requests).toEqual([]);
    expect(providerTransportDiagnostics(daemon)).toEqual([]);
  }, 120_000);
});

describe('connections fiber across a daemon restart and shutdown', () => {
  it('observes the stored connection again with the stored key after a restart, once trusted time returns on a controlled clock', async () => {
    const layout = temporaryLayout();
    const transport = coinbaseFixture();
    const verificationTransports = new Map([[coinbaseConnectorId, transport]]);
    const first = await startFixtureDaemon({ layout, verificationTransports });
    const human = await authenticateHuman(first, 'global');
    const key = generatedKey();
    fulfilledConnectionId(await fulfillFixtureRequest(first, human, key.privateKeyPem));
    await waitFor(() => transport.requests.length >= 4, 'the fiber never observed the connection');
    await first.stop();
    const beforeRestart = transport.requests.length;
    const time = controlledDaemonTime();

    await startFixtureDaemon({
      layout,
      verificationTransports,
      controlledTime: time.controlledTime,
    });
    for (let step = 0; step < 30 && transport.requests.length < beforeRestart + 2; step += 1) {
      await time.advance(10_000);
      await delay(100);
    }
    const afterRestart = transport.requests.slice(beforeRestart);

    expect(afterRestart.map((request) => request.path)).toEqual([keyPermissionsPath, accountsPath]);
    for (const request of afterRestart) expectSignedFor(request, key.publicKey);
  }, 120_000);

  it('names the connections fiber in the startup line beside the M3 fibers, and shutdown returns only after interrupting its held provider request', async () => {
    const transport = scriptedTransport((request, index) =>
      index < 2 ? Effect.succeed(coinbaseResponse(request)) : Effect.never,
    );
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      verificationTransports: new Map([[coinbaseConnectorId, transport]]),
    });
    const human = await authenticateHuman(daemon, 'global');
    fulfilledConnectionId(await fulfillFixtureRequest(daemon, human, generatedKey().privateKeyPem));
    await waitFor(() => transport.requests.length === 3, 'the fiber never started observing');
    const started = startedLines(daemon);

    await daemon.stop();
    const interruptedWhenStopReturned = transport.interrupted.map((request) => request.path);
    await delay(twoFiberPollsMilliseconds);

    expect(started).toHaveLength(1);
    expect(
      JSON.parse((started[0] ?? '').slice('exchange lifecycle started '.length)) as unknown,
    ).toMatchObject({
      ownedFibers: ['action-worker', 'reconciliation-loop'],
      connectionFibers: ['connections'],
    });
    expect(interruptedWhenStopReturned).toEqual([keyPermissionsPath]);
    expect(transport.requests).toHaveLength(3);
  }, 120_000);
});
