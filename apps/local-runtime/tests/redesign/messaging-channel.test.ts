import {
  ownerGrant,
  recordFixtureOwnerWithMember,
} from '../../../../control/tests/support/owner-decision.js';
import {
  makeOperationDispatcher,
  type OperationRegistry,
} from '@stendar/control/contracts/assembly';
import { decideAsOwner } from '@stendar/control/identity/owner/assembly';
import {
  makeMessagingOperationComposition,
  makeRelayOperationRegistry,
} from '@stendar/control/authority/messaging/operations';
import { makePairedPhonePrograms } from '@stendar/control/coordination/paired-phone';
import { makeRelayLinks } from '../../src/composition/relay-links.js';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonLogs, type DaemonLogEntry } from './daemon-logs.js';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import type { AuditRecord } from '@stendar/control/audit';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
  OperationIdSchema,
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import { readTrustedTime, trustedWallClockMilliseconds } from '@stendar/control/lifecycle';
import { LIFECYCLE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  listUnfinishedRelaySecretEffects,
  RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
  MESSAGING_AUDIT_EVENTS,
  MESSAGING_PERSISTENCE_DEFINITIONS,
  changeMessagingDecisionSettings,
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  listUnfinishedMessagingSecretEffects,
  readTelegramChannel,
  recordMessagingDeliveryFailure,
  recordMessagingSecretEffectIntent,
} from '@stendar/control/authority/messaging/assembly';
import {
  RELAY_ENABLE_OPERATION,
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_CONFLICT_NEXT_STEP,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingDecisionSettingsSchema,
  MessagingReplaceRequestIdSchema,
  MessagingSecretEffectIdSchema,
  TelegramChatIdSchema,
  type MessagingChannelId,
  TelegramUserIdSchema,
  messagingStartCodeHash,
} from '@stendar/control/authority/messaging';
import {
  makeMessagingChannelPrograms,
  type MessagingChannelPrograms,
  type MessagingCoordinationAccess,
} from '@stendar/control/coordination/messaging-channel';
import {
  type MessagingCredentialCustody,
  monotonicEpoch,
  type ProtectedBearerReadPort,
  type ProviderHttpRequest,
  type ProviderHttpResponse,
  type ProviderHttpTransport,
  ProviderTransportNotSent,
  ProviderTransportUncertain,
  ResourceUnavailable,
  Secret,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  encryptedFileProtectedSecretCustody,
  installationCustodyScope,
} from '../../src/adapters/configured-protected-secret-custody.js';
import {
  relayCredentialCustody,
  messagingCredentialCustody,
  type ProtectedSecretCustodyAdapter,
} from '@stendar/control/resources/protected-secret-custody';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import {
  createRuntimeLogger,
  makeDoctorPartSources,
  productionDaemonProgram,
} from '../../src/composition/daemon.js';
import { observeLifecycleTime } from '../../src/composition/lifecycle-activation.js';
import {
  makeTelegramBotCheck,
  makeTelegramButtonClear,
  pollMessagingChannelsOnce,
} from '../../src/composition/messaging-delivery.js';
import {
  admissionDescriptorPair,
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  enrollmentAdmission,
  invokeOperation,
  invokeSecret,
  recordOf,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type DaemonEndpoints,
  type InProcessDaemon,
  custodyPassphrase,
  unlockedEnv,
} from './composition-harness.js';
import { M3_AGENT_SCOPES, agentClient, issueAgent, type Human } from './exchange-lifecycle-flow.js';
import { DOCTOR_SECRET_STEP_TEXT } from '@stendar/control/doctor';
import { matching } from '../../../../tests/matchers.js';
import { columnsOf } from '../../../../control/tests/support/stored-columns.js';

const waitForCustody = { timeout: 10_000 };

type CustodyCall = keyof MessagingCredentialCustody;

interface Installation {
  readonly databasePath: string;
  readonly secretFilePath: string;
}

interface TelegramUserFixture {
  readonly id: number;
  readonly firstName: string;
  readonly lastName?: string;
}

interface TelegramWorld {
  readonly acceptedTokens: Set<string>;
  webhookUrl: string;
  readonly updates: Record<string, unknown>[];
  nextUpdateId: number;
  nextMessageId: number;
  readonly requests: { readonly method: string; readonly body: unknown }[];
  readonly failingMethods: Set<string>;
  readonly unreachableTokens: Set<string>;
  pollConflict: boolean;
  onPoll?: () => void;
  onRequest?: (method: string, token: string) => Effect.Effect<void>;
}

interface Owner {
  readonly programs: MessagingChannelPrograms;
  readonly resource: SqliteProductDatabaseResource;
  readonly access: MessagingCoordinationAccess;
  readonly custody: ProtectedSecretCustodyAdapter;
  readonly transport: ProviderHttpTransport;
  readonly auditRecords: () => Promise<readonly AuditRecord[]>;
}

const directories: string[] = [];
const passphrase = 'messaging-channel-passphrase';
const human = humanId('human-1');
const otherHuman = humanId('human-2');
const botUserId = TelegramUserIdSchema.parse(7_000_001);
const botUsername = 'stendar_test_bot';
const botToken = `7000001:AAH${'q'.repeat(32)}`;
const otherToken = `7000001:AAH${'z'.repeat(32)}`;
const foreignBotUserId = 7_000_002;
const foreignBotToken = `7000002:AAH${'f'.repeat(32)}`;
const enrolledUser: TelegramUserFixture = { id: 4_200_001, firstName: 'Ada', lastName: 'Lovelace' };
const strangerUser: TelegramUserFixture = { id: 4_200_002, firstName: 'Mallory' };
const start = Date.UTC(2026, 9, 25, 12);
const tenMinutes = 600_000;
const channelsTable = 'stendar_authority_messaging_channels';
const pollPositionsTable = 'stendar_authority_messaging_poll_positions';
const secretEffectsTable = 'stendar_authority_messaging_secret_effects';

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const createInstallation = async (): Promise<Installation> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-messaging-channel-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return { databasePath, secretFilePath: join(directory, 'secrets.enc.json') };
};

const newTelegramWorld = (): TelegramWorld => ({
  acceptedTokens: new Set([botToken, otherToken, foreignBotToken]),
  webhookUrl: '',
  updates: [],
  nextUpdateId: 9_001,
  nextMessageId: 1,
  requests: [],
  failingMethods: new Set(),
  unreachableTokens: new Set(),
  pollConflict: false,
});

const jsonResponse = (status: number, body: unknown): ProviderHttpResponse => ({
  status,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const telegramTransport = (
  world: TelegramWorld,
  custody: ProtectedBearerReadPort,
  emptyPollDelayMilliseconds = 0,
): ProviderHttpTransport => ({
  send: (request: ProviderHttpRequest) =>
    Effect.gen(function* () {
      const method = request.path.replace(/^\//u, '');
      const body: unknown = typeof request.body === 'string' ? JSON.parse(request.body) : null;
      world.requests.push({ method, body });
      if (request.destination.kind !== 'telegram' || request.credential.kind !== 'opaque_bearer') {
        return yield* Effect.fail(
          new ProviderTransportNotSent({ reason: 'request_invalid', host: 'api.telegram.org' }),
        );
      }
      if (world.failingMethods.has(method)) {
        return yield* Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
        );
      }
      const entry = yield* custody
        .readBearer({ purpose: 'messaging-credential', handle: request.credential.handle })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderTransportNotSent({
                reason: 'credential_unavailable',
                host: 'api.telegram.org',
              }),
          ),
        );
      yield* world.onRequest?.(method, entry.value) ?? Effect.void;
      if (world.unreachableTokens.has(entry.value)) {
        return yield* Effect.fail(
          new ProviderTransportUncertain({ reason: 'timeout', host: 'api.telegram.org' }),
        );
      }
      if (entry.destination.kind !== 'telegram' || !world.acceptedTokens.has(entry.value)) {
        return jsonResponse(401, { ok: false, error_code: 401, description: 'Unauthorized' });
      }
      switch (method) {
        case 'getMe':
          return jsonResponse(200, {
            ok: true,
            result: {
              id: entry.value === foreignBotToken ? foreignBotUserId : botUserId,
              is_bot: true,
              first_name: 'Stendar test',
              username: entry.value === foreignBotToken ? 'another_test_bot' : botUsername,
            },
          });
        case 'getWebhookInfo':
          return jsonResponse(200, {
            ok: true,
            result: {
              url: world.webhookUrl,
              has_custom_certificate: false,
              pending_update_count: 0,
            },
          });
        case 'editMessageText':
          return jsonResponse(200, { ok: true, result: true });
        case 'getUpdates': {
          if (world.pollConflict) {
            return jsonResponse(409, {
              ok: false,
              error_code: 409,
              description: 'Conflict: terminated by other getUpdates request',
            });
          }
          const offset =
            typeof body === 'object' && body !== null && 'offset' in body ? Number(body.offset) : 0;
          const pending = world.updates.filter((update) => Number(update.update_id) >= offset);
          if (pending.length === 0 && emptyPollDelayMilliseconds > 0) {
            yield* Effect.sleep(emptyPollDelayMilliseconds);
          }
          world.onPoll?.();
          return jsonResponse(200, { ok: true, result: pending });
        }
        default:
          return jsonResponse(404, { ok: false, error_code: 404, description: 'Not Found' });
      }
    }),
});

const sendStart = (
  world: TelegramWorld,
  user: TelegramUserFixture,
  text: string,
  chat: { readonly id: number; readonly type: string } = { id: user.id, type: 'private' },
): void => {
  world.updates.push({
    update_id: world.nextUpdateId++,
    message: {
      message_id: world.nextMessageId++,
      from: {
        id: user.id,
        is_bot: false,
        first_name: user.firstName,
        ...(user.lastName === undefined ? {} : { last_name: user.lastName }),
      },
      chat: { ...chat, first_name: user.firstName },
      date: Math.floor(start / 1000),
      text,
    },
  });
};

const faultInjecting = (
  custody: MessagingCredentialCustody,
  failing: ReadonlySet<CustodyCall>,
  halting: ReadonlyMap<CustodyCall, Effect.Effect<never>>,
  entering: (call: CustodyCall) => Effect.Effect<void> = () => Effect.void,
): MessagingCredentialCustody => {
  const guarded = <A, E>(call: CustodyCall, operation: () => Effect.Effect<A, E>) =>
    Effect.andThen(
      entering(call),
      Effect.suspend(
        (): Effect.Effect<A, E | ResourceUnavailable> =>
          halting.get(call) ??
          (failing.has(call)
            ? Effect.fail(
                new ResourceUnavailable({
                  resource: 'protected-secret-custody',
                  cause: new Error('injected custody fault'),
                }),
              )
            : operation()),
      ),
    );
  return {
    importBearer: (input) => guarded('importBearer', () => custody.importBearer(input)),
    deleteHandle: (input) => guarded('deleteHandle', () => custody.deleteHandle(input)),
    listHandles: () => guarded('listHandles', () => custody.listHandles()),
  };
};

const clockAt = (readings: { wallClockMilliseconds: number }): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('messaging-channel-epoch')),
  monotonicNow: () => Effect.sync(() => readings.wallClockMilliseconds),
  wallClockNow: () => Effect.sync(() => readings.wallClockMilliseconds),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(null),
});

const withOwner = async <A>(
  installation: Installation,
  options: {
    readonly world?: TelegramWorld;
    readonly readings?: { wallClockMilliseconds: number };
    readonly failing?: ReadonlySet<CustodyCall>;
    readonly halting?: ReadonlyMap<CustodyCall, Effect.Effect<never>>;
    readonly entering?: (call: CustodyCall) => Effect.Effect<void>;
  },
  operation: (owner: Owner) => Promise<A>,
): Promise<A> => {
  const configured = encryptedFileProtectedSecretCustody({
    filePath: installation.secretFilePath,
    passphrase: Secret.fromText(passphrase),
    installationScope: 'installation-messaging-channel',
  });
  const world = options.world ?? newTelegramWorld();
  const readings = options.readings ?? { wallClockMilliseconds: start };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: installation.databasePath,
          busyTimeoutMs: 250,
        });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access: MessagingCoordinationAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...MESSAGING_PERSISTENCE_DEFINITIONS,
              ...RELAY_SETTINGS_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            recordFixtureOwnerWithMember(resource, context, 'human-1');
          }),
        );
        const transport = telegramTransport(world, configured.custody);
        const persistence = makeAuditPersistence({ resource, access });
        const programs = makeMessagingChannelPrograms({
          resource,
          access,
          clock: clockAt(readings),
          custody: faultInjecting(
            messagingCredentialCustody(configured.custody),
            options.failing ?? new Set(),
            options.halting ?? new Map(),
            options.entering,
          ),
          checkBot: makeTelegramBotCheck({ transport }),
          clearButtons: makeTelegramButtonClear({ transport }),
          sessions: {
            resource,
            spendDecisionChallenge: () => {
              throw new Error('connect never settles a decision challenge');
            },
          },
          runtimeInstanceId: 'runtime-messaging-channel',
        });
        return yield* Effect.promise(() =>
          operation({
            programs,
            resource,
            access,
            custody: configured.custody,
            transport,
            auditRecords: () =>
              Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 200 })),
          }),
        );
      }),
    ),
  );
};

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const recordingLogs = (logs: DaemonLogEntry[]) => daemonLogs(logs).layer;

