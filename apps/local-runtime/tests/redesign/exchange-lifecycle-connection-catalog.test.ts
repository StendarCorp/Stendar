import { generateKeyPairSync, sign } from 'node:crypto';
import { Cause, Deferred, Effect, Exit, Fiber, Logger, References } from 'effect';
import { describe, expect, it } from 'vitest';
import { StoredPlanSchema, type StoredPlan } from '@stendar/control/actions';
import {
  ResourceUnavailable,
  StorageTransactionError,
  type ProtectedSecretHandleCustody,
  type ProviderHttpRequest,
  type ProviderHttpTransport,
} from '@stendar/control/resources';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectionRecordSchema, type ConnectionRecord } from '@stendar/connections';
import {
  CONNECTIONS_PERSISTENCE_DEFINITIONS,
  createConnection,
  makeConnectionBindingSource,
  type ConnectionListing,
  type ConnectionsPersistenceAccess,
} from '@stendar/connections/assembly';
import {
  ExchangeCapabilityFactsSchema,
  ExchangeEnvelopeV2Schema,
  exchangeCapabilityDigest,
  exchangeEffectFactsV2,
  exchangePlanDigestV2,
  type ExchangeExecutionBinding,
} from '@stendar/feature-exchange';
import type { CoinbaseBindingClient } from '@stendar/feature-exchange/assembly';
import { COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS } from '@stendar/provider-coinbase';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import { connectionLineageRails } from '../../src/connections/assembly.js';
import { coinbaseBindingClientFor } from '../../src/connections/coinbase.js';
import { makeConnectionExecutionPortCatalog } from '../../src/exchange-lifecycle/assembly.js';

const liveConnectionId = `con_${'1'.repeat(32)}`;
const otherConnectionId = `con_${'2'.repeat(32)}`;
const staticBindingId = 'verification-venue';
const portfolioUuid = '0c6a3b1e-5d2f-4a7b-9c8e-1f2a3b4c5d6e';
const recordedAt = '2026-11-15T00:00:00.000Z';

const record = (overrides: {
  readonly connectionId?: string;
  readonly workspaceId?: string;
  readonly rail?: ConnectionRecord['rail'];
  readonly state?: ConnectionRecord['state'];
  readonly version?: number;
  readonly portfolioUuid?: string;
}): ConnectionRecord => {
  const rail = overrides.rail ?? 'live_rail';
  const portfolio = overrides.portfolioUuid ?? portfolioUuid;
  return ConnectionRecordSchema.parse({
    connectionId: overrides.connectionId ?? liveConnectionId,
    workspaceId: overrides.workspaceId ?? 'default',
    connectorId: 'coinbase-advanced-trade',
    connectorRevision: 1,
    rail,
    label: null,
    accountBinding: {
      providerAccountRef: portfolio,
      accountKind: 'DEFAULT',
      booksAccountId: `coinbase:${rail === 'live_rail' ? 'live' : 'fixture'}:${portfolio.toLowerCase()}`,
    },
    settlementAsset: 'USD',
    credential: {
      handle: `pcr_${'a'.repeat(32)}`,
      keyName: 'organizations/org-663/apiKeys/key-663',
      fingerprint: 'b'.repeat(64),
      algorithm: 'ecdsa-p256',
    },
    permissions: { canView: true, canTrade: true, canTransfer: false, observedAt: recordedAt },
    warnings: [],
    transferOverride: false,
    state: overrides.state ?? 'active',
    blockedReason: overrides.state === 'blocked' ? 'credential_rejected' : null,
    createdAt: recordedAt,
    updatedAt: recordedAt,
    version: overrides.version ?? 1,
  });
};

const capabilityFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'none' },
  lookup: 'none',
  ordering: 'provider_timestamp',
  recoveryStrength: 'none',
  orderTypes: ['market'],
  sides: ['buy'],
  timeInForce: ['immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 25,
});

