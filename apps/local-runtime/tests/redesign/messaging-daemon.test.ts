import Database from 'better-sqlite3';
import { join } from 'node:path';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { WaitRequestSchema } from '@stendar/client-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { humanId } from '@stendar/control/identity';
import {
  claimMessagingStartCode,
  confirmMessagingChannel,
  createMessagingChannel,
  recordMessagingDeliveryFailure,
  recordMessagingSecretEffectIntent,
} from '@stendar/control/authority/messaging/assembly';
import {
  MESSAGING_CHANNEL_CANCEL_OPERATION,
  MESSAGING_CHANNEL_CONFIRM_OPERATION,
  MESSAGING_CHANNEL_CONNECT_OPERATION,
  MESSAGING_CHANNEL_CREDENTIAL_REPLACE_OPERATION,
  MESSAGING_CHANNEL_DISCONNECT_OPERATION,
  MESSAGING_CHANNELS_READ_OPERATION,
  MESSAGING_DECISION_SETTINGS_CHANGE_OPERATION,
  MESSAGING_DECISION_SETTINGS_REDUCE_OPERATION,
  MessagingChannelIdSchema,
  MessagingCredentialHandleSchema,
  MessagingSecretEffectIdSchema,
  TelegramChatIdSchema,
  TelegramUserIdSchema,
  messagingStartCodeHash,
} from '@stendar/control/authority/messaging';
import type { MessagingCoordinationAccess } from '@stendar/control/coordination/messaging-channel';
import { Secret } from '@stendar/control/resources';
import {
  encryptedFileProtectedSecretCustody,
  installationCustodyScope,
} from '../../src/adapters/configured-protected-secret-custody.js';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import { createRuntimeLogger, productionDaemonProgram } from '../../src/composition/daemon.js';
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
import {
  botToken,
  botUserId,
  botUsername,
  enrolledUser,
  sendStart,
  telegramTransport,
  telegramWorld,
  type TelegramWorld,
} from './telegram-world.js';
import { DOCTOR_SECRET_STEP_TEXT } from '@stendar/control/doctor';
import { matching } from '../../../../tests/matchers.js';

const human = humanId('human-1');
const tenMinutes = 600_000;
const secretEffectsTable = 'stendar_authority_messaging_secret_effects';
const newTelegramWorld = () => telegramWorld(Date.now());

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