const runRecordingLogs = async <A, E>(effect: Effect.Effect<A, E>) => {
  const logs: DaemonLogEntry[] = [];
  const result = await Effect.runPromise(effect.pipe(Effect.provide(recordingLogs(logs))));
  return { result, logs };
};

const runExitRecordingLogs = async <A, E>(effect: Effect.Effect<A, E>) => {
  const logs: DaemonLogEntry[] = [];
  const exit = await Effect.runPromiseExit(effect.pipe(Effect.provide(recordingLogs(logs))));
  return { exit, logs };
};

const expectNoSecretMaterialIn = (
  logs: readonly DaemonLogEntry[],
  secrets: { readonly handle: string; readonly token: string },
) => {
  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain(secrets.handle);
  expect(serialized).not.toContain(secrets.token);
  expect(serialized).not.toContain('injected');
};

const unfinishedEffects = (owner: Owner) =>
  read(owner, (context) => listUnfinishedMessagingSecretEffects(context, { access: owner.access }));

const read = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  run(owner.resource.read((context) => Effect.sync(() => operation(context))));

const write = <A>(owner: Owner, operation: (context: TransactionContext) => A): Promise<A> =>
  run(owner.resource.write((context) => Effect.sync(() => operation(context))));

const executeInOwnWrite = (owner: Owner, sql: string): Promise<void> =>
  run(
    owner.resource.write((context) =>
      Effect.sync(() => owner.resource.writeTransaction(context).execute(sql)),
    ),
  );

const failingInsertTrigger = (table: string): string =>
  `CREATE TRIGGER fail_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`;

const failingUpdateTrigger = (table: string): string =>
  `CREATE TRIGGER fail_update_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`;

const makeTrustedTimeUncertain = (owner: Owner): Promise<unknown> =>
  run(
    observeLifecycleTime({
      resource: owner.resource,
      access: owner.access,
      clock: {
        monotonicEpoch: () => Effect.succeed(monotonicEpoch('an-earlier-process-epoch')),
        monotonicNow: () => Effect.succeed(start),
        wallClockNow: () => Effect.succeed(start),
      },
    }),
  );

const listedHandles = (owner: Owner) =>
  run(owner.custody.listHandles({ purpose: 'messaging-credential' }));

const productText = (owner: Owner): Promise<string> =>
  read(owner, (context) => {
    const tables = columnsOf(
      owner.access.queryRows(context, "SELECT name FROM sqlite_master WHERE type = 'table'"),
    ).map((row) => String(row.name));
    return JSON.stringify(
      tables.map((table) => columnsOf(owner.access.queryRows(context, `SELECT * FROM "${table}"`))),
    );
  });

const connected = async (owner: Owner, token = botToken) => {
  const result = await run(
    owner.programs.connect({
      grant: ownerGrant('human-1', 'fixture.grant'),
      humanId: human,
      botToken: token,
    }),
  );
  if (result.kind !== 'started') throw new Error(`expected a started connect, got ${result.kind}`);
  return result;
};

const pollOnce = (owner: Owner) =>
  run(
    pollMessagingChannelsOnce({
      programs: owner.programs,
      deliveries: { recordEdited: () => Effect.die(new Error('connect polls decide nothing')) },
      transport: owner.transport,
    }),
  );

const channelsOf = (owner: Owner, of = human) => run(owner.programs.read({ humanId: of }));

const eventTypes = async (owner: Owner) =>
  (await owner.auditRecords()).map((record) => record.eventType);

describe('messaging channel connect', () => {
  it('holds an accepted bot token in custody under the messaging credential purpose bound to telegram and starts an awaiting_start channel whose start code is stored only as a hash', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const result = await connected(owner);
      expect(result).toMatchObject({
        botUsername,
        startCodeExpiresAt: new Date(start + tenMinutes).toISOString(),
      });
      expect(result.startCode).toMatch(/^[A-Za-z0-9_-]{22}$/u);
      expect(await channelsOf(owner)).toEqual([
        {
          channelId: result.channelId,
          channelKind: 'telegram',
          state: 'awaiting_start',
          version: result.version,
          lastSuccessfulPollAt: null,
          decisionSettings: null,
          pendingAccount: null,
        },
      ]);
      const handles = await listedHandles(owner);
      expect(handles).toHaveLength(1);
      expect(handles[0]).toMatch(/^mcr_[0-9a-f]{32}$/u);
      expect(
        await run(
          owner.custody.readBearer({ purpose: 'messaging-credential', handle: handles[0] ?? '' }),
        ),
      ).toEqual({ kind: 'opaque_bearer', value: botToken, destination: { kind: 'telegram' } });
      const stored = await productText(owner);
      expect(stored).not.toContain(botToken);
      expect(stored).not.toContain(result.startCode);
      expect(stored).toContain(messagingStartCodeHash(result.startCode));
      expect(await eventTypes(owner)).toEqual([
        MESSAGING_AUDIT_EVENTS.secretEffectIntended,
        MESSAGING_AUDIT_EVENTS.connectStarted,
      ]);
    });
  });

  it.each([
    {
      reason: 'getMe rejects the token',
      prepare: (world: TelegramWorld) => world.acceptedTokens.clear(),
      expected: 'token_rejected',
    },
    {
      reason: 'getWebhookInfo reports a webhook',
      prepare: (world: TelegramWorld) => {
        world.webhookUrl = 'https://hooks.example/bot';
      },
      expected: 'webhook_set',
    },
    {
      reason: 'Telegram cannot be reached',
      prepare: (world: TelegramWorld) => {
        world.failingMethods.add('getMe');
      },
      expected: 'telegram_unavailable',
    },
  ])(
    'refuses when $reason, leaves no channel and no custody handle, and finishes its secret-effect record',
    async ({ prepare, expected }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      prepare(world);
      await withOwner(installation, { world }, async (owner) => {
        expect(
          await run(
            owner.programs.connect({
              grant: ownerGrant('human-1', 'fixture.grant'),
              humanId: human,
              botToken,
            }),
          ),
        ).toEqual({
          kind: expected,
        });
        expect(await channelsOf(owner)).toEqual([]);
        expect(await listedHandles(owner)).toEqual([]);
        expect(
          await read(owner, (context) =>
            listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
          ),
        ).toEqual([]);
        expect(await productText(owner)).not.toContain(botToken);
        expect(await eventTypes(owner)).toEqual([
          MESSAGING_AUDIT_EVENTS.secretEffectIntended,
          MESSAGING_AUDIT_EVENTS.secretEffectAbandoned,
          MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
        ]);
      });
    },
  );

  it('refuses with custody_unavailable when custody cannot import the token and leaves no channel and no unfinished record', async () => {
    const installation = await createInstallation();
    await withOwner(installation, { failing: new Set(['importBearer']) }, async (owner) => {
      expect(
        await run(
          owner.programs.connect({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            botToken,
          }),
        ),
      ).toEqual({
        kind: 'custody_unavailable',
      });
      expect(await channelsOf(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(
        await read(owner, (context) =>
          listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
        ),
      ).toEqual([]);
    });
  });

  it('lets a custody defect during the token import propagate instead of answering custody_unavailable', async () => {
    const installation = await createInstallation();
    const defect = new Error('custody defect during import');
    await withOwner(
      installation,
      { halting: new Map([['importBearer', Effect.die(defect)]]) },
      async (owner) => {
        const exit = await Effect.runPromiseExit(
          owner.programs.connect({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            botToken,
          }),
        );
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      },
    );
  });

  it('leaves no record and no custody entry when the intent insert fails', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(owner, failingInsertTrigger(secretEffectsTable));
      const exit = await Effect.runPromiseExit(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await listedHandles(owner)).toEqual([]);
      expect(
        await read(owner, (context) =>
          columnsOf(owner.access.queryRows(context, `SELECT * FROM ${secretEffectsTable}`)),
        ),
      ).toEqual([]);
    });
  });

  it('deletes the imported token and finishes its record when the channel commit fails', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(owner, failingInsertTrigger(channelsTable));
      const exit = await Effect.runPromiseExit(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await listedHandles(owner)).toEqual([]);
      expect(
        await read(owner, (context) =>
          listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
        ),
      ).toEqual([]);
    });
  });

  it('recovers a crash between the custody import and the channel commit to no channel and no handle', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(owner, failingInsertTrigger(channelsTable));
      await executeInOwnWrite(owner, failingUpdateTrigger(secretEffectsTable));
      const exit = await Effect.runPromiseExit(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(await listedHandles(owner)).toHaveLength(1);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_${channelsTable}`);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${secretEffectsTable}`);
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await listedHandles(owner)).toEqual([]);
      expect(await channelsOf(owner)).toEqual([]);
      expect(
        await read(owner, (context) =>
          listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
        ),
      ).toEqual([]);
    });
  });

  it('leaves an abandoned record for startup recovery when the handle deletion after a refusal fails, logs the failure at error level with only the channel, import, and error identifiers, and recovery deletes the handle', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    world.acceptedTokens.clear();
    await withOwner(installation, { world, failing: new Set(['deleteHandle']) }, async (owner) => {
      const { result, logs } = await runRecordingLogs(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      expect(result).toEqual({ kind: 'token_rejected' });
      expect(await listedHandles(owner)).toHaveLength(1);
      const unfinished = await unfinishedEffects(owner);
      expect(unfinished.map((record) => [record.kind, record.state])).toEqual([
        ['import', 'abandoned'],
      ]);
      const [abandoned] = unfinished;
      expect(logs).toEqual([
        {
          level: 'error',
          message: 'messaging channel connect handle removal failed',
          context: {
            channelId: abandoned?.channelId,
            secretEffectId: abandoned?.secretEffectId,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoSecretMaterialIn(logs, {
        handle: String(abandoned?.credentialHandle),
        token: botToken,
      });
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('refuses with clock_uncertain while trusted time is uncertain, because the start code window needs it, and leaves no channel and no handle', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await makeTrustedTimeUncertain(owner);
      expect(
        await run(
          owner.programs.connect({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            botToken,
          }),
        ),
      ).toEqual({
        kind: 'clock_uncertain',
      });
      expect(await channelsOf(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(
        await read(owner, (context) =>
          listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
        ),
      ).toEqual([]);
    });
  });

  it('keeps at most one telegram channel per human outside disconnected: connect refuses while a channel is active', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const first = await connected(owner);
      sendStart(world, enrolledUser, `/start ${first.startCode}`);
      await pollOnce(owner);
      await run(
        owner.programs.confirm({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          channelId: first.channelId,
          platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
        }),
      );
      expect(
        await run(
          owner.programs.connect({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            botToken: otherToken,
          }),
        ),
      ).toEqual({
        kind: 'channel_exists',
      });
      expect(await listedHandles(owner)).toHaveLength(1);
      expect((await channelsOf(owner)).map((channel) => channel.state)).toEqual(['active']);
    });
  });

  it('ends an earlier pending connect of the same human as cancel does when the human connects again, deleting the earlier token', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const first = await connected(owner);
      const [firstHandle] = await listedHandles(owner);
      const second = await connected(owner, otherToken);
      expect((await channelsOf(owner)).map((channel) => channel.channelId)).toEqual([
        second.channelId,
      ]);
      const handles = await listedHandles(owner);
      expect(handles).toHaveLength(1);
      expect(handles).not.toContain(firstHandle);
      const earlier = await read(owner, (context) =>
        readTelegramChannel(context, { access: owner.access, channelId: first.channelId }),
      );
      expect(earlier?.status).toEqual({ state: 'disconnected', end: { kind: 'cancelled' } });
      expect(await eventTypes(owner)).toContain(MESSAGING_AUDIT_EVENTS.cancelled);
    });
  });

  it('still starts the new connect when deleting the earlier pending token fails, logs the failure at error level with only the earlier channel, its deletion, and error identifiers, and recovery deletes the earlier token', async () => {
    const installation = await createInstallation();
    let firstHandle = '';
    await withOwner(installation, { failing: new Set(['deleteHandle']) }, async (owner) => {
      const first = await connected(owner);
      [firstHandle = ''] = await listedHandles(owner);
      const { result, logs } = await runRecordingLogs(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken: otherToken,
        }),
      );
      expect(result.kind).toBe('started');
      expect(await listedHandles(owner)).toHaveLength(2);
      const [deletion] = await unfinishedEffects(owner);
      expect(deletion).toMatchObject({
        kind: 'delete',
        state: 'intended',
        channelId: first.channelId,
      });
      expect(logs).toEqual([
        {
          level: 'error',
          message: 'messaging channel connect handle removal failed',
          context: {
            channelId: first.channelId,
            secretEffectId: deletion?.secretEffectId,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoSecretMaterialIn(logs, { handle: firstHandle, token: botToken });
      expectNoSecretMaterialIn(logs, { handle: firstHandle, token: otherToken });
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      const handles = await listedHandles(owner);
      expect(handles).toHaveLength(1);
      expect(handles).not.toContain(firstHandle);
    });
  });

  it('keeps each human to their own channel: another human connecting does not end the first human pending connect', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const first = await connected(owner);
      const second = await run(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: otherHuman,
          botToken: otherToken,
        }),
      );
      expect(second.kind).toBe('started');
      expect((await channelsOf(owner)).map((channel) => channel.channelId)).toEqual([
        first.channelId,
      ]);
      expect(await listedHandles(owner)).toHaveLength(2);
    });
  });
});