const planOn = (bindingId: string, posture: 'live_rail' | 'verification_fixture'): StoredPlan => {
  const envelope = ExchangeEnvelopeV2Schema.parse({
    schemaVersion: 2,
    workspaceId: 'default',
    accountId: `coinbase:live:${portfolioUuid}`,
    baseAsset: 'BTC',
    quoteAsset: 'USD',
    side: 'buy',
    quantity: '0.001',
    orderType: 'market',
    limitPrice: null,
    worstPrice: '101',
    timeInForce: 'immediate_or_cancel',
    feeAsset: 'USD',
    feeSource: 'binding_schedule',
    feeBound: '0.01',
    feeRate: null,
    completion: { kind: 'exact', quantity: '0.001' },
    executionBinding: {
      bindingId,
      revision: 1,
      capabilityDigest: exchangeCapabilityDigest(capabilityFacts),
      connectorId: null,
    },
    executionPosture: posture,
    requiredRecoveryStrength: 'none',
    validUntil: '2026-11-15T01:00:00.000Z',
    permittedVariation: { kind: 'within_price_bound' },
    valuation: { quote: { kind: 'control_currency' }, fee: { kind: 'control_currency' } },
  });
  return StoredPlanSchema.parse({
    id: `pln_${'c'.repeat(32)}`,
    principalKind: 'agent',
    principalId: 'agent-1',
    workspaceId: 'default',
    effectType: 'exchange',
    envelope,
    digest: exchangePlanDigestV2(envelope),
    effectFacts: exchangeEffectFactsV2(envelope),
    preview: {},
    executionPosture: posture,
    validUntil: envelope.validUntil,
    createdAt: recordedAt,
  });
};

const staticBinding: ExchangeExecutionBinding = {
  bindingId: staticBindingId,
  revision: 1,
  capabilityFacts,
  capabilityDigest: exchangeCapabilityDigest(capabilityFacts),
  executionPosture: 'live_rail',
  quote: () => Effect.succeed({ kind: 'unavailable' }),
  observe: () => Effect.succeed(null),
  submit: () => Effect.succeed([]),
  lookup: () => Effect.succeed({ kind: 'unavailable' }),
  cancel: () => Effect.succeed([]),
};

const unusedClient: CoinbaseBindingClient = {
  keyPermissions: () => Effect.die(new Error('no provider call is expected')),
  listAccounts: () => Effect.die(new Error('no provider call is expected')),
  previewOrder: () => Effect.die(new Error('no provider call is expected')),
  createOrder: () => Effect.die(new Error('no provider call is expected')),
  transactionSummary: () => Effect.die(new Error('no provider call is expected')),
  product: () => Effect.die(new Error('no provider call is expected')),
  ticker: () => Effect.die(new Error('no provider call is expected')),
  historicalOrder: () => Effect.die(new Error('no provider call is expected')),
  searchOrders: () => Effect.die(new Error('no provider call is expected')),
  listFills: () => Effect.die(new Error('no provider call is expected')),
  batchCancel: () => Effect.die(new Error('no provider call is expected')),
};

interface CatalogWorld {
  listed: ReadonlyArray<ConnectionRecord>;
  unreadable: ReadonlyArray<string>;
  failNextListing: boolean;
  clientBuilds: number;
  readonly warnings: string[];
}

const catalogFor = (
  world: CatalogWorld,
  options: {
    readonly lineageRails?: ReadonlyArray<ConnectionRecord['rail']>;
    readonly listConnectionRecords?: () => Effect.Effect<
      ConnectionListing,
      StorageTransactionError
    >;
  } = {},
) =>
  makeConnectionExecutionPortCatalog({
    staticBindings: new Map([[staticBindingId, staticBinding]]),
    lineageRails: options.lineageRails ?? ['live_rail'],
    listConnectionRecords:
      options.listConnectionRecords ??
      (() =>
        Effect.suspend(() => {
          if (world.failNextListing) {
            world.failNextListing = false;
            return Effect.fail(new StorageTransactionError({ kind: 'operation-failed' }));
          }
          return Effect.succeed({ readable: world.listed, unreadable: world.unreadable });
        })),
    clientFor: () => {
      world.clientBuilds += 1;
      return unusedClient;
    },
    nowMilliseconds: () => Effect.succeed(Date.parse(recordedAt)),
  });

const newWorld = (listed: ReadonlyArray<ConnectionRecord>): CatalogWorld => ({
  listed,
  unreadable: [],
  failNextListing: false,
  clientBuilds: 0,
  warnings: [],
});

const capturingWarnings = <A>(world: CatalogWorld, program: Effect.Effect<A>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message, fiber }) => {
            if (String(logLevel).toLowerCase() !== 'warn') return;
            const annotations = fiber.getRef(References.CurrentLogAnnotations);
            world.warnings.push(
              `${(Array.isArray(message) ? message : [message]).map(String).join(' ')} ${String(annotations.connectionId)}`,
            );
          }),
        ]),
      ),
    ),
  );

