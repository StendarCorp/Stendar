import Database from 'better-sqlite3';
import path from 'node:path';
import { Duration, Effect, type Clock } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MessagingChannelIdSchema,
  MessagingDecisionReferenceSchema,
  TelegramCallbackQueryIdSchema,
  TelegramChatIdSchema,
  TelegramMessageIdSchema,
  TelegramUserIdSchema,
  messagingReferenceHash,
} from '@stendar/control/authority/messaging';
import { confirmMessagingChannel } from '@stendar/control/authority/messaging/assembly';
import {
  makeMessagingChannelPrograms,
  type MessagingCoordinationAccess,
} from '@stendar/control/coordination/messaging-channel';
import { humanId } from '@stendar/control/identity';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import {
  authenticateHuman,
  beginAuthentication,
  cleanupCompositionHarness,
  completeAuthentication,
  decideControlChange,
  invokeOperation,
  loginHuman,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type InProcessDaemon,
} from './composition-harness.js';

afterEach(() => cleanupCompositionHarness());

const tickIntervalMilliseconds = 10_000;

const waitUntil = async (condition: () => boolean, failure: string) => {
  await vi.waitFor(
    async () => {
      if (!condition()) throw new Error(failure);
    },
    { timeout: 10_000, interval: 20 },
  );
};

const startControlledDaemon = async (layout: CompositionLayout = temporaryLayout()) => {
  const startWall = Date.now();
  const startMonotonic = Math.round(performance.now());
  let elapsed = 0;
  const testClock = Effect.runSync(Effect.scoped(TestClock.make()));
  let tickWaits = 0;
  const tickObservingClock: Clock.Clock = {
    ...testClock,
    sleep: (duration) => {
      if (Duration.toMillis(duration) === tickIntervalMilliseconds) tickWaits += 1;
      return testClock.sleep(duration);
    },
  };
  const daemon = await startInProcessDaemon({
    layout,
    controlledTime: {
      readings: {
        wallClockNow: () => startWall + elapsed,
        monotonicNow: () => startMonotonic + elapsed,
      },
      clock: tickObservingClock,
    },
  });
  await waitUntil(() => tickWaits > 0, 'the trusted-time tick never started waiting');
  return {
    daemon,
    readings: () => ({
      wallClockMilliseconds: startWall + elapsed,
      monotonicMilliseconds: startMonotonic + elapsed,
    }),
    advanceWithoutTicks: (milliseconds: number) => {
      elapsed += milliseconds;
    },
    runTick: async () => {
      const waitsBefore = tickWaits;
      elapsed += tickIntervalMilliseconds;
      await Effect.runPromise(testClock.adjust(tickIntervalMilliseconds));
      await waitUntil(
        () => tickWaits > waitsBefore,
        `no trusted-time tick completed after ${elapsed} ms`,
      );
    },
  };
};

const parkAuditCredential = async (
  daemon: InProcessDaemon,
  human: Awaited<ReturnType<typeof authenticateHuman>>,
): Promise<string> => {
  const created = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    {
      idempotencyKey: 'idem-parked-audit-read',
      callerRequestId: 'caller-parked-audit-read',
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: 'Reader',
        scopes: ['audit:read'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    'create-parked-audit-read',
    { idempotencyKey: 'idem-parked-audit-read', requestId: 'caller-parked-audit-read' },
  );
  const accepted = await decideControlChange(daemon, human, created, 'accepted', 'park');
  expect(accepted).toMatchObject({
    kind: 'normalized-result',
    output: { kind: 'decided', outcome: 'accepted' },
  });
  return textField(recordOf(recordOf(accepted)?.output), 'credentialId');
};

const revealIssuance = (
  daemon: InProcessDaemon,
  human: Awaited<ReturnType<typeof authenticateHuman>>,
  credentialId: string,
  requestId: string,
) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.issuance-secret.reveal',
    { credentialId },
    requestId,
  );