describe('messaging start code', () => {
  it('moves the channel to awaiting_confirmation with the sender name and ID when the code arrives in a private chat within ten minutes, and accepts it only once', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const readings = { wallClockMilliseconds: start };
    await withOwner(installation, { world, readings }, async (owner) => {
      const started = await connected(owner);
      readings.wallClockMilliseconds = start + tenMinutes - 1;
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      sendStart(world, strangerUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({
          channelId: started.channelId,
          state: 'awaiting_confirmation',
          version: started.version + 1,
          pendingAccount: { platformUserId: enrolledUser.id, displayName: 'Ada Lovelace' },
        }),
      ]);
      expect(await productText(owner)).not.toContain(started.startCode);
    });
  });

  it('ignores the code after ten minutes', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const readings = { wallClockMilliseconds: start };
    await withOwner(installation, { world, readings }, async (owner) => {
      const started = await connected(owner);
      readings.wallClockMilliseconds = start + tenMinutes;
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', version: started.version }),
      ]);
    });
  });

  it.each([
    {
      case: "a stranger's wrong code",
      send: (world: TelegramWorld) => sendStart(world, strangerUser, `/start ${'W'.repeat(22)}`),
    },
    {
      case: 'the right code sent in a group chat',
      send: (world: TelegramWorld, code: string) =>
        sendStart(world, enrolledUser, `/start ${code}`, { id: -100_123, type: 'group' }),
    },
    {
      case: 'the right code from a sender that is not the private chat',
      send: (world: TelegramWorld, code: string) =>
        sendStart(world, strangerUser, `/start ${code}`, { id: enrolledUser.id, type: 'private' }),
    },
  ])('changes nothing and sends no reply for $case', async ({ send }) => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      const storedChannel = () =>
        read(owner, (context) =>
          readTelegramChannel(context, { access: owner.access, channelId: started.channelId }),
        );
      const before = await storedChannel();
      send(world, started.startCode);
      await pollOnce(owner);
      expect(await storedChannel()).toEqual(before);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', version: started.version }),
      ]);
      expect(
        world.requests
          .map((request) => request.method)
          .filter((method) => !['getMe', 'getWebhookInfo', 'getUpdates'].includes(method)),
      ).toEqual([]);
    });
  });

  it('skips a start code whose sender name the channel cannot store and commits the rest of the batch, so the next update still claims the code, the poll position moves past both, and the skip is audited once', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      sendStart(
        world,
        { id: strangerUser.id, firstName: 'M'.repeat(257) },
        `/start ${started.startCode}`,
      );
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({
          state: 'awaiting_confirmation',
          pendingAccount: { platformUserId: enrolledUser.id, displayName: 'Ada Lovelace' },
        }),
      ]);
      await pollOnce(owner);
      expect(world.requests.at(-1)).toMatchObject({
        method: 'getUpdates',
        body: { offset: 9_003 },
      });
      expect(
        (await eventTypes(owner)).filter(
          (eventType) => eventType === MESSAGING_AUDIT_EVENTS.startCodeSkipped,
        ),
      ).toHaveLength(1);
    });
  });

  it('writes a skipped start code audit record naming the channel and the unparseable account reason for an empty sender name, and leaves the channel awaiting its start code', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const started = await connected(owner);
      expect(
        await run(
          owner.programs.commitPollBatch({
            channelId: started.channelId,
            lastUpdateId: null,
            startCodes: [
              {
                code: started.startCode,
                account: {
                  platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
                  chatId: TelegramChatIdSchema.parse(enrolledUser.id),
                  displayName: '',
                },
              },
            ],
            taps: [],
          }),
        ),
      ).toEqual({ kind: 'committed', claimed: 0, taps: [] });
      expect(
        (await owner.auditRecords()).filter(
          (record) => record.eventType === MESSAGING_AUDIT_EVENTS.startCodeSkipped,
        ),
      ).toEqual([
        matching.objectContaining({
          actorId: null,
          evidence: matching.objectContaining({
            channelId: started.channelId,
            channelKind: 'telegram',
            reason: 'account_unparseable',
          }),
        }),
      ]);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', version: started.version }),
      ]);
    });
  });

  it('stops polling a channel whose start code has expired and keeps polling a channel whose code is still valid', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const readings = { wallClockMilliseconds: start };
    await withOwner(installation, { world, readings }, async (owner) => {
      await connected(owner);
      readings.wallClockMilliseconds = start + tenMinutes / 2;
      const live = await run(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: otherHuman,
          botToken: otherToken,
        }),
      );
      if (live.kind !== 'started') throw new Error(`expected a started connect, got ${live.kind}`);
      readings.wallClockMilliseconds = start + tenMinutes;
      sendStart(world, strangerUser, `/start ${live.startCode}`);
      const before = world.requests.length;
      await pollOnce(owner);
      expect(world.requests.slice(before).map((request) => request.method)).toEqual(['getUpdates']);
      expect(await channelsOf(owner, otherHuman)).toEqual([
        matching.objectContaining({ state: 'awaiting_confirmation' }),
      ]);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', lastSuccessfulPollAt: null }),
      ]);
    });
  });

  it('advances the poll position only after the batch commits, so a failed commit sees the same update again', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await executeInOwnWrite(owner, failingUpdateTrigger(channelsTable));
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', lastSuccessfulPollAt: null }),
      ]);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${channelsTable}`);
      await pollOnce(owner);
      const polls = world.requests.filter((request) => request.method === 'getUpdates');
      expect(polls.map((request) => request.body)).toEqual([
        matching.not.objectContaining({ offset: matching.anything() }),
        matching.not.objectContaining({ offset: matching.anything() }),
      ]);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_confirmation' }),
      ]);
      await pollOnce(owner);
      expect(world.requests.at(-1)).toMatchObject({
        method: 'getUpdates',
        body: { offset: 9_002, timeout: 30, allowed_updates: ['message', 'callback_query'] },
      });
    });
  });

  it('accepts no start code and leaves the poll position unchanged while trusted time is uncertain', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      await makeTrustedTimeUncertain(owner);
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', lastSuccessfulPollAt: null }),
      ]);
    });
  });

  it('records the time of the last successful poll and not of a failed one', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const readings = { wallClockMilliseconds: start };
    await withOwner(installation, { world, readings }, async (owner) => {
      await connected(owner);
      readings.wallClockMilliseconds = start + 5_000;
      await pollOnce(owner);
      readings.wallClockMilliseconds = start + 9_000;
      world.failingMethods.add('getUpdates');
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ lastSuccessfulPollAt: new Date(start + 5_000).toISOString() }),
      ]);
    });
  });

  it('leaves the poll position unchanged when the poll-position write fails', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await executeInOwnWrite(owner, failingInsertTrigger(pollPositionsTable));
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_start', lastSuccessfulPollAt: null }),
      ]);
    });
  });
});

describe('messaging channel confirmation and cancel', () => {
  const awaitingConfirmation = async (owner: Owner, world: TelegramWorld) => {
    const started = await connected(owner);
    sendStart(world, enrolledUser, `/start ${started.startCode}`);
    await pollOnce(owner);
    return started;
  };

  it('activates the channel in mode notify when the human confirms the matching Telegram user ID', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await awaitingConfirmation(owner, world);
      expect(
        await run(
          owner.programs.confirm({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            channelId: started.channelId,
            platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
          }),
        ),
      ).toEqual({ kind: 'confirmed', channelId: started.channelId, version: started.version + 2 });
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({
          state: 'active',
          pendingAccount: null,
          decisionSettings: { kind: 'notify' },
        }),
      ]);
      const channel = await read(owner, (context) =>
        readTelegramChannel(context, { access: owner.access, channelId: started.channelId }),
      );
      expect(channel?.status).toEqual({
        state: 'active',
        account: {
          platformUserId: enrolledUser.id,
          chatId: enrolledUser.id,
          displayName: 'Ada Lovelace',
        },
        settings: { kind: 'notify' },
        conflict: { kind: 'none' },
      });
      expect(await eventTypes(owner)).toContain(MESSAGING_AUDIT_EVENTS.connected);
      const audit = JSON.stringify(await owner.auditRecords());
      expect(audit).not.toContain(String(enrolledUser.id));
      expect(audit).not.toContain(botToken);
    });
  });

  it('refuses a confirmation whose Telegram user ID does not match and keeps the channel awaiting confirmation', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await awaitingConfirmation(owner, world);
      expect(
        await run(
          owner.programs.confirm({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: human,
            channelId: started.channelId,
            platformUserId: TelegramUserIdSchema.parse(strangerUser.id),
          }),
        ),
      ).toEqual({ kind: 'account_mismatch' });
      expect(
        await run(
          owner.programs.confirm({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: otherHuman,
            channelId: started.channelId,
            platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
          }),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await channelsOf(owner)).toEqual([
        matching.objectContaining({ state: 'awaiting_confirmation' }),
      ]);
    });
  });

  it('cancels a pending connect, deletes its token from custody, and writes the cancelled audit record', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await awaitingConfirmation(owner, world);
      expect(
        await run(owner.programs.cancel({ humanId: human, channelId: started.channelId })),
      ).toEqual({ kind: 'cancelled', channelId: started.channelId, version: started.version + 2 });
      expect(await channelsOf(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(await eventTypes(owner)).toEqual(
        matching.arrayContaining([
          MESSAGING_AUDIT_EVENTS.cancelled,
          MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
        ]),
      );
      expect(
        await run(owner.programs.cancel({ humanId: human, channelId: started.channelId })),
      ).toEqual({ kind: 'not_pending' });
    });
  });

  it('refuses to cancel an active channel', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await awaitingConfirmation(owner, world);
      await run(
        owner.programs.confirm({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          channelId: started.channelId,
          platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
        }),
      );
      expect(
        await run(owner.programs.cancel({ humanId: human, channelId: started.channelId })),
      ).toEqual({ kind: 'not_pending' });
      expect(await listedHandles(owner)).toHaveLength(1);
    });
  });

  it('recovers a cancel whose custody deletion failed by deleting the handle at startup, after logging the failure at error level with only the channel, deletion, and error identifiers', async () => {
    const installation = await createInstallation();
    let channelId = '';
    await withOwner(installation, { failing: new Set(['deleteHandle']) }, async (owner) => {
      const started = await connected(owner);
      channelId = started.channelId;
      const { result, logs } = await runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      expect(result).toMatchObject({ kind: 'cancelled' });
      expect(await listedHandles(owner)).toHaveLength(1);
      const [deletion] = await unfinishedEffects(owner);
      expect(deletion).toMatchObject({ kind: 'delete', state: 'intended' });
      expect(logs).toEqual([
        {
          level: 'error',
          message: 'messaging channel cancel handle removal failed',
          context: {
            channelId: started.channelId,
            secretEffectId: deletion?.secretEffectId,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoSecretMaterialIn(logs, {
        handle: String(deletion?.credentialHandle),
        token: botToken,
      });
    });
    await withOwner(installation, {}, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await listedHandles(owner)).toEqual([]);
      const channel = await read(owner, (context) =>
        readTelegramChannel(context, {
          access: owner.access,
          channelId: MessagingChannelIdSchema.parse(channelId),
        }),
      );
      expect(channel?.status).toEqual({ state: 'disconnected', end: { kind: 'cancelled' } });
    });
  }, 120_000);

  it('still cancels when a storage fault stops the removal commit after custody deleted the handle, logs the failure at warning level with only the channel, deletion, and error identifiers, and startup recovery marks the deletion removed', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const started = await connected(owner);
      const [handle] = await listedHandles(owner);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      const { result, logs } = await runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      expect(result).toMatchObject({ kind: 'cancelled' });
      expect(await listedHandles(owner)).toEqual([]);
      const [deletion] = await unfinishedEffects(owner);
      expect(deletion).toMatchObject({ kind: 'delete', state: 'intended' });
      expect(logs).toEqual([
        {
          level: 'warn',
          message: 'messaging channel cancel handle removal failed',
          context: {
            channelId: started.channelId,
            secretEffectId: deletion?.secretEffectId,
            error: 'StorageTransactionError',
          },
        },
      ]);
      expectNoSecretMaterialIn(logs, { handle: String(handle), token: botToken });
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });
});

const injectedDefect = new Error('injected custody defect');

describe('messaging channel cancel when the handle removal halts after the cancel commits', () => {
  it.each([
    {
      halt: 'a defect',
      effect: Effect.die(injectedDefect),
      proves: (cause: Cause.Cause<unknown>) => expect(Cause.squash(cause)).toBe(injectedDefect),
    },
    {
      halt: 'an interrupt',
      effect: Effect.interrupt,
      proves: (cause: Cause.Cause<unknown>) => expect(Cause.hasInterruptsOnly(cause)).toBe(true),
    },
  ])(
    'propagates $halt in the handle removal without logging it and keeps the cancelled channel and its deletion intent for startup recovery',
    async ({ effect, proves }) => {
      const installation = await createInstallation();
      await withOwner(
        installation,
        { halting: new Map([['deleteHandle', effect]]) },
        async (owner) => {
          const started = await connected(owner);
          const { exit, logs } = await runExitRecordingLogs(
            owner.programs.cancel({ humanId: human, channelId: started.channelId }),
          );
          if (!Exit.isFailure(exit)) throw new Error('expected the removal halt to propagate');
          proves(exit.cause);
          expect(logs).toEqual([]);
          const channel = await read(owner, (context) =>
            readTelegramChannel(context, { access: owner.access, channelId: started.channelId }),
          );
          expect(channel?.status).toEqual({ state: 'disconnected', end: { kind: 'cancelled' } });
          expect(
            (await unfinishedEffects(owner)).map((record) => [record.kind, record.state]),
          ).toEqual([['delete', 'intended']]);
          expect(await listedHandles(owner)).toHaveLength(1);
        },
      );
    },
  );
});

describe('the messaging runtime sweep of removable secret effects', () => {
  it('removes the token of a cancel whose custody deletion failed without a restart, marking the deletion removed with one removal record and no recovery record, and logs nothing', async () => {
    const installation = await createInstallation();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { failing }, async (owner) => {
      const started = await connected(owner);
      await runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      const [deletion] = await unfinishedEffects(owner);
      expect(deletion).toMatchObject({ kind: 'delete', state: 'intended' });
      failing.delete('deleteHandle');
      const auditBefore = (await owner.auditRecords()).length;

      const { logs } = await runRecordingLogs(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect((await owner.auditRecords()).slice(auditBefore)).toEqual([
        matching.objectContaining({
          eventType: MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
          actorId: null,
          evidence: matching.objectContaining({
            secretEffectId: deletion?.secretEffectId,
            kind: 'delete',
            state: 'removed',
          }),
        }),
      ]);
      expect(logs).toEqual([]);
    });
  });

  it('removes the token of a connect import that a refusal abandoned when its custody deletion failed, marking the import removed with one removal record', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    world.acceptedTokens.clear();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { world, failing }, async (owner) => {
      await runRecordingLogs(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      const [abandoned] = await unfinishedEffects(owner);
      expect(abandoned).toMatchObject({ kind: 'import', state: 'abandoned' });
      failing.delete('deleteHandle');
      const auditBefore = (await owner.auditRecords()).length;

      const { logs } = await runRecordingLogs(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect((await owner.auditRecords()).slice(auditBefore)).toEqual([
        matching.objectContaining({
          eventType: MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
          evidence: matching.objectContaining({
            secretEffectId: abandoned?.secretEffectId,
            kind: 'import',
            state: 'removed',
          }),
        }),
      ]);
      expect(logs).toEqual([]);
    });
  });

  it('leaves the deletion intended and the token in custody while custody stays unavailable, logging the sweep failure at error level with only the channel, deletion, and error identifiers, and removes the token at the next sweep once custody recovers', async () => {
    const installation = await createInstallation();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { failing }, async (owner) => {
      const started = await connected(owner);
      await runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      const [deletion] = await unfinishedEffects(owner);

      const { logs } = await runRecordingLogs(owner.programs.retryRemovals());

      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['delete', 'intended']],
      );
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(logs).toEqual([
        {
          level: 'error',
          message: 'messaging channel secret effect sweep removal failed',
          context: {
            channelId: started.channelId,
            secretEffectId: deletion?.secretEffectId,
            error: 'ResourceUnavailable',
          },
        },
      ]);
      expectNoSecretMaterialIn(logs, {
        handle: String(deletion?.credentialHandle),
        token: botToken,
      });

      failing.delete('deleteHandle');
      await run(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });

  it('never deletes a token still referenced by a messaging channel that is not disconnected, even when a deletion record names it', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const started = await connected(owner);
      const [handle] = await listedHandles(owner);
      await write(owner, (context) =>
        recordMessagingSecretEffectIntent(context, {
          access: owner.access,
          secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${'9'.repeat(32)}`),
          kind: 'delete',
          credentialHandle: MessagingCredentialHandleSchema.parse(handle),
          channelId: MessagingChannelIdSchema.parse(started.channelId),
          recordedAt: new Date(start).toISOString(),
        }),
      );

      const { logs } = await runRecordingLogs(owner.programs.retryRemovals());

      expect(await listedHandles(owner)).toEqual([handle]);
      expect(
        (await unfinishedEffects(owner)).map((record) => [record.kind, record.state]),
      ).toContainEqual(['delete', 'intended']);
      expect(logs).toEqual([]);
      expect((await channelsOf(owner)).map((channel) => channel.channelId)).toEqual([
        started.channelId,
      ]);
    });
  });

  it('keeps the deletion intended when a storage fault stops the sweep commit after custody deleted the token, logging the failure at warning level with only the channel, deletion, and error identifiers, and marks it removed at the next sweep', async () => {
    const installation = await createInstallation();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { failing }, async (owner) => {
      const started = await connected(owner);
      await runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      const [deletion] = await unfinishedEffects(owner);
      failing.delete('deleteHandle');
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );

      const { logs } = await runRecordingLogs(owner.programs.retryRemovals());

      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['delete', 'intended']],
      );
      expect(await listedHandles(owner)).toEqual([]);
      expect(logs).toEqual([
        {
          level: 'warn',
          message: 'messaging channel secret effect sweep removal failed',
          context: {
            channelId: started.channelId,
            secretEffectId: deletion?.secretEffectId,
            error: 'StorageTransactionError',
          },
        },
      ]);

      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      await run(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });

  it('leaves a connect import in flight alone while its token waits on the bot check, so the connect still starts its channel with the token in custody', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markGateReached = (): void => undefined;
    const gateReached = new Promise<void>((resolve) => {
      markGateReached = resolve;
    });
    world.onRequest = (method) =>
      method === 'getMe'
        ? Effect.sync(markGateReached).pipe(Effect.andThen(Effect.promise(() => gate)))
        : Effect.void;
    await withOwner(installation, { world }, async (owner) => {
      const connecting = run(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      const beforeRelease = await Promise.race([
        gateReached.then(() => ({ kind: 'waiting at the bot check' })),
        connecting.then(
          (result) => ({ kind: 'settled before the bot check', result }),
          (error: unknown) => ({ kind: 'failed before the bot check', error }),
        ),
      ]);
      expect(beforeRelease).toEqual({ kind: 'waiting at the bot check' });

      await run(owner.programs.retryRemovals());

      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['import', 'intended']],
      );
      expect(await listedHandles(owner)).toHaveLength(1);
      release();

      expect(await connecting).toMatchObject({ kind: 'started' });
      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toHaveLength(1);
    });
  });

  it('commits the removal once with one removal record when the sweep runs while the inline removal of the same cancel is still in custody, and logs nothing', async () => {
    const installation = await createInstallation();
    let deletes = 0;
    let gate: Promise<void> | null = null;
    let release = (): void => undefined;
    const entering = (call: CustodyCall) =>
      Effect.suspend(() => {
        if (call !== 'deleteHandle') return Effect.void;
        deletes += 1;
        const waiting = gate;
        return waiting === null ? Effect.void : Effect.promise(() => waiting);
      });
    await withOwner(installation, { entering }, async (owner) => {
      const started = await connected(owner);
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const cancelling = runRecordingLogs(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      await vi.waitFor(() => {
        expect(deletes).toBe(1);
      }, waitForCustody);
      const sweeping = runRecordingLogs(owner.programs.retryRemovals());
      await vi.waitFor(() => {
        expect(deletes).toBe(2);
      }, waitForCustody);
      release();

      const cancelled = await cancelling;
      const swept = await sweeping;

      expect(cancelled.result).toMatchObject({ kind: 'cancelled' });
      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
      expect(
        (await eventTypes(owner)).filter(
          (type) => type === MESSAGING_AUDIT_EVENTS.secretEffectRemoved,
        ),
      ).toHaveLength(1);
      expect([...cancelled.logs, ...swept.logs]).toEqual([]);
    });
  }, 120_000);

  it('removes the previous token that a replace left behind when its deletion failed and keeps the new token on the active channel', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { world, failing }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({ kind: 'replaced' });
      expect(await listedHandles(owner)).toHaveLength(2);
      failing.delete('deleteHandle');

      await run(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
      expect((await channelRecord(owner, channelId)).status.state).toBe('active');
    });
  });

  it('removes the token that a disconnect left behind when its deletion failed', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const failing = new Set<CustodyCall>(['deleteHandle']);
    await withOwner(installation, { world, failing }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await run(owner.programs.disconnect({ humanId: human, channelId }));
      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['delete', 'intended']],
      );
      failing.delete('deleteHandle');

      await run(owner.programs.retryRemovals());

      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual([]);
    });
  });
});