describe('connection execution port catalog', () => {
  it('resolves a connection binding only for the workspace that owns the connection, and a static binding for any workspace', async () => {
    const world = newWorld([record({ workspaceId: 'workspace-a' })]);
    const catalog = catalogFor(world);

    const own = await Effect.runPromise(
      catalog.resolveBinding({ bindingId: liveConnectionId, workspaceId: 'workspace-a' }),
    );
    const foreign = await Effect.runPromise(
      catalog.resolveBinding({ bindingId: liveConnectionId, workspaceId: 'workspace-b' }),
    );
    const fixed = await Effect.runPromise(
      catalog.resolveBinding({ bindingId: staticBindingId, workspaceId: 'workspace-b' }),
    );

    expect(own?.bindingId).toBe(liveConnectionId);
    expect(foreign).toBeNull();
    expect(fixed?.bindingId).toBe(staticBindingId);
  });

  it('builds no binding for a connection whose rail the lineage does not allow', async () => {
    const world = newWorld([
      record({ connectionId: otherConnectionId, rail: 'verification_fixture' }),
    ]);
    const catalog = catalogFor(world);

    const resolved = await Effect.runPromise(
      catalog.resolveBinding({ bindingId: otherConnectionId, workspaceId: 'default' }),
    );

    expect(resolved).toBeNull();
    expect(world.clientBuilds).toBe(0);
  });

  it('makes every connection binding unavailable while the connection list cannot be read, keeps static bindings, and resolves again after the next good refresh', async () => {
    const world = newWorld([record({})]);
    const catalog = catalogFor(world);
    await Effect.runPromise(catalog.refresh());
    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt').kind).toBe(
      'port',
    );

    world.failNextListing = true;
    await Effect.runPromise(catalog.refresh());

    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt')).toEqual({
      kind: 'unavailable',
      blocker: 'BINDING_UNAVAILABLE',
    });
    expect(catalog.exchangeBinding(liveConnectionId)).toBeNull();
    expect(catalog.portFor(planOn(staticBindingId, 'live_rail'), 'before_attempt').kind).toBe(
      'port',
    );

    await Effect.runPromise(catalog.refresh());
    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt').kind).toBe(
      'port',
    );
  });

  it('lets a defect in the connection listing propagate out of the refresh instead of reading it as a listing that could not be read', async () => {
    const world = newWorld([record({})]);
    const defect = new Error('defect while listing connections');
    const catalog = catalogFor(world, { listConnectionRecords: () => Effect.die(defect) });
    const exit = await Effect.runPromiseExit(catalog.refresh());
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
  });

  it('never lets an older connection listing that finishes late put back a binding that a newer refresh made unavailable', async () => {
    const world = newWorld([]);
    const firstListing = Effect.runSync(Deferred.make<ConnectionListing>());
    let listings = 0;
    const catalog = catalogFor(world, {
      listConnectionRecords: () =>
        Effect.suspend(() => {
          listings += 1;
          return listings === 1
            ? Deferred.await(firstListing)
            : Effect.succeed({
                readable: [record({ state: 'blocked', version: 2 })],
                unreadable: [],
              });
        }),
    });

    const older = Effect.runFork(catalog.refresh());
    await Effect.runPromise(Effect.yieldNow);
    const newer = Effect.runFork(catalog.refresh());
    await Effect.runPromise(Effect.yieldNow);
    await Effect.runPromise(
      Deferred.succeed(firstListing, { readable: [record({ state: 'active' })], unreadable: [] }),
    );
    await Effect.runPromise(Fiber.join(older));
    await Effect.runPromise(Fiber.join(newer));

    expect(listings).toBe(2);
    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt')).toEqual({
      kind: 'unavailable',
      blocker: 'BINDING_UNAVAILABLE',
    });
  });

  it('treats a connection whose binding cannot be built as unavailable, tries the build once per record version, and logs one warning naming the connection for each failed version', async () => {
    const world = newWorld([record({ portfolioUuid: '0C6a3b1e-5d2f-4a7b-9c8e-1f2a3b4c5d6e' })]);
    const catalog = catalogFor(world);

    await capturingWarnings(
      world,
      Effect.forEach([1, 2, 3, 4, 5], () => catalog.refresh(), { discard: true }),
    );

    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt')).toEqual({
      kind: 'unavailable',
      blocker: 'BINDING_UNAVAILABLE',
    });
    expect(world.clientBuilds).toBe(1);
    expect(world.warnings).toHaveLength(1);
    expect(world.warnings[0]).toContain('TypeError');
    expect(world.warnings[0]).toContain(liveConnectionId);

    world.listed = [record({ version: 2 })];
    await capturingWarnings(world, catalog.refresh());

    expect(world.clientBuilds).toBe(2);
    expect(world.warnings).toHaveLength(1);
    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt').kind).toBe(
      'port',
    );
  });
});