describe('periodic trusted-time observation in the composed daemon', () => {
  it('keeps an idle human session and its parked issuance secret through seventy idle seconds of ten-second ticks', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    const human = await authenticateHuman(daemon, 'global');
    const credentialId = await parkAuditCredential(daemon, human);

    for (let tick = 1; tick <= 7; tick += 1) {
      await controlled.runTick();
    }

    await expect(
      revealIssuance(daemon, human, credentialId, 'reveal-after-idle'),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'revealed', credentialId },
    });
  }, 120_000);

  it('treats sixty-one seconds without a tick as host resume that discards sessions, challenges, and parked secrets while time stays trusted', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    const human = await authenticateHuman(daemon, 'global');
    const credentialId = await parkAuditCredential(daemon, human);
    const pendingChallenge = await beginAuthentication(daemon, human.humanId);
    await controlled.runTick();

    controlled.advanceWithoutTicks(61_000);

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.self.read',
        {},
        'self-after-resume',
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    await expect(completeAuthentication(daemon, pendingChallenge)).resolves.toEqual({
      kind: 'rejected',
      reason: 'missing',
    });
    const fresh = await loginHuman(daemon, human.humanId);
    await expect(
      invokeOperation(
        daemon,
        fresh.privateKey,
        fresh.session,
        'lifecycle.status',
        {},
        'status-after-resume',
      ),
    ).resolves.toMatchObject({ kind: 'normalized-result', output: { clock: 'trusted' } });
    await expect(
      revealIssuance(daemon, fresh, credentialId, 'reveal-after-resume'),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'unknown' },
    });
  }, 120_000);

  it('discards sessions when a tick cannot record trusted time and records it again on later ticks', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    const human = await authenticateHuman(daemon, 'global');
    await controlled.runTick();
    const writer = new Database(path.join(daemon.stateDirectory, 'product.sqlite'));
    try {
      writer.exec('BEGIN IMMEDIATE');
      await controlled.runTick();
      writer.exec('ROLLBACK');
    } finally {
      writer.close();
    }

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'identity.self.read',
        {},
        'self-after-failed-tick',
      ),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    const fresh = await loginHuman(daemon, human.humanId);
    await controlled.runTick();
    controlled.advanceWithoutTicks(55_000);
    await expect(
      invokeOperation(
        daemon,
        fresh.privateKey,
        fresh.session,
        'identity.self.read',
        {},
        'self-after-recovery',
      ),
    ).resolves.toMatchObject({ kind: 'normalized-result' });
  }, 300_000);
});

const referenceId = `mrf_${'1'.repeat(32)}`;
const channelId = MessagingChannelIdSchema.parse(`mch_${'c'.repeat(32)}`);
const channelHuman = humanId('human-messaging');
const enrolledTelegramUser = 4_200_001;
const tappedReference = MessagingDecisionReferenceSchema.parse('T'.repeat(22));

const insertPendingMessagingReference = (
  stateDirectory: string,
  reference: {
    readonly referenceId: string;
    readonly hash: string;
    readonly runtimeInstanceId: string;
    readonly channel: 'new' | 'existing';
  } = {
    referenceId,
    hash: 'd'.repeat(64),
    runtimeInstanceId: 'runtime-messaging',
    channel: 'new',
  },
): void => {
  const writer = new Database(path.join(stateDirectory, 'product.sqlite'));
  try {
    const recordedAt = new Date().toISOString();
    if (reference.channel === 'new') {
      writer
        .prepare(
          "INSERT INTO stendar_authority_messaging_channels (channel_id, human_id, kind, state, bot_user_id, bot_username, credential_handle, platform_user_id, chat_id, display_name, created_at, updated_at, version) VALUES (?, 'human-messaging', 'telegram', 'awaiting_confirmation', 7000001, 'stendar_test_bot', ?, 4200001, 4200001, 'Ada Lovelace', ?, ?, 1)",
        )
        .run(channelId, `mcr_${'c'.repeat(32)}`, recordedAt, recordedAt);
    }
    writer
      .prepare(
        "INSERT INTO stendar_authority_messaging_references (reference_id, reference_hash, channel_id, action_id, action_version, plan_digest, material_digest, assignment_version, decision_epoch, human_id, human_authority_epoch, runtime_instance_id, discontinuity_count, platform_user_id, chat_id, message_id, outcome, state, issued_at, expires_at) VALUES (?, ?, ?, ?, 1, ?, ?, 1, 1, 'human-messaging', 1, ?, (SELECT discontinuity_count FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1), 4200001, 4200001, 52, 'approve', 'pending', ?, '2099-01-01T00:00:00.000Z')",
      )
      .run(
        reference.referenceId,
        reference.hash,
        channelId,
        `act_${'e'.repeat(32)}`,
        'f'.repeat(64),
        'a'.repeat(64),
        reference.runtimeInstanceId,
        recordedAt,
      );
  } finally {
    writer.close();
  }
};