describe('messaging startup recovery', () => {
  it('lists only messaging credential handles, marks an intended import applied when a channel outside disconnected names its handle, and never deletes a handle without a record', async () => {
    const installation = await createInstallation();
    const referencedHandle = MessagingCredentialHandleSchema.parse(`mcr_${'1'.repeat(32)}`);
    const orphanHandle = `mcr_${'2'.repeat(32)}`;
    const providerHandle = `pcr_${'3'.repeat(32)}`;
    await withOwner(installation, {}, async (owner) => {
      for (const [purpose, handle] of [
        ['messaging-credential', referencedHandle],
        ['messaging-credential', orphanHandle],
        ['provider-credential', providerHandle],
      ] as const) {
        await run(
          owner.custody.importBearer({
            purpose,
            handle,
            value: botToken,
            destination:
              purpose === 'messaging-credential'
                ? { kind: 'telegram' }
                : {
                    kind: 'connector_rail',
                    connectorId: 'coinbase',
                    rail: 'live_rail',
                    slot: 'api_key',
                  },
          }),
        );
      }
      const channelId = MessagingChannelIdSchema.parse(`mch_${'4'.repeat(32)}`);
      const recordedAt = new Date(start).toISOString();
      await write(owner, (context) => {
        recordMessagingSecretEffectIntent(context, {
          access: owner.access,
          secretEffectId: MessagingSecretEffectIdSchema.parse(`mse_${'5'.repeat(32)}`),
          kind: 'import',
          credentialHandle: referencedHandle,
          channelId,
          recordedAt,
        });
        createMessagingChannel(context, {
          access: owner.access,
          channelId,
          humanId: human,
          bot: { botUserId, botUsername },
          credentialHandle: referencedHandle,
          startCodeHash: messagingStartCodeHash('A'.repeat(22)),
          startCodeExpiresAt: new Date(start + tenMinutes).toISOString(),
          recordedAt,
        });
      });
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 1,
        removed: 0,
        failed: 0,
      });
      expect([...(await listedHandles(owner))].sort()).toEqual(
        [referencedHandle, orphanHandle].sort(),
      );
      expect(await run(owner.custody.listHandles({ purpose: 'provider-credential' }))).toEqual([
        providerHandle,
      ]);
      expect(await eventTypes(owner)).toEqual([MESSAGING_AUDIT_EVENTS.secretEffectRecovered]);
    });
  });

  it('counts a recovery failure and keeps the record when custody cannot list handles', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      await executeInOwnWrite(owner, failingInsertTrigger(channelsTable));
      await executeInOwnWrite(owner, failingUpdateTrigger(secretEffectsTable));
      await Effect.runPromiseExit(
        owner.programs.connect({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          botToken,
        }),
      );
      await executeInOwnWrite(owner, `DROP TRIGGER fail_${channelsTable}`);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${secretEffectsTable}`);
    });
    await withOwner(installation, { failing: new Set(['listHandles']) }, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 0,
        failed: 1,
      });
      expect(
        await read(owner, (context) =>
          listUnfinishedMessagingSecretEffects(context, { access: owner.access }),
        ),
      ).toHaveLength(1);
    });
  });
});

const activeChannel = async (owner: Owner, world: TelegramWorld) => {
  const started = await connected(owner);
  sendStart(world, enrolledUser, `/start ${started.startCode}`);
  await pollOnce(owner);
  const confirmed = await run(
    owner.programs.confirm({
      grant: ownerGrant('human-1', 'fixture.grant'),
      humanId: human,
      channelId: started.channelId,
      platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
    }),
  );
  if (confirmed.kind !== 'confirmed') throw new Error(`expected a confirmed channel`);
  return { channelId: started.channelId, version: confirmed.version };
};

const channelRecord = async (owner: Owner, channelId: MessagingChannelId) => {
  const channel = await read(owner, (context) =>
    readTelegramChannel(context, { access: owner.access, channelId }),
  );
  if (channel === null) throw new Error('expected the channel record');
  return channel;
};

const tokenOfChannel = async (owner: Owner, channelId: MessagingChannelId): Promise<string> => {
  const channel = await channelRecord(owner, channelId);
  const entry = await run(
    owner.custody.readBearer({
      purpose: 'messaging-credential',
      handle: channel.credentialHandle,
    }),
  );
  return entry.value;
};

const channelById = (owner: Owner, channelId: MessagingChannelId, of = human) =>
  run(owner.programs.read({ humanId: of, channelId }));

const countOf = async (owner: Owner, eventType: string) =>
  (await eventTypes(owner)).filter((type) => type === eventType).length;

const replaceRequestId = (fill: string) =>
  MessagingReplaceRequestIdSchema.parse(`mrq_${fill.repeat(32)}`);

const replace = (
  owner: Owner,
  channelId: MessagingChannelId,
  token: string,
  requestId = replaceRequestId('a'),
) =>
  owner.programs.replaceCredential({
    grant: ownerGrant('human-1', 'fixture.grant'),
    humanId: human,
    channelId,
    botToken: token,
    replaceRequestId: requestId,
  });

describe('messaging channel read by channel ID', () => {
  it('reads the one channel that channelId names even after it ended, with the cancelled end that a cancel recorded, and reads nothing for a channel of another human', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const started = await connected(owner);
      const cancelled = await run(
        owner.programs.cancel({ humanId: human, channelId: started.channelId }),
      );
      expect(await channelsOf(owner)).toEqual([]);
      expect(await channelById(owner, started.channelId)).toEqual([
        {
          channelId: started.channelId,
          channelKind: 'telegram',
          state: 'disconnected',
          version: cancelled.kind === 'cancelled' ? cancelled.version : -1,
          lastSuccessfulPollAt: null,
          decisionSettings: null,
          pendingAccount: null,
          end: { kind: 'cancelled' },
        },
      ]);
      expect(await channelById(owner, started.channelId, otherHuman)).toEqual([]);
    });
  });

  it('reports no conflict on an active channel and no end, which only an ended channel carries', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      const [channel] = await channelsOf(owner);
      expect(channel).toMatchObject({ channelId, state: 'active', conflict: { kind: 'none' } });
      expect(channel).not.toHaveProperty('end');
    });
  });
});

const unusedLink = (): never => {
  throw new Error('a refused operation cannot open a relay link');
};

const dispatchCredentialWrite = async (
  owner: Owner,
  registry: OperationRegistry,
  operationId: string,
  input: unknown,
) => {
  const contract = registry.describe(operationId);
  if (!contract) throw new Error('missing credential operation');
  const dispatcher = makeOperationDispatcher({
    registry,
    grantAuthorization: (request) =>
      read(owner, (context) => decideAsOwner(context, { access: owner.access, ...request })),
    disclosureProfiles: Object.fromEntries(
      registry.snapshot.operations.map((entry) => {
        const definition = registry.resolve(entry.operationId);
        if (!definition) throw new Error('missing credential operation definition');
        return [definition.contract.access.disclosureProfile, (output: unknown) => output] as const;
      }),
    ),
  });
  const logs = daemonLogs();
  const result = await run(
    dispatcher
      .dispatch({
        principal: ownerGrant(human, operationId).principal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId,
          contractVersion: contract.contractVersion,
          inputDigest: contract.inputDigest,
          outputDigest: contract.outputDigest,
          contractDigest: contract.contractDigest,
        }),
        input,
        trace: TraceCorrelationSchema.parse({
          revision: 'trace-correlation.v1',
          kind: 'trace-correlation',
          traceId: 'trace-credential',
          requestId: 'request-credential',
        }),
      })
      .pipe(Effect.provide(logs.layer)),
  );
  return { result, diagnostics: logs.diagnostics, lines: logs.lines };
};

const withdrawAuthority = (owner: Owner) =>
  Effect.orDie(
    owner.resource.write((context) =>
      Effect.sync(() => {
        owner.access.execute(
          context,
          "UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = 'human-1'",
        );
      }),
    ),
  );

const expectWithdrawal = (
  outcome: Awaited<ReturnType<typeof dispatchCredentialWrite>>,
  operationId: string,
  clean: boolean,
  secret: string,
) => {
  if (clean) {
    expect(outcome.result).toMatchObject({
      kind: 'invocation-rejected',
      code: 'OPERATION_UNAVAILABLE',
      fieldIssues: [{ path: ['operation'], message: matching.stringContaining('authority-stale') }],
    });
    expect(outcome.diagnostics).toEqual([]);
  } else {
    expect(outcome.diagnostics).toMatchObject([{ operationId, phase: 'handler' }]);
    expect(outcome.result).toMatchObject({
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: outcome.diagnostics[0]?.diagnosticReference,
    });
  }
  expect(JSON.stringify(outcome)).not.toContain(secret);
  expect(JSON.stringify(outcome)).not.toMatch(/injected|[mr]cr_[0-9a-f]{32}/u);
};

describe('owner withdrawal after credential import', () => {
  it.each([
    ['connect', 'clean'],
    ['connect', 'abandonment'],
    ['connect', 'deletion'],
    ['connect', 'recording'],
    ['replace', 'clean'],
    ['replace', 'deletion'],
  ] as const)('reports the %s cleanup outcome for %s', waitForCustody, async (operation, fault) => {
    const world = newTelegramWorld();
    const failing = new Set<CustodyCall>();
    await withOwner(await createInstallation(), { world, failing }, async (owner) => {
      const active = operation === 'replace' ? await activeChannel(owner, world) : null;
      const before = await channelsOf(owner);
      const handles = await listedHandles(owner);
      if (fault === 'deletion') failing.add('deleteHandle');
      if (fault === 'abandonment' || fault === 'recording') {
        const state = fault === 'abandonment' ? 'abandoned' : 'removed';
        await executeInOwnWrite(
          owner,
          `CREATE TRIGGER fail_cleanup BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = '${state}' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
      }
      world.onRequest = (method) => (method === 'getMe' ? withdrawAuthority(owner) : Effect.void);
      const recoveryLogs: DaemonLogEntry[] = [];
      const record = Effect.provide(recordingLogs(recoveryLogs));
      const { registry } = makeMessagingOperationComposition(
        {
          ...owner.programs,
          connect: (input) => owner.programs.connect(input).pipe(record),
          replaceCredential: (input) => owner.programs.replaceCredential(input).pipe(record),
        },
        { decidingHumanOf: unusedLink },
      );
      const operationId =
        active === null
          ? MESSAGING_CHANNEL_CONNECT_OPERATION
          : MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION;
      const outcome = await dispatchCredentialWrite(
        owner,
        registry,
        operationId,
        active === null
          ? { botToken: otherToken }
          : {
              channelId: active.channelId,
              botToken: otherToken,
              replaceRequestId: replaceRequestId('a'),
            },
      );
      expectWithdrawal(outcome, operationId, fault === 'clean', otherToken);
      expect(await channelsOf(owner)).toEqual(before);
      if (active !== null) expect(await tokenOfChannel(owner, active.channelId)).toBe(botToken);
      if (fault === 'clean') {
        expect(recoveryLogs).toEqual([]);
      } else {
        const unfinished = await unfinishedEffects(owner);
        expect(unfinished).toMatchObject([
          { kind: 'import', state: fault === 'abandonment' ? 'intended' : 'abandoned' },
        ]);
        expect(recoveryLogs).toEqual([
          {
            level: fault === 'deletion' ? 'error' : 'warn',
            message:
              operation === 'connect'
                ? 'messaging channel connect handle removal failed'
                : 'messaging credential replace handle removal failed',
            context: {
              channelId: unfinished[0]?.channelId,
              secretEffectId: unfinished[0]?.secretEffectId,
              error: fault === 'deletion' ? 'ResourceUnavailable' : 'StorageTransactionError',
            },
          },
        ]);
        expectNoSecretMaterialIn(recoveryLogs, {
          handle: String(unfinished[0]?.credentialHandle),
          token: otherToken,
        });
        if (fault === 'recording') expect(await listedHandles(owner)).toEqual(handles);
        else expect(await listedHandles(owner)).toContain(unfinished[0]?.credentialHandle);
        failing.clear();
        await executeInOwnWrite(owner, 'DROP TRIGGER IF EXISTS fail_cleanup');
        expect(await run(owner.programs.recoverAtStartup())).toEqual({
          applied: 0,
          removed: 1,
          failed: 0,
        });
      }
      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await listedHandles(owner)).toEqual(handles);
    });
  });

  it.each(['clean', 'deletion'])(
    'reports the relay enable cleanup outcome for %s',
    waitForCustody,
    async (fault) => {
      await withOwner(await createInstallation(), {}, async (owner) => {
        const custody = relayCredentialCustody(owner.custody);
        let unavailable = fault === 'deletion';
        const phones = makePairedPhonePrograms({
          resource: owner.resource,
          access: owner.access,
          clock: clockAt({ wallClockMilliseconds: start }),
          custody: {
            ...custody,
            importBearer: (input) =>
              Effect.tap(custody.importBearer(input), () => withdrawAuthority(owner)),
            deleteHandle: (input) =>
              unavailable
                ? Effect.fail(
                    new ResourceUnavailable({
                      resource: 'protected-secret-custody',
                      cause: new Error('injected custody fault'),
                    }),
                  )
                : custody.deleteHandle(input),
          },
        });
        const recoveryLogs: DaemonLogEntry[] = [];
        const links = makeRelayLinks({
          programs: {
            ...phones,
            enableRelay: (input) =>
              phones.enableRelay(input).pipe(Effect.provide(recordingLogs(recoveryLogs))),
            beginPasskeyRegistration: unusedLink,
            registerPasskey: unusedLink,
            beginDecision: unusedLink,
            decide: unusedLink,
            stopFromPhone: unusedLink,
          },
          loadStaticKey: () => owner.custody.relayStaticKey(),
          loadPushServerKey: unusedLink,
          transport: { connect: unusedLink },
          now: () => start,
          monotonicNow: () => start,
          logWarning: unusedLink,
        });
        const registry = makeRelayOperationRegistry(links, { decidingHumanOf: unusedLink });
        const before = await run(phones.readRelaySettings());
        const admission = 'test-relay-admission';
        const outcome = await dispatchCredentialWrite(owner, registry, RELAY_ENABLE_OPERATION, {
          relay: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
          admission,
        });
        expectWithdrawal(outcome, RELAY_ENABLE_OPERATION, fault === 'clean', admission);
        expect(await run(phones.readRelaySettings())).toEqual(before);
        const pending = () =>
          read(owner, (context) =>
            listUnfinishedRelaySecretEffects(context, { access: owner.access }),
          );
        if (fault === 'clean') {
          expect(recoveryLogs).toEqual([]);
        } else {
          const unfinished = await pending();
          expect(unfinished).toMatchObject([{ kind: 'import', state: 'abandoned' }]);
          expect(recoveryLogs).toEqual([
            {
              level: 'error',
              message: 'relay credential removal failed; startup recovery will retry it',
              context: {
                secretEffectId: unfinished[0]?.secretEffectId,
                error: 'ResourceUnavailable',
              },
            },
          ]);
          expectNoSecretMaterialIn(recoveryLogs, {
            handle: String(unfinished[0]?.credentialHandle),
            token: admission,
          });
          expect(await run(custody.listHandles())).toEqual([unfinished[0]?.credentialHandle]);
          unavailable = false;
          expect(await run(phones.recoverAtStartup())).toEqual({
            applied: 0,
            removed: 1,
            failed: 0,
          });
        }
        expect(await pending()).toEqual([]);
        expect(await run(custody.listHandles())).toEqual([]);
      });
    },
  );
});