describe('connection execution port catalog over unreadable records', () => {
  it('leaves only a connection whose stored record cannot be read unavailable and logs one warning naming it across refreshes', async () => {
    const world = newWorld([record({})]);
    world.unreadable = [otherConnectionId];
    const catalog = catalogFor(world);

    await capturingWarnings(
      world,
      Effect.forEach([1, 2, 3], () => catalog.refresh(), { discard: true }),
    );

    expect(catalog.portFor(planOn(liveConnectionId, 'live_rail'), 'before_attempt').kind).toBe(
      'port',
    );
    expect(
      await Effect.runPromise(
        catalog.resolveBinding({ bindingId: otherConnectionId, workspaceId: 'default' }),
      ),
    ).toBeNull();
    expect(world.warnings).toHaveLength(1);
    expect(world.warnings[0]).toContain(otherConnectionId);
  });
});

const persistedConnections = async <A>(
  use: (input: {
    readonly seed: (connections: readonly ConnectionRecord[]) => Promise<void>;
    readonly corrupt: (connectionId: string) => Promise<void>;
    readonly source: ReturnType<typeof makeConnectionBindingSource>;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-connection-catalog-'));
  const databasePath = join(directory, 'product.sqlite');
  try {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
          if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
          const access: ConnectionsPersistenceAccess = {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          };
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const entry of CONNECTIONS_PERSISTENCE_DEFINITIONS) {
                access.execute(context, entry.createStatement);
              }
            }),
          );
          return yield* Effect.promise(() =>
            use({
              seed: (connections) =>
                Effect.runPromise(
                  resource.write((context) =>
                    Effect.sync(() => {
                      for (const connection of connections) {
                        const {
                          state: _state,
                          blockedReason: _blockedReason,
                          createdAt: _createdAt,
                          updatedAt: _updatedAt,
                          version: _version,
                          ...fresh
                        } = connection;
                        createConnection(context, {
                          access,
                          connection: fresh,
                          recordedAt,
                        });
                      }
                    }),
                  ),
                ),
              corrupt: (connectionId) =>
                Effect.runPromise(
                  resource.write((context) =>
                    Effect.sync(() => {
                      access.execute(
                        context,
                        'UPDATE stendar_connections_records SET permissions_observed_at = ? WHERE connection_id = ?',
                        ['not a timestamp', connectionId],
                      );
                    }),
                  ),
                ),
              source: makeConnectionBindingSource({ resource, access }),
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

describe('connection execution port catalog over the connections persistence', () => {
  it('in an ordinary lineage resolves a seeded live_rail connection and not a seeded verification_fixture connection', async () => {
    const fixtureConnectionId = `con_${'3'.repeat(32)}`;
    await persistedConnections(async ({ seed, source }) => {
      await seed([
        record({}),
        record({
          connectionId: fixtureConnectionId,
          rail: 'verification_fixture',
          portfolioUuid: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
        }),
      ]);
      const world = newWorld([]);
      const catalog = makeConnectionExecutionPortCatalog({
        staticBindings: new Map(),
        lineageRails: connectionLineageRails('ordinary'),
        listConnectionRecords: source.listConnectionRecords,
        clientFor: () => {
          world.clientBuilds += 1;
          return unusedClient;
        },
        nowMilliseconds: () => Effect.succeed(Date.parse(recordedAt)),
      });

      const live = await Effect.runPromise(
        catalog.resolveBinding({ bindingId: liveConnectionId, workspaceId: 'default' }),
      );
      const fixture = await Effect.runPromise(
        catalog.resolveBinding({ bindingId: fixtureConnectionId, workspaceId: 'default' }),
      );

      expect(live?.executionPosture).toBe('live_rail');
      expect(fixture).toBeNull();
      expect(world.clientBuilds).toBe(1);
    });
  });

  it('lists a stored connection record that no longer parses as unreadable and still lists the readable ones', async () => {
    await persistedConnections(async ({ seed, corrupt, source }) => {
      await seed([
        record({}),
        record({
          connectionId: otherConnectionId,
          portfolioUuid: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
        }),
      ]);
      await corrupt(otherConnectionId);

      const listing = await Effect.runPromise(source.listConnectionRecords());

      expect(listing.readable.map((connection) => connection.connectionId)).toEqual([
        liveConnectionId,
      ]);
      expect(listing.unreadable).toEqual([otherConnectionId]);
    });
  });
});

const recordingTransport = () => {
  const requests: ProviderHttpRequest[] = [];
  const transport: ProviderHttpTransport = {
    send: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            order: {
              order_id: request.path.split('/').at(-1),
              client_order_id: 'act_0123456789abcdef0123456789abcdef',
              product_id: 'BTC-USD',
              side: 'BUY',
              status: 'OPEN',
              filled_size: '0',
              average_filled_price: '0',
              total_fees: '0',
              order_configuration: { sor_limit_ioc: { base_size: '0.001', limit_price: '101' } },
            },
          }),
        };
      }),
  };
  return { requests, transport };
};