const readDaemonRow = (stateDirectory: string, sql: string): Readonly<Record<string, unknown>> => {
  const reader = new Database(path.join(stateDirectory, 'product.sqlite'), { readonly: true });
  try {
    const row = recordOf(reader.prepare(sql).get());
    if (row === undefined) throw new Error(`expected a row for ${sql}`);
    return row;
  } finally {
    reader.close();
  }
};

const currentRuntimeInstanceId = (stateDirectory: string): string =>
  textField(
    readDaemonRow(
      stateDirectory,
      'SELECT instance_id FROM stendar_lifecycle_admission_epochs ORDER BY epoch DESC LIMIT 1',
    ),
    'instance_id',
  );

const storedCheckpointWallClock = (stateDirectory: string): unknown =>
  readDaemonRow(
    stateDirectory,
    'SELECT wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
  ).wall_clock_milliseconds;

const failReferenceRetirement = (stateDirectory: string) => {
  const writer = new Database(path.join(stateDirectory, 'product.sqlite'));
  writer.exec(
    "CREATE TRIGGER fail_reference_retirement BEFORE UPDATE ON stendar_authority_messaging_references WHEN NEW.state = 'retired' BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
  );
  return {
    end: () => {
      try {
        writer.exec('DROP TRIGGER fail_reference_retirement');
      } finally {
        writer.close();
      }
    },
  };
};

const retirementFailureWarnings = (daemon: InProcessDaemon): readonly string[] =>
  daemon
    .logLines()
    .map((line) => recordOf(JSON.parse(line)))
    .filter(
      (entry) =>
        entry?.level === 'warn' &&
        typeof entry.msg === 'string' &&
        entry.msg.includes('messaging decision references were not retired'),
    )
    .map((entry) => String(entry?.msg));

const confirmAndRecordPoll = (
  stateDirectory: string,
  readings: { readonly wallClockMilliseconds: number },
): Promise<void> =>
  withDaemonDatabase(stateDirectory, (resource, access) =>
    resource.write((context) =>
      Effect.sync(() => {
        const recordedAt = new Date(readings.wallClockMilliseconds).toISOString();
        const confirmed = confirmMessagingChannel(context, {
          access,
          channelId,
          humanId: channelHuman,
          platformUserId: TelegramUserIdSchema.parse(enrolledTelegramUser),
          recordedAt,
        });
        if (confirmed.kind !== 'confirmed') throw new Error(`expected confirmed ${confirmed.kind}`);
        access.execute(
          context,
          'INSERT INTO stendar_authority_messaging_poll_positions (channel_id, last_update_id, last_successful_poll_at, version) VALUES (?, NULL, ?, 1) ON CONFLICT (channel_id) DO UPDATE SET last_successful_poll_at = excluded.last_successful_poll_at',
          [channelId, recordedAt],
        );
      }),
    ),
  );

const withDaemonDatabase = <A, E>(
  stateDirectory: string,
  use: (
    resource: Extract<
      Effect.Success<ReturnType<typeof openSqliteProductDatabase>>,
      { readonly kind: 'healthy' }
    >,
    access: MessagingCoordinationAccess,
  ) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: path.join(stateDirectory, 'product.sqlite'),
          busyTimeoutMs: 2_000,
        });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        return yield* use(resource, {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        });
      }),
    ),
  );