describe('messaging credential replace', () => {
  it('replaces the bot token of an active channel with another token for the same bot: the channel keeps its account and mode, custody holds only the new token, and one credential-replaced audit record is written', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId, version } = await activeChannel(owner, world);
      const [previousHandle] = await listedHandles(owner);
      const before = await channelRecord(owner, channelId);
      expect(await run(replace(owner, channelId, otherToken))).toEqual({
        kind: 'replaced',
        channelId,
        version: version + 1,
        previousTokenRevoked: false,
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
      const handles = await listedHandles(owner);
      expect(handles).toHaveLength(1);
      expect(handles).not.toContain(previousHandle);
      const after = await channelRecord(owner, channelId);
      expect(after.status).toEqual(before.status);
      expect(after.bot).toEqual(before.bot);
      expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.credentialReplaced)).toBe(1);
      expect(await unfinishedEffects(owner)).toEqual([]);
      const stored = await productText(owner);
      expect(stored).not.toContain(otherToken);
      expect(JSON.stringify(await owner.auditRecords())).not.toContain(otherToken);
    });
  });

  it('stores on the active channel the replace request ID of the last replace that committed, none after a connect, and keeps it through a refused replace or a recorded conflict', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      expect(await channelsOf(owner)).toMatchObject([
        { state: 'active', credentialReplaceRequestId: null },
      ]);
      const first = replaceRequestId('1');
      const second = replaceRequestId('2');
      expect(await run(replace(owner, channelId, otherToken, first))).toMatchObject({
        kind: 'replaced',
      });
      expect(await channelById(owner, channelId)).toMatchObject([
        { state: 'active', credentialReplaceRequestId: first },
      ]);
      expect(await run(replace(owner, channelId, botToken, second))).toMatchObject({
        kind: 'replaced',
      });
      expect(await run(replace(owner, channelId, foreignBotToken, replaceRequestId('3')))).toEqual({
        kind: 'bot_mismatch',
      });
      await run(owner.programs.recordConflict({ channelId, reason: 'webhook_set' }));
      expect(await channelById(owner, channelId)).toMatchObject([
        {
          state: 'active',
          conflict: { kind: 'detected' },
          credentialReplaceRequestId: second,
        },
      ]);
    });
  });

  it('reports the previous token revoked when Telegram rejects it after the replace, so there is nothing to warn about', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      world.acceptedTokens.delete(botToken);
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({
        kind: 'replaced',
        previousTokenRevoked: true,
      });
    });
  });

  it('reports the previous token not revoked when Telegram cannot be reached to check it, so the human is warned', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      world.unreachableTokens.add(botToken);
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({
        kind: 'replaced',
        previousTokenRevoked: false,
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
    });
  });

  it.each([
    {
      reason: 'the token belongs to another bot',
      token: foreignBotToken,
      prepare: (_world: TelegramWorld) => undefined,
      expected: 'bot_mismatch',
    },
    {
      reason: 'getMe rejects the token',
      token: otherToken,
      prepare: (world: TelegramWorld) => {
        world.acceptedTokens.delete(otherToken);
      },
      expected: 'token_rejected',
    },
    {
      reason: 'getWebhookInfo reports a webhook',
      token: otherToken,
      prepare: (world: TelegramWorld) => {
        world.webhookUrl = 'https://hooks.example/bot';
      },
      expected: 'webhook_set',
    },
    {
      reason: 'Telegram cannot be reached',
      token: otherToken,
      prepare: (world: TelegramWorld) => {
        world.failingMethods.add('getMe');
      },
      expected: 'telegram_unavailable',
    },
  ])(
    'refuses when $reason and keeps the channel with its previous token, removing the new one',
    async ({ token, prepare, expected }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      await withOwner(installation, { world }, async (owner) => {
        const { channelId } = await activeChannel(owner, world);
        prepare(world);
        expect(await run(replace(owner, channelId, token))).toEqual({ kind: expected });
        expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
        expect(await listedHandles(owner)).toHaveLength(1);
        expect(await unfinishedEffects(owner)).toEqual([]);
        expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.credentialReplaced)).toBe(0);
      });
    },
  );

  it('refuses a replace for a pending channel as not_active and for the channel of another human as unknown, and imports no token', async () => {
    const installation = await createInstallation();
    await withOwner(installation, {}, async (owner) => {
      const started = await connected(owner);
      expect(await run(replace(owner, started.channelId, otherToken))).toEqual({
        kind: 'not_active',
      });
      expect(
        await run(
          owner.programs.replaceCredential({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: otherHuman,
            channelId: started.channelId,
            botToken: otherToken,
            replaceRequestId: replaceRequestId('b'),
          }),
        ),
      ).toEqual({ kind: 'unknown' });
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });

  it('clears a recorded conflict after getMe and getWebhookInfo pass, even with the same token, and reports that Telegram still accepts it', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      world.pollConflict = true;
      await pollOnce(owner);
      expect((await channelsOf(owner))[0]).toMatchObject({ conflict: { kind: 'detected' } });
      world.pollConflict = false;
      expect(await run(replace(owner, channelId, botToken))).toMatchObject({
        kind: 'replaced',
        previousTokenRevoked: false,
      });
      expect((await channelsOf(owner))[0]).toHaveProperty('conflict', { kind: 'none' });
      expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.credentialReplaced)).toBe(1);
      expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
    });
  });

  it('keeps a conflict that was recorded while the replace was checking the new token, because that check did not see it', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      world.onRequest = (method, token) =>
        method === 'getWebhookInfo' && token === otherToken
          ? Effect.orDie(
              Effect.asVoid(owner.programs.recordConflict({ channelId, reason: 'second_poller' })),
            )
          : Effect.void;
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({
        kind: 'replaced',
      });
      expect((await channelsOf(owner))[0]).toMatchObject({
        conflict: { kind: 'detected', reason: 'second_poller' },
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
    });
  });

  it('keeps a conflict while getWebhookInfo still reports a webhook', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      world.pollConflict = true;
      world.webhookUrl = 'https://hooks.example/bot';
      await pollOnce(owner);
      expect(await run(replace(owner, channelId, otherToken))).toEqual({ kind: 'webhook_set' });
      expect((await channelsOf(owner))[0]).toMatchObject({
        conflict: { kind: 'detected', reason: 'webhook_set' },
      });
    });
  });
});