const signingCustody = (): ProtectedSecretHandleCustody => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const unexpected = () =>
    Effect.fail(new ResourceUnavailable({ resource: 'protected-secret-custody', cause: null }));
  return {
    importBearer: unexpected,
    importSigningKey: unexpected,
    signWithHandle: ({ payload }) =>
      Effect.sync(() => sign('sha256', payload, { key: privateKey, dsaEncoding: 'ieee-p1363' })),
    deleteHandle: unexpected,
    listHandles: unexpected,
  };
};

describe('Coinbase binding client for a connection', () => {
  it('reads a known Coinbase order at most once per reconciliation interval and sends nothing for a lookup inside the interval or after the clock steps back', async () => {
    const orderId = '11111111-2222-4333-8444-555555555555';
    const { requests, transport } = recordingTransport();
    let now = Date.parse(recordedAt);
    const client = coinbaseBindingClientFor({
      transportFor: () => transport,
      custody: signingCustody(),
      nowMilliseconds: () => Effect.sync(() => now),
    })(record({}));
    const lookup = () => Effect.runPromise(Effect.result(client.historicalOrder(orderId)));

    const first = await lookup();
    now += COINBASE_RECONCILIATION_MINIMUM_INTERVAL_MILLISECONDS - 1;
    const inside = await lookup();
    now += 1;
    const after = await lookup();
    now -= 5_000;
    const steppedBack = await lookup();

    expect(first._tag).toBe('Success');
    expect(inside._tag).toBe('Failure');
    expect(after._tag).toBe('Success');
    expect(steppedBack._tag).toBe('Failure');
    expect(requests.map((request) => request.path)).toEqual([
      `/api/v3/brokerage/orders/historical/${orderId}`,
      `/api/v3/brokerage/orders/historical/${orderId}`,
    ]);
    expect(requests.every((request) => request.headers.authorization?.startsWith('Bearer '))).toBe(
      true,
    );
  });
});

describe('connection owner lookup', () => {
  it('names the workspace of the connection that owns a binding only after a refresh has listed it, keeps that owner while the listing is stale, and names no owner for a static or unknown binding', async () => {
    const world = newWorld([
      record({ workspaceId: 'workspace-a' }),
      record({
        connectionId: otherConnectionId,
        workspaceId: 'workspace-b',
        rail: 'verification_fixture',
        state: 'blocked',
      }),
    ]);
    const catalog = catalogFor(world);
    expect(catalog.owningWorkspaceOf(liveConnectionId)).toBeNull();

    await Effect.runPromise(catalog.refresh());
    expect(catalog.owningWorkspaceOf(liveConnectionId)).toBe('workspace-a');
    expect(catalog.owningWorkspaceOf(otherConnectionId)).toBe('workspace-b');
    expect(catalog.owningWorkspaceOf(staticBindingId)).toBeNull();
    expect(catalog.owningWorkspaceOf(`con_${'9'.repeat(32)}`)).toBeNull();

    world.failNextListing = true;
    await capturingWarnings(world, catalog.refresh());
    expect(catalog.owningWorkspaceOf(liveConnectionId)).toBe('workspace-a');
  });
});