const commitTapBeforeNextTick = (
  stateDirectory: string,
  readings: () => {
    readonly wallClockMilliseconds: number;
    readonly monotonicMilliseconds: number;
  },
) => {
  const epoch = textField(
    readDaemonRow(
      stateDirectory,
      'SELECT monotonic_epoch FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
    ),
    'monotonic_epoch',
  );
  const runtimeInstanceId = currentRuntimeInstanceId(stateDirectory);
  return withDaemonDatabase(stateDirectory, (resource, access) => {
    const clock: TrustedClockResource = {
      monotonicEpoch: () => Effect.succeed(monotonicEpoch(epoch)),
      monotonicNow: () => Effect.sync(() => readings().monotonicMilliseconds),
      wallClockNow: () => Effect.sync(() => readings().wallClockMilliseconds),
      withCheckpoint(observe) {
        return observe(() => this.readCheckpoint());
      },
      readCheckpoint: () =>
        Effect.die(new Error('the poll commit reads the checkpoint in its write')),
    };
    return makeMessagingChannelPrograms({
      resource,
      access: {
        ...access,
        execute: (context, sql, parameters) => {
          expect(sql, 'the poll commit never records trusted time').not.toContain(
            'stendar_lifecycle_trusted_time_checkpoints',
          );
          access.execute(context, sql, parameters);
        },
      },
      clock,
      custody: {
        importBearer: () => Effect.die(new Error('a poll commit never imports a bot token')),
        deleteHandle: () => Effect.die(new Error('a poll commit never deletes a bot token')),
        listHandles: () => Effect.die(new Error('a poll commit never lists bot tokens')),
      },
      checkBot: () => Effect.die(new Error('a poll commit never checks the bot')),
      clearButtons: () => Effect.die(new Error('a poll commit never clears buttons')),
      sessions: {
        resource,
        consumeDecisionChallenge: () => {
          throw new Error('a tap never consumes a decision challenge');
        },
      },
      runtimeInstanceId,
    }).commitPollBatch({
      channelId,
      lastUpdateId: null,
      startCodes: [],
      taps: [
        {
          kind: 'decision',
          callbackQueryId: TelegramCallbackQueryIdSchema.parse('query-pre-resume'),
          platformUserId: TelegramUserIdSchema.parse(enrolledTelegramUser),
          chatId: TelegramChatIdSchema.parse(enrolledTelegramUser),
          messageId: TelegramMessageIdSchema.parse(52),
          reference: tappedReference,
        },
      ],
    });
  });
};

const referenceState = (
  stateDirectory: string,
  id: string = referenceId,
): Readonly<Record<string, unknown>> =>
  readDaemonRow(
    stateDirectory,
    `SELECT state FROM stendar_authority_messaging_references WHERE reference_id = '${id}'`,
  );