describe('messaging credential replace crash points', () => {
  it('keeps the channel with its previous token when the import intent cannot be recorded', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await executeInOwnWrite(owner, failingInsertTrigger(secretEffectsTable));
      expect(
        Exit.isFailure(await Effect.runPromiseExit(replace(owner, channelId, otherToken))),
      ).toBe(true);
      expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
      expect(await listedHandles(owner)).toHaveLength(1);
    });
  });

  it('keeps the channel with its previous token when custody cannot import the new token', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world }, async (owner) => {
      ({ channelId } = await activeChannel(owner, world));
    });
    await withOwner(installation, { world, failing: new Set(['importBearer']) }, async (owner) => {
      expect(await run(replace(owner, channelId, otherToken))).toEqual({
        kind: 'custody_unavailable',
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });

  it('lets a custody defect during the new token import propagate instead of answering custody_unavailable', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world }, async (owner) => {
      ({ channelId } = await activeChannel(owner, world));
    });
    const defect = new Error('custody defect during replace');
    await withOwner(
      installation,
      { world, halting: new Map([['importBearer', Effect.die(defect)]]) },
      async (owner) => {
        const exit = await Effect.runPromiseExit(replace(owner, channelId, otherToken));
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(defect);
      },
    );
  });

  it('recovers a crash between importing the new token and the channel commit to the channel with its previous token and no other handle', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world }, async (owner) => {
      ({ channelId } = await activeChannel(owner, world));
      await executeInOwnWrite(owner, failingUpdateTrigger(channelsTable));
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_abandon BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state <> 'intended' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(
        Exit.isFailure(await Effect.runPromiseExit(replace(owner, channelId, otherToken))),
      ).toBe(true);
      expect(await listedHandles(owner)).toHaveLength(2);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${channelsTable}`);
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_abandon');
    });
    await withOwner(installation, { world }, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
      expect(await listedHandles(owner)).toHaveLength(1);
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });

  it('keeps the new token after the channel commit when deleting the previous token fails, and startup recovery deletes the previous token', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world, failing: new Set(['deleteHandle']) }, async (owner) => {
      ({ channelId } = await activeChannel(owner, world));
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({ kind: 'replaced' });
      expect(await listedHandles(owner)).toHaveLength(2);
      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['delete', 'intended']],
      );
    });
    await withOwner(installation, { world }, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
      expect(await listedHandles(owner)).toHaveLength(1);
    });
  });

  it.each([
    { halt: 'a defect', effect: Effect.die(new Error('injected custody defect')) },
    { halt: 'an interrupt', effect: Effect.interrupt },
  ])(
    'propagates $halt in the previous-token deletion after the channel commit and recovers to the channel with its new token',
    async ({ effect }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
      await withOwner(
        installation,
        { world, halting: new Map([['deleteHandle', effect]]) },
        async (owner) => {
          ({ channelId } = await activeChannel(owner, world));
          expect(
            Exit.isFailure(await Effect.runPromiseExit(replace(owner, channelId, otherToken))),
          ).toBe(true);
          expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
        },
      );
      await withOwner(installation, { world }, async (owner) => {
        expect(await run(owner.programs.recoverAtStartup())).toEqual({
          applied: 0,
          removed: 1,
          failed: 0,
        });
        expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
        expect(await listedHandles(owner)).toHaveLength(1);
      });
    },
  );

  it('marks the previous-token deletion removed at startup when its removal commit failed after custody deleted the token', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(await run(replace(owner, channelId, otherToken))).toMatchObject({ kind: 'replaced' });
      expect(await listedHandles(owner)).toHaveLength(1);
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await tokenOfChannel(owner, channelId)).toBe(otherToken);
    });
  });
});

describe('messaging channel disconnect', () => {
  it('disconnects an active channel: the channel ends with a disconnected end, its token leaves custody, and the disconnected audit record is written instead of a cancelled one', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId, version } = await activeChannel(owner, world);
      expect(await run(owner.programs.disconnect({ humanId: human, channelId }))).toEqual({
        kind: 'disconnected',
        channelId,
        version: version + 1,
      });
      expect(await channelsOf(owner)).toEqual([]);
      const [ended] = await channelById(owner, channelId);
      expect(ended).toMatchObject({
        state: 'disconnected',
        end: { kind: 'disconnected' },
        decisionSettings: null,
      });
      expect(ended).not.toHaveProperty('conflict');
      expect(await listedHandles(owner)).toEqual([]);
      expect(await unfinishedEffects(owner)).toEqual([]);
      const types = await eventTypes(owner);
      expect(types).toContain(MESSAGING_AUDIT_EVENTS.disconnected);
      expect(types).toContain(MESSAGING_AUDIT_EVENTS.secretEffectRemoved);
      expect(types).not.toContain(MESSAGING_AUDIT_EVENTS.cancelled);
    });
  });

  it('refuses a pending channel as not_active, the channel of another human as unknown, and a second disconnect as not_active, deleting no token while it refuses', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      expect(
        await run(owner.programs.disconnect({ humanId: human, channelId: started.channelId })),
      ).toEqual({ kind: 'not_active' });
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      await run(
        owner.programs.confirm({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: human,
          channelId: started.channelId,
          platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
        }),
      );
      expect(
        await run(owner.programs.disconnect({ humanId: otherHuman, channelId: started.channelId })),
      ).toEqual({ kind: 'unknown' });
      expect(await listedHandles(owner)).toHaveLength(1);
      await run(owner.programs.disconnect({ humanId: human, channelId: started.channelId }));
      expect(
        await run(owner.programs.disconnect({ humanId: human, channelId: started.channelId })),
      ).toEqual({ kind: 'not_active' });
    });
  });
});

describe('messaging channel disconnect crash points', () => {
  it('keeps the active channel with its token when the disconnect commit fails', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await executeInOwnWrite(owner, failingUpdateTrigger(channelsTable));
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(owner.programs.disconnect({ humanId: human, channelId })),
        ),
      ).toBe(true);
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${channelsTable}`);
      expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
      expect((await channelsOf(owner))[0]?.state).toBe('active');
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });

  it('still disconnects when deleting the token fails, and startup recovery leaves no handle', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      await activeChannel(owner, world);
    });
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world, failing: new Set(['deleteHandle']) }, async (owner) => {
      channelId = MessagingChannelIdSchema.parse((await channelsOf(owner))[0]?.channelId);
      expect(await run(owner.programs.disconnect({ humanId: human, channelId }))).toMatchObject({
        kind: 'disconnected',
      });
      expect(await listedHandles(owner)).toHaveLength(1);
    });
    await withOwner(installation, { world }, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await listedHandles(owner)).toEqual([]);
      expect(await channelsOf(owner)).toEqual([]);
      expect((await channelRecord(owner, channelId)).status).toEqual({
        state: 'disconnected',
        end: { kind: 'disconnected' },
      });
    });
  });

  it.each([
    { halt: 'a defect', effect: Effect.die(new Error('injected custody defect')) },
    { halt: 'an interrupt', effect: Effect.interrupt },
  ])(
    'propagates $halt in the token deletion after the disconnect commit and recovers to no channel and no handle',
    async ({ effect }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      await withOwner(installation, { world }, async (owner) => {
        await activeChannel(owner, world);
      });
      await withOwner(
        installation,
        { world, halting: new Map([['deleteHandle', effect]]) },
        async (owner) => {
          const channelId = MessagingChannelIdSchema.parse((await channelsOf(owner))[0]?.channelId);
          expect(
            Exit.isFailure(
              await Effect.runPromiseExit(owner.programs.disconnect({ humanId: human, channelId })),
            ),
          ).toBe(true);
        },
      );
      await withOwner(installation, { world }, async (owner) => {
        expect(await run(owner.programs.recoverAtStartup())).toEqual({
          applied: 0,
          removed: 1,
          failed: 0,
        });
        expect(await listedHandles(owner)).toEqual([]);
        expect(await channelsOf(owner)).toEqual([]);
      });
    },
  );

  it('marks the token deletion removed at startup when its removal commit failed after custody deleted the token', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      expect(await run(owner.programs.disconnect({ humanId: human, channelId }))).toMatchObject({
        kind: 'disconnected',
      });
      expect(await listedHandles(owner)).toEqual([]);
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await unfinishedEffects(owner)).toEqual([]);
    });
  });
});

const requestsSince = (world: TelegramWorld, mark: number) =>
  world.requests.slice(mark).map((request) => request.method);