describe('trusted-time discontinuity and messaging decision references in the composed daemon', () => {
  it('keeps a pending messaging reference through an ordinary tick and retires it on the tick that observes a host resume', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory);
    await controlled.runTick();
    const afterOrdinaryTick = referenceState(daemon.stateDirectory);

    controlled.advanceWithoutTicks(61_000);
    await controlled.runTick();

    expect(afterOrdinaryTick).toEqual({ state: 'pending' });
    expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'retired' });
  }, 120_000);

  it('retries the retirement a host resume owes on the next tick when its write hits a storage fault', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory);
    const fault = failReferenceRetirement(daemon.stateDirectory);
    try {
      controlled.advanceWithoutTicks(61_000);
      await controlled.runTick();
    } finally {
      fault.end();
    }
    const afterFault = referenceState(daemon.stateDirectory);

    await controlled.runTick();

    expect(afterFault).toEqual({ state: 'pending' });
    expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'retired' });
  }, 120_000);

  it('answers a tap on a pre-resume reference as retired when it commits after a failed retirement and before the next tick, while the checkpoint has advanced, and the next tick retires it', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory, {
      referenceId,
      hash: messagingReferenceHash(tappedReference),
      runtimeInstanceId: currentRuntimeInstanceId(daemon.stateDirectory),
      channel: 'new',
    });
    await controlled.runTick();
    const fault = failReferenceRetirement(daemon.stateDirectory);
    try {
      controlled.advanceWithoutTicks(61_000);
      await controlled.runTick();
    } finally {
      fault.end();
    }
    const resumeTick = controlled.readings().wallClockMilliseconds;
    const checkpointAfterFailedRetirement = storedCheckpointWallClock(daemon.stateDirectory);
    await confirmAndRecordPoll(daemon.stateDirectory, controlled.readings());

    const checkpointSql =
      'SELECT * FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1';
    const checkpointBeforePoll = readDaemonRow(daemon.stateDirectory, checkpointSql);
    const committed = await commitTapBeforeNextTick(daemon.stateDirectory, controlled.readings);
    expect(readDaemonRow(daemon.stateDirectory, checkpointSql)).toEqual(checkpointBeforePoll);
    await controlled.runTick();

    expect(checkpointAfterFailedRetirement).toBe(resumeTick);
    expect(committed).toMatchObject({
      kind: 'committed',
      taps: [{ callbackQueryId: 'query-pre-resume', result: { kind: 'reference_retired' } }],
    });
    expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'retired' });
  }, 120_000);

  it('logs one warning with the error tag for each tick whose owed retirement fails', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory);
    await controlled.runTick();
    const fault = failReferenceRetirement(daemon.stateDirectory);
    try {
      controlled.advanceWithoutTicks(61_000);
      await controlled.runTick();
      await controlled.runTick();
    } finally {
      fault.end();
    }
    const warningsDuringFault = retirementFailureWarnings(daemon);
    await controlled.runTick();

    expect(warningsDuringFault).toHaveLength(2);
    expect(
      warningsDuringFault.every((warning) => warning.includes('StorageTransactionError')),
    ).toBe(true);
    expect(retirementFailureWarnings(daemon)).toHaveLength(2);
  }, 120_000);

  it('keeps recording the trusted clock checkpoint on each tick while the retirement a host resume owes keeps failing', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory);
    await controlled.runTick();
    const recorded: { readonly tick: number; readonly stored: unknown }[] = [];
    const fault = failReferenceRetirement(daemon.stateDirectory);
    try {
      controlled.advanceWithoutTicks(61_000);
      for (let tick = 1; tick <= 3; tick += 1) {
        await controlled.runTick();
        recorded.push({
          tick: controlled.readings().wallClockMilliseconds,
          stored: storedCheckpointWallClock(daemon.stateDirectory),
        });
      }
    } finally {
      fault.end();
    }

    expect(recorded.map(({ stored }) => stored)).toEqual(recorded.map(({ tick }) => tick));
    expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'pending' });
  }, 120_000);

  it('keeps a fresh human session and completes a new login on later ticks while the retirement a host resume owes keeps failing', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    const human = await authenticateHuman(daemon, 'global');
    insertPendingMessagingReference(daemon.stateDirectory);
    await controlled.runTick();
    const fault = failReferenceRetirement(daemon.stateDirectory);
    try {
      controlled.advanceWithoutTicks(61_000);
      await controlled.runTick();
      const fresh = await loginHuman(daemon, human.humanId);
      await controlled.runTick();
      await controlled.runTick();
      const selfRead = await invokeOperation(
        daemon,
        fresh.privateKey,
        fresh.session,
        'identity.self.read',
        {},
        'self-during-retirement-fault',
      );
      const later = await loginHuman(daemon, human.humanId);
      const laterSelfRead = await invokeOperation(
        daemon,
        later.privateKey,
        later.session,
        'identity.self.read',
        {},
        'self-after-later-login',
      );

      expect(selfRead).toMatchObject({ kind: 'normalized-result' });
      expect(laterSelfRead).toMatchObject({ kind: 'normalized-result' });
      expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'pending' });
    } finally {
      fault.end();
    }
  }, 120_000);

  it('keeps a reference issued after a host resume pending through later ticks', async () => {
    const controlled = await startControlledDaemon();
    const { daemon } = controlled;
    insertPendingMessagingReference(daemon.stateDirectory);
    await controlled.runTick();
    controlled.advanceWithoutTicks(61_000);
    await controlled.runTick();
    const issuedAfterResume = `mrf_${'2'.repeat(32)}`;
    insertPendingMessagingReference(daemon.stateDirectory, {
      referenceId: issuedAfterResume,
      hash: 'b'.repeat(64),
      runtimeInstanceId: currentRuntimeInstanceId(daemon.stateDirectory),
      channel: 'existing',
    });

    await controlled.runTick();
    await controlled.runTick();

    expect(referenceState(daemon.stateDirectory)).toEqual({ state: 'retired' });
    expect(referenceState(daemon.stateDirectory, issuedAfterResume)).toEqual({
      state: 'pending',
    });
  }, 120_000);

  it('retires a pre-restart reference on the restarted daemon first tick when the first daemon stopped while the retirement a host resume owed kept failing', async () => {
    const layout = temporaryLayout();
    const first = await startControlledDaemon(layout);
    insertPendingMessagingReference(first.daemon.stateDirectory);
    await first.runTick();
    const fault = failReferenceRetirement(first.daemon.stateDirectory);
    try {
      first.advanceWithoutTicks(61_000);
      await first.runTick();
      await first.daemon.stop();
    } finally {
      fault.end();
    }
    const beforeRestart = referenceState(layout.stateDirectory);

    const restarted = await startControlledDaemon(layout);
    await restarted.runTick();

    expect(beforeRestart).toEqual({ state: 'pending' });
    expect(referenceState(restarted.daemon.stateDirectory)).toEqual({ state: 'retired' });
  }, 120_000);
});