describe('messaging conflict detection', () => {
  it.each([
    { webhookUrl: 'https://hooks.example/bot', reason: 'webhook_set' },
    { webhookUrl: '', reason: 'second_poller' },
  ])(
    'records a $reason conflict on an active channel when getUpdates answers 409, after asking getWebhookInfo once, writes one audit record, keeps the decision settings, and stops calling getUpdates without ever calling deleteWebhook',
    async ({ webhookUrl, reason }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      await withOwner(installation, { world }, async (owner) => {
        const { channelId } = await activeChannel(owner, world);
        world.pollConflict = true;
        world.webhookUrl = webhookUrl;
        const mark = world.requests.length;
        await pollOnce(owner);
        expect(requestsSince(world, mark)).toEqual(['getUpdates', 'getWebhookInfo']);
        expect(await channelsOf(owner)).toEqual([
          matching.objectContaining({
            channelId,
            state: 'active',
            decisionSettings: { kind: 'notify' },
            conflict: {
              kind: 'detected',
              reason,
              detectedAt: new Date(start).toISOString(),
              nextStep: MESSAGING_CONFLICT_NEXT_STEP,
            },
          }),
        ]);
        const afterConflict = world.requests.length;
        await pollOnce(owner);
        expect(requestsSince(world, afterConflict)).toEqual([]);
        expect(world.requests.map((request) => request.method)).not.toContain('deleteWebhook');
        expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.conflictDetected)).toBe(1);
        expect(await tokenOfChannel(owner, channelId)).toBe(botToken);
      });
    },
  );

  it('records no conflict when getWebhookInfo cannot be reached after a 409, and asks getUpdates again on the next poll', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      await activeChannel(owner, world);
      world.pollConflict = true;
      world.failingMethods.add('getWebhookInfo');
      await pollOnce(owner);
      expect((await channelsOf(owner))[0]).toHaveProperty('conflict', { kind: 'none' });
      const mark = world.requests.length;
      await pollOnce(owner);
      expect(requestsSince(world, mark)).toContain('getUpdates');
      expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.conflictDetected)).toBe(0);
    });
  });

  it('ends a pending connect as cancel does when getUpdates answers 409 before confirmation: the channel ends with a conflict end and its token leaves custody', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const started = await connected(owner);
      world.pollConflict = true;
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([]);
      const [ended] = await channelById(owner, started.channelId);
      expect(ended).toMatchObject({
        state: 'disconnected',
        end: { kind: 'conflict', reason: 'second_poller' },
      });
      expect(ended).not.toHaveProperty('conflict');
      expect(await listedHandles(owner)).toEqual([]);
      expect(await unfinishedEffects(owner)).toEqual([]);
      const types = await eventTypes(owner);
      expect(types).toContain(MESSAGING_AUDIT_EVENTS.conflictDetected);
      expect(types).toContain(MESSAGING_AUDIT_EVENTS.secretEffectRemoved);
    });
  });

  it('still ends a pending connect on a 409 when deleting its token fails, and startup recovery leaves no channel and no handle', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    let channelId = MessagingChannelIdSchema.parse(`mch_${'0'.repeat(32)}`);
    await withOwner(installation, { world, failing: new Set(['deleteHandle']) }, async (owner) => {
      ({ channelId } = await connected(owner));
      world.pollConflict = true;
      await pollOnce(owner);
      expect(await channelsOf(owner)).toEqual([]);
      expect(await listedHandles(owner)).toHaveLength(1);
      expect((await unfinishedEffects(owner)).map((record) => [record.kind, record.state])).toEqual(
        [['delete', 'intended']],
      );
    });
    await withOwner(installation, { world }, async (owner) => {
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await listedHandles(owner)).toEqual([]);
      expect((await channelRecord(owner, channelId)).status).toEqual({
        state: 'disconnected',
        end: { kind: 'conflict', reason: 'second_poller' },
      });
    });
  });

  it('marks the token deletion of a pending connect that a 409 ended removed at startup when its removal commit failed after custody deleted the token', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      await connected(owner);
      await executeInOwnWrite(
        owner,
        `CREATE TRIGGER fail_secret_effect_removed BEFORE UPDATE ON ${secretEffectsTable} WHEN NEW.state = 'removed' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
      );
      world.pollConflict = true;
      await pollOnce(owner);
      expect(await listedHandles(owner)).toEqual([]);
      await executeInOwnWrite(owner, 'DROP TRIGGER fail_secret_effect_removed');
      expect(await run(owner.programs.recoverAtStartup())).toEqual({
        applied: 0,
        removed: 1,
        failed: 0,
      });
      expect(await unfinishedEffects(owner)).toEqual([]);
      expect(await channelsOf(owner)).toEqual([]);
    });
  });

  it('logs a warning with only the channel and error identifiers when the conflict cannot be recorded, and asks getUpdates again on the next poll', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      const [handle] = await listedHandles(owner);
      await executeInOwnWrite(owner, failingUpdateTrigger(channelsTable));
      world.pollConflict = true;
      const { logs } = await runRecordingLogs(
        pollMessagingChannelsOnce({
          programs: owner.programs,
          deliveries: { recordEdited: () => Effect.die(new Error('no tap is answered here')) },
          transport: owner.transport,
        }),
      );
      expect(logs).toEqual([
        {
          level: 'warn',
          message: 'messaging conflict was not recorded; the next poll asks again',
          context: { channelId, error: 'StorageTransactionError' },
        },
      ]);
      expectNoSecretMaterialIn(logs, { handle: String(handle), token: botToken });
      await executeInOwnWrite(owner, `DROP TRIGGER fail_update_${channelsTable}`);
      const mark = world.requests.length;
      await pollOnce(owner);
      expect(world.requests.slice(mark).map((request) => request.method)).toContain('getUpdates');
    });
  });

  it('writes one conflict audit record however often the conflict is reported while it holds', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      expect(
        await run(owner.programs.recordConflict({ channelId, reason: 'webhook_set' })),
      ).toEqual({ kind: 'paused' });
      expect(
        await run(owner.programs.recordConflict({ channelId, reason: 'second_poller' })),
      ).toEqual({ kind: 'unchanged' });
      expect(await countOf(owner, MESSAGING_AUDIT_EVENTS.conflictDetected)).toBe(1);
      expect((await channelsOf(owner))[0]).toMatchObject({ conflict: { reason: 'webhook_set' } });
    });
  });
});

const doctorPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: human,
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-messaging-channel',
  sessionId: 'session-messaging-doctor',
  authenticatedAt: new Date(start).toISOString(),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const doctorAgent = VerifiedPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-messaging-doctor',
  principalKind: 'agent',
  credentialId: 'credential-messaging-doctor',
  expiresAt: new Date(start + 86_400_000).toISOString(),
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [...M3_AGENT_SCOPES, 'connections:read', 'actions:read'],
});

const messagingDoctorParts = async (
  owner: Owner,
  clock: TrustedClockResource,
  principal: VerifiedPrincipalContext = doctorPrincipal,
) => {
  const sources = makeDoctorPartSources({
    systemInstall: false,
    readAgentCardApprovals: () => Effect.succeed({ kind: 'listed' as const, agents: [] }),
    readEnrollmentState: () => Effect.die(new Error('the messaging part reads no enrollment')),
    readOwnership: () => Effect.die(new Error('the messaging part reads no owner')),
    activations: [],
    readCurrentConnections: () => Effect.die(new Error('the messaging part reads no connection')),
    countWaitingConnectionRequests: () =>
      Effect.die(new Error('the messaging part reads no connection request')),
    readMessagingChannels: owner.programs.read,
    readRelayStatus: () => Effect.die(new Error('the messaging part reads no relay')),
    readEmergencyStops: () => Effect.die(new Error('the messaging part reads no emergency stop')),
    countAwaitingReconciliation: () => Effect.die(new Error('unexpected read of actions')),
    countWaitingForHuman: () => Effect.die(new Error('unexpected read of control changes')),
    readRoutes: () => Effect.die(new Error('unexpected read of approval routes')),
    readRestartHold: () => Effect.die(new Error('the messaging part reads no restart hold')),
  }).filter((source) => source.rows.some((row) => row.partKind === 'messaging_channel'));
  const parts = [];
  const time = await Effect.runPromise(readTrustedTime(clock));
  const nowMilliseconds = trustedWallClockMilliseconds(time);
  for (const source of sources) {
    parts.push(...(await source.read(principal, time, nowMilliseconds)));
  }
  return parts;
};

const uncertainClockAt = (readings: { wallClockMilliseconds: number }): TrustedClockResource => ({
  ...clockAt(readings),
  readCheckpoint: () =>
    Effect.succeed({
      wallClockMilliseconds: start,
      monotonicMilliseconds: start,
      monotonicEpoch: monotonicEpoch('an-earlier-process-epoch'),
      status: 'trusted' as const,
      lastTrustedWallClockMilliseconds: start,
    }),
});

describe('messaging doctor part', () => {
  it('reports a pending connect as awaiting_start, and then awaiting_confirmation with the age of the poll that claimed the start code, neither needing action', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    const readings = { wallClockMilliseconds: start };
    await withOwner(installation, { world, readings }, async (owner) => {
      const started = await connected(owner);
      expect(await messagingDoctorParts(owner, clockAt(readings))).toEqual([
        { cause: 'messaging_awaiting_start', state: 'awaiting_start', subjectLabel: 'telegram' },
      ]);
      sendStart(world, enrolledUser, `/start ${started.startCode}`);
      await pollOnce(owner);
      readings.wallClockMilliseconds = start + 5_000;
      expect(await messagingDoctorParts(owner, clockAt(readings))).toEqual([
        {
          cause: 'messaging_awaiting_confirmation',
          state: 'awaiting_confirmation',
          subjectLabel: 'telegram',
          ageSeconds: 5,
        },
      ]);
    });
  });

  it.each([
    { secondsSincePoll: 120, cause: 'messaging_active' },
    { secondsSincePoll: 121, cause: 'messaging_poll_stale' },
  ])(
    'reports an active channel $secondsSincePoll seconds after its last successful poll as $cause, with the mode in the label and the poll age in seconds',
    async ({ secondsSincePoll, cause }) => {
      const installation = await createInstallation();
      const world = newTelegramWorld();
      const readings = { wallClockMilliseconds: start };
      await withOwner(installation, { world, readings }, async (owner) => {
        await activeChannel(owner, world);
        readings.wallClockMilliseconds = start + secondsSincePoll * 1_000;
        expect(await messagingDoctorParts(owner, clockAt(readings))).toEqual([
          { cause, state: 'active', subjectLabel: 'telegram notify', ageSeconds: secondsSincePoll },
        ]);
      });
    },
  );

  it('shows the approve-and-reject mode in the label but never the approval cap, which is a financial amount', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await write(owner, (context) => {
        const channel = readTelegramChannel(context, { access: owner.access, channelId });
        if (channel === null) throw new Error('expected the channel');
        changeMessagingDecisionSettings(context, {
          access: owner.access,
          channel,
          settings: MessagingDecisionSettingsSchema.parse({
            kind: 'approve_and_reject',
            cap: { kind: 'bounded', amount: '7531.25' },
          }),
          recordedAt: new Date(start).toISOString(),
        });
      });
      const parts = await messagingDoctorParts(owner, clockAt({ wallClockMilliseconds: start }));
      expect(parts).toEqual([
        matching.objectContaining({ subjectLabel: 'telegram approve-and-reject' }),
      ]);
      expect(JSON.stringify(parts)).not.toContain('7531');
    });
  });

  it.each([
    { reason: 'second_poller' as const, cause: 'messaging_conflict_second_poller' },
    { reason: 'webhook_set' as const, cause: 'messaging_conflict_webhook_set' },
  ])('reports a $reason conflict on an active channel as $cause', async ({ reason, cause }) => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const { channelId } = await activeChannel(owner, world);
      await run(owner.programs.recordConflict({ channelId, reason }));
      expect(await messagingDoctorParts(owner, clockAt({ wallClockMilliseconds: start }))).toEqual([
        { cause, state: 'active', subjectLabel: 'telegram notify', ageSeconds: 0 },
      ]);
    });
  });

  it('reports an active channel as messaging_clock_uncertain without a poll age while trusted time is uncertain', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      await activeChannel(owner, world);
      expect(
        await messagingDoctorParts(owner, uncertainClockAt({ wallClockMilliseconds: start })),
      ).toEqual([
        { cause: 'messaging_clock_uncertain', state: 'active', subjectLabel: 'telegram notify' },
      ]);
    });
  });

  it('reports no part without an open channel, and none to an agent whatever its scopes', async () => {
    const installation = await createInstallation();
    const world = newTelegramWorld();
    await withOwner(installation, { world }, async (owner) => {
      const clock = clockAt({ wallClockMilliseconds: start });
      expect(await messagingDoctorParts(owner, clock)).toEqual([]);
      const { channelId } = await activeChannel(owner, world);
      expect(await messagingDoctorParts(owner, clock, doctorAgent)).toEqual([]);
      await run(owner.programs.disconnect({ humanId: human, channelId }));
      expect(await messagingDoctorParts(owner, clock)).toEqual([]);
    });
  });
});

const messagingOperationIds: readonly string[] = [
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
];

const readinessPattern = /"msg":"runtime ready ([^"\s]+)"/u;
const runningDaemons: InProcessDaemon[] = [];

const startMessagingDaemon = async (
  layout: CompositionLayout,
  world: TelegramWorld,
): Promise<InProcessDaemon> => {
  const { client, daemonSide } = await admissionDescriptorPair();
  const admission = enrollmentAdmission(client);
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let ready = false;
    const fiber = Effect.runFork(
      Effect.scoped(
        productionDaemonProgram({
          env: unlockedEnv(layout.env),
          platform: process.platform,
          logger: createRuntimeLogger((_level, payload) => {
            lines.push(payload);
            const runtimeSocket = readinessPattern.exec(payload)?.[1];
            if (ready || runtimeSocket === undefined) return;
            ready = true;
            const daemon: InProcessDaemon = {
              runtimeSocket,
              admission,
              trustRecordPath: join(layout.configDirectory, 'installation-trust.json'),
              stateDirectory: layout.stateDirectory,
              configDirectory: layout.configDirectory,
              logLines: () => [...lines],
              stop: () => Effect.runPromise(Fiber.interrupt(fiber)).then(() => undefined),
            };
            runningDaemons.push(daemon);
            resolve(daemon);
          }),
          enrollmentAdmission: daemonSide,
          messagingTransport: {
            acquire: ({ bearerReader }) =>
              Effect.succeed(telegramTransport(world, bearerReader, 100)),
          },
        }),
      ),
    );
    fiber.addObserver((exit) => {
      if (ready) return;
      reject(
        new Error(`daemon ended before ready\n${lines.join('\n')}`, {
          ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
        }),
      );
    });
  });
};

const outputOfInvocation = (result: unknown) => recordOf(recordOf(result)?.output);

const waitForChannelChange = async (
  daemon: DaemonEndpoints,
  human: Human,
  channelId: string,
  version: number,
) => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const wait = WaitRequestSchema.parse({
      record: {
        revision: 'durable-record-reference.v1',
        kind: 'durable-record-reference',
        recordType: 'messaging-channel',
        recordId: channelId,
      },
      lastObservedVersion: {
        revision: 'record-version.v1',
        kind: 'record-version',
        value: version,
      },
      durationMs: 1_000,
      requestId: `messaging-wait-${String(attempt)}`,
    });
    const result = await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from(JSON.stringify(wait)),
      wait.requestId,
    ).wait(wait);
    if (result.kind === 'record-changed') return result;
  }
  throw new Error('the messaging channel record did not change');
};

describe('messaging daemon composition', () => {
  afterEach(async () => {
    await Promise.all(runningDaemons.splice(0).map((daemon) => daemon.stop()));
    await cleanupCompositionHarness();
  }, 60_000);

  it('connects through the client protocol, accepts the start code in the messaging-delivery fiber, reports the change through the record wait, and confirms the channel', async () => {
    const world = newTelegramWorld();
    const daemon = await startMessagingDaemon(temporaryLayout(), world);
    const enrolled = await authenticateHuman(daemon, 'global');
    const connect = await invokeOperation(
      daemon,
      enrolled.privateKey,
      enrolled.session,
      MESSAGING_CHANNEL_CONNECT_OPERATION,
      { botToken },
      'messaging-connect',
    );
    expect(connect).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'started', botUsername, version: 1 },
    });
    const started = outputOfInvocation(connect);
    const channelId = textField(started, 'channelId');
    sendStart(world, enrolledUser, `/start ${textField(started, 'startCode')}`);
    await expect(waitForChannelChange(daemon, enrolled, channelId, 1)).resolves.toMatchObject({
      kind: 'record-changed',
      record: { recordType: 'messaging-channel', recordId: channelId },
      version: { value: 2 },
    });
    await expect(
      invokeOperation(
        daemon,
        enrolled.privateKey,
        enrolled.session,
        MESSAGING_CHANNELS_READ_OPERATION,
        {},
        'messaging-read',
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'channels',
        channels: [
          {
            channelId,
            state: 'awaiting_confirmation',
            pendingAccount: { platformUserId: enrolledUser.id, displayName: 'Ada Lovelace' },
          },
        ],
      },
    });
    await expect(
      invokeOperation(
        daemon,
        enrolled.privateKey,
        enrolled.session,
        MESSAGING_CHANNEL_CONFIRM_OPERATION,
        { channelId, platformUserId: enrolledUser.id },
        'messaging-confirm',
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'confirmed', channelId, version: 3 },
    });
    expect(daemon.logLines().join('\n')).not.toContain(botToken);
  }, 180_000);

  it('lists only the channels read among the messaging operations in an agent catalog and refuses to describe the seven that change a channel, while the human sees all eight', async () => {
    const daemon = await startMessagingDaemon(temporaryLayout(), newTelegramWorld());
    const enrolled = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, enrolled, 'messaging-agent', M3_AGENT_SCOPES);
    const client = agentClient(daemon, agent.credentialSecret);
    const discovered = (await client.capabilities()).operations.map(
      (operation) => operation.operationId,
    );
    expect(discovered.filter((operationId) => messagingOperationIds.includes(operationId))).toEqual(
      [MESSAGING_CHANNELS_READ_OPERATION],
    );
    for (const operationId of messagingOperationIds.filter(
      (operationId) => operationId !== MESSAGING_CHANNELS_READ_OPERATION,
    )) {
      await expect(client.describe(OperationIdSchema.parse(operationId))).resolves.toEqual({
        kind: 'operation-unavailable',
      });
    }
    const humanCatalog = await authedClient(
      daemon,
      enrolled.privateKey,
      enrolled.session,
      Buffer.from('{}'),
      'messaging-human-capabilities',
    ).capabilities();
    expect(humanCatalog.operations.map((operation) => operation.operationId)).toEqual(
      matching.arrayContaining([...messagingOperationIds]),
    );
  }, 180_000);

  it('shows an agent holding messaging:read the channel of the human who decided its credential', async () => {
    const world = newTelegramWorld();
    const daemon = await startMessagingDaemon(temporaryLayout(), world);
    const enrolled = await authenticateHuman(daemon, 'global');
    const connect = await invokeOperation(
      daemon,
      enrolled.privateKey,
      enrolled.session,
      MESSAGING_CHANNEL_CONNECT_OPERATION,
      { botToken },
      'agent-read-connect',
    );
    const channelId = textField(outputOfInvocation(connect), 'channelId');
    const agent = await issueAgent(daemon, enrolled, 'messaging-reader', ['messaging:read']);
    const client = agentClient(daemon, agent.credentialSecret);
    const described = await client.describe(
      OperationIdSchema.parse(MESSAGING_CHANNELS_READ_OPERATION),
    );
    if (described.kind !== 'operation-described') throw new Error('channels read not described');

    const read = await client.query({
      queryKind: OperationIdSchema.parse(MESSAGING_CHANNELS_READ_OPERATION),
      contractVersion: described.contract.contractVersion,
      contractDigest: described.contract.contractDigest,
      arguments: {},
      requestId: 'agent-channels-read',
    });

    expect(read).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'channels',
        channels: [{ channelId, channelKind: 'telegram', state: 'awaiting_start' }],
      },
    });
    expect(JSON.stringify(read)).not.toContain(botToken);
  }, 180_000);

  it('shows the enrolled human a messaging part in doctor.read without any Telegram identifier or the bot token, and never shows an agent anything about messaging', async () => {
    const world = newTelegramWorld();
    const daemon = await startMessagingDaemon(temporaryLayout(), world);
    const enrolled = await authenticateHuman(daemon, 'global');
    const connect = await invokeOperation(
      daemon,
      enrolled.privateKey,
      enrolled.session,
      MESSAGING_CHANNEL_CONNECT_OPERATION,
      { botToken },
      'doctor-connect',
    );
    const started = outputOfInvocation(connect);
    const channelId = textField(started, 'channelId');
    sendStart(world, enrolledUser, `/start ${textField(started, 'startCode')}`);
    await waitForChannelChange(daemon, enrolled, channelId, 1);
    await invokeOperation(
      daemon,
      enrolled.privateKey,
      enrolled.session,
      MESSAGING_CHANNEL_CONFIRM_OPERATION,
      { channelId, platformUserId: enrolledUser.id },
      'doctor-confirm',
    );
    const humanDoctor = async (requestId: string) =>
      outputOfInvocation(
        await invokeOperation(
          daemon,
          enrolled.privateKey,
          enrolled.session,
          'doctor.read',
          {},
          requestId,
        ),
      );
    const messagingParts = (view: Readonly<Record<string, unknown>> | undefined) =>
      (Array.isArray(view?.parts) ? view.parts : [])
        .map((part) => recordOf(part))
        .filter((part) => part?.kind === 'messaging_channel');
    const active = await humanDoctor('doctor-human-active');
    expect(messagingParts(active)).toEqual([
      matching.objectContaining({
        state: 'active',
        cause: 'messaging_active',
        needsAction: false,
        subjectLabel: 'telegram notify',
      }),
    ]);
    world.webhookUrl = 'https://hooks.example/bot';
    world.pollConflict = true;
    let conflicted = active;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      conflicted = await humanDoctor(`doctor-human-conflict-${String(attempt)}`);
      if (messagingParts(conflicted)[0]?.cause === 'messaging_conflict_webhook_set') break;
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    const [conflictPart] = messagingParts(conflicted);
    expect(conflictPart).toMatchObject({
      cause: 'messaging_conflict_webhook_set',
      needsAction: true,
    });
    expect(String(conflictPart?.step).endsWith(DOCTOR_SECRET_STEP_TEXT)).toBe(true);
    const humanText = JSON.stringify([active, conflicted]);
    for (const excluded of [
      botUsername,
      String(enrolledUser.id),
      enrolledUser.firstName,
      String(enrolledUser.lastName),
      String(botUserId),
      botToken,
    ]) {
      expect(humanText).not.toContain(excluded);
    }
    const agent = await issueAgent(daemon, enrolled, 'messaging-doctor-agent', M3_AGENT_SCOPES);
    const agentView = await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {});
    expect(outputOfInvocation(agentView)).toMatchObject({ view: 'agent' });
    expect(JSON.stringify(agentView).toLowerCase()).not.toMatch(/messaging|telegram/u);
  }, 180_000);

  it('compacts, in the messaging-delivery fiber, a pending delivery whose proposal assignment no longer waits, while the same fiber keeps polling Telegram', async () => {
    const layout = temporaryLayout();
    const first = await startMessagingDaemon(layout, newTelegramWorld());
    await first.stop();
    runningDaemons.splice(runningDaemons.indexOf(first), 1);
    const databasePath = join(layout.stateDirectory, 'product.sqlite');
    const channelId = MessagingChannelIdSchema.parse(`mch_${'5'.repeat(32)}`);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
          if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
          const access: MessagingCoordinationAccess = {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          };
          const recordedAt = new Date().toISOString();
          const startCodeHash = messagingStartCodeHash('B'.repeat(22));
          yield* resource.write((context) =>
            Effect.sync(() => {
              createMessagingChannel(context, {
                access,
                channelId,
                humanId: human,
                bot: { botUserId, botUsername },
                credentialHandle: MessagingCredentialHandleSchema.parse(`mcr_${'5'.repeat(32)}`),
                startCodeHash,
                startCodeExpiresAt: new Date(Date.now() + tenMinutes).toISOString(),
                recordedAt,
              });
              claimMessagingStartCode(context, {
                access,
                channelId,
                startCodeHash,
                account: {
                  platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
                  chatId: TelegramChatIdSchema.parse(enrolledUser.id),
                  displayName: 'Ada Lovelace',
                },
                nowMilliseconds: Date.now(),
                recordedAt,
              });
              confirmMessagingChannel(context, {
                access,
                channelId,
                humanId: human,
                platformUserId: TelegramUserIdSchema.parse(enrolledUser.id),
                recordedAt,
              });
              recordMessagingDeliveryFailure(context, {
                access,
                channelId,
                subject: { actionId: `act_${'5'.repeat(32)}`, assignmentVersion: 1 },
                failure: 'unavailable',
                recordedAt,
              });
            }),
          );
        }),
      ),
    );
    const deliveryCount = (): number => {
      const database = new Database(databasePath, { readonly: true, fileMustExist: true });
      try {
        const row = database
          .prepare('SELECT COUNT(*) AS count FROM stendar_authority_messaging_deliveries')
          .get();
        return Number(recordOf(row)?.count);
      } finally {
        database.close();
      }
    };
    expect(deliveryCount()).toBe(1);
    const world = newTelegramWorld();
    await startMessagingDaemon(layout, world);
    for (let attempt = 0; attempt < 100 && deliveryCount() !== 0; attempt += 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    expect(deliveryCount()).toBe(0);
    expect(world.requests.map((request) => request.method)).toContain('getUpdates');
    expect(world.requests.map((request) => request.method)).not.toContain('sendMessage');
  }, 180_000);

  it('finishes startup recovery of messaging secret effects before the messaging-delivery fiber first polls Telegram', async () => {
    const layout = temporaryLayout();
    const first = await startMessagingDaemon(layout, newTelegramWorld());
    await first.stop();
    runningDaemons.splice(runningDaemons.indexOf(first), 1);
    const databasePath = join(layout.stateDirectory, 'product.sqlite');
    const pendingHandle = MessagingCredentialHandleSchema.parse(`mcr_${'6'.repeat(32)}`);
    const orphanHandle = MessagingCredentialHandleSchema.parse(`mcr_${'7'.repeat(32)}`);
    const orphanEffect = MessagingSecretEffectIdSchema.parse(`mse_${'8'.repeat(32)}`);
    const configured = encryptedFileProtectedSecretCustody({
      filePath: layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '',
      passphrase: Secret.fromText(custodyPassphrase),
      installationScope: installationCustodyScope(layout.stateDirectory),
    });
    for (const handle of [pendingHandle, orphanHandle]) {
      await Effect.runPromise(
        configured.custody.importBearer({
          purpose: 'messaging-credential',
          handle,
          value: botToken,
          destination: { kind: 'telegram' },
        }),
      );
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
          if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
          const access: MessagingCoordinationAccess = {
            queryRows: (context, sql, parameters) =>
              resource.readTransaction(context).queryRows(sql, parameters),
            execute: (context, sql, parameters) =>
              resource.writeTransaction(context).execute(sql, parameters),
          };
          const recordedAt = new Date().toISOString();
          yield* resource.write((context) =>
            Effect.sync(() => {
              createMessagingChannel(context, {
                access,
                channelId: MessagingChannelIdSchema.parse(`mch_${'9'.repeat(32)}`),
                humanId: human,
                bot: { botUserId, botUsername },
                credentialHandle: pendingHandle,
                startCodeHash: messagingStartCodeHash('A'.repeat(22)),
                startCodeExpiresAt: new Date(Date.now() + tenMinutes).toISOString(),
                recordedAt,
              });
              recordMessagingSecretEffectIntent(context, {
                access,
                secretEffectId: orphanEffect,
                kind: 'import',
                credentialHandle: orphanHandle,
                channelId: MessagingChannelIdSchema.parse(`mch_${'a'.repeat(32)}`),
                recordedAt,
              });
            }),
          );
        }),
      ),
    );
    const world = newTelegramWorld();
    let firstPollSeen = false;
    const firstPoll = new Promise<unknown>((resolve) => {
      world.onPoll = () => {
        if (firstPollSeen) return;
        firstPollSeen = true;
        const database = new Database(databasePath, { readonly: true, fileMustExist: true });
        try {
          resolve(
            database
              .prepare(`SELECT state FROM ${secretEffectsTable} WHERE secret_effect_id = ?`)
              .get(orphanEffect),
          );
        } finally {
          database.close();
        }
      };
    });
    await startMessagingDaemon(layout, world);
    expect(await firstPoll).toEqual({ state: 'removed' });
  }, 180_000);
});
