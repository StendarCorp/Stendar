import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { Cause, Effect, Exit } from 'effect';
import { productionDaemonProgram } from 'local-runtime/composition';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  VERIFICATION_VENUE_STATE_FILE,
  VerificationVenueConfigurationSchema,
  verificationVenueConfigurationDigest,
} from '@stendar/verification-venue';
import {
  coinbaseFixtureStateDirectory,
  runVerificationEntry,
  venueEntry,
  verificationVenueAssembly,
} from '../src/entrypoint.js';
import { readTelegramFixtureRecord } from '../src/telegram/index.js';
import {
  admissionDescriptorPair,
  authenticateHuman,
  cleanupCompositionHarness,
  enrollmentAdmission,
  invokeOperation,
  recordedDaemonLog,
  startInProcessDaemon,
  temporaryLayout,
  unlockedEnv,
  type CompositionLayout,
  type DaemonEndpoints,
} from '../../../apps/local-runtime/tests/redesign/composition-harness.js';
import { matching } from '../../../tests/matchers.js';

const repositoryRoot = path.resolve(import.meta.dirname, '../../..');
const configurationVariable = 'STENDAR_VERIFICATION_VENUE_CONFIG';
const readinessPattern = /"msg":"runtime ready ([^"\s]+)"/u;
const readinessTimeoutMs = 90_000;

const venueConfiguration = {
  revision: 'verification-venue-config.v1',
  accounts: [
    {
      accountId: 'venue-account-1',
      cash: [{ asset: 'USD', amount: '1000' }],
      holdings: [{ asset: 'VTK', quantity: '5' }],
    },
  ],
  instruments: [{ baseAsset: 'VTK', quoteAsset: 'USD', bid: '0.99', ask: '1.01' }],
  feePerFill: '0.05',
  maximumFillsPerOrder: 4,
};

const venueFile = (layout: CompositionLayout, content: string): string => {
  const filePath = path.join(layout.root, 'venue.json');
  writeFileSync(filePath, content);
  return filePath;
};

const parsedVenueConfiguration = () =>
  VerificationVenueConfigurationSchema.parse(venueConfiguration);

const capturedStderr = (): CapturedLines => {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  });
  return {
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0),
  };
};

interface CapturedLines {
  readonly lines: () => readonly string[];
}

const readyEndpoints = (
  layout: CompositionLayout,
  entry: {
    readonly daemonLog: CapturedLines;
    readonly stderr: CapturedLines;
    readonly running: Promise<number>;
  },
): Promise<Omit<DaemonEndpoints, 'admission'>> =>
  new Promise((resolve, reject) => {
    const { daemonLog, stderr, running } = entry;
    const deadline = Date.now() + readinessTimeoutMs;
    let settled = false;
    const capturedOutput = () => [...stderr.lines(), ...daemonLog.lines()].join('\n');
    void running.then((code) => {
      if (settled) return;
      settled = true;
      reject(new Error(`verification entry ended with ${code}\n${capturedOutput()}`));
    });
    const poll = (): void => {
      if (settled) return;
      const match = daemonLog
        .lines()
        .map((line) => readinessPattern.exec(line))
        .find((candidate) => candidate !== null);
      const runtimeSocket = match?.[1];
      if (runtimeSocket !== undefined) {
        settled = true;
        resolve({
          runtimeSocket: runtimeSocket.replace('<state>', layout.stateDirectory),
          trustRecordPath: path.join(layout.configDirectory, 'installation-trust.json'),
          stateDirectory: layout.stateDirectory,
          configDirectory: layout.configDirectory,
        });
        return;
      }
      if (Date.now() > deadline) {
        settled = true;
        reject(new Error(`verification entry was not ready\n${capturedOutput()}`));
        return;
      }
      setTimeout(poll, 50);
    };
    poll();
  });

const digestDirectory = (directory: string): readonly { path: string; sha256: string }[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const relativePath = path.relative(directory, path.join(entry.parentPath, entry.name));
      return {
        path: relativePath,
        sha256: createHash('sha256')
          .update(readFileSync(path.join(directory, relativePath)))
          .digest('hex'),
      };
    })
    .filter((entry) => !entry.path.startsWith(path.join('state', 'occupancy.sqlite')))
    .sort((left, right) => left.path.localeCompare(right.path));

const registrationInventory = z.looseObject({
  registrations: z.array(z.looseObject({ namespace: z.string() })),
});

const inventoryWithoutVenueEntry = (): unknown => {
  const inventory: unknown = JSON.parse(
    readFileSync(
      path.join(repositoryRoot, 'apps/local-runtime/.generated/registration-inventory.json'),
      'utf8',
    ),
  );
  const parsed = registrationInventory.parse(inventory);
  return {
    ...parsed,
    registrations: parsed.registrations.filter(
      (registration) => registration.namespace !== 'binding.verification-venue',
    ),
  };
};

const compositionFailure = (exit: Exit.Exit<unknown, unknown>): unknown =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupCompositionHarness();
});

describe('the Coinbase fixture state directory', () => {
  it('follows the install profile record the daemon reads when no state directory variable is set', () => {
    const layout = temporaryLayout();
    const recorded = path.join(layout.root, 'stendar', 'state');
    writeFileSync(
      path.join(layout.configDirectory, 'install-profile.json'),
      `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: recorded })}\n`,
    );
    const { STENDAR_LOCAL_RUNTIME_STATE_DIR: _state, ...env } = layout.env;

    expect(coinbaseFixtureStateDirectory({ platform: 'linux', env })).toBe(recorded);
  });
});

describe('verification daemon entrypoint configuration', () => {
  const runRejected = async (layout: CompositionLayout, env: NodeJS.ProcessEnv) => {
    const stderr = capturedStderr();
    const code = await runVerificationEntry({ env, signal: new AbortController().signal });
    vi.restoreAllMocks();
    return {
      code,
      stderr: stderr.lines(),
      stateEntries: readdirSync(layout.stateDirectory),
      configEntries: readdirSync(layout.configDirectory),
    };
  };

  const rejectedWith = (reason: string) => ({
    code: 1,
    stderr: [`VenueConfigurationInvalid ${reason}`],
    stateEntries: [],
    configEntries: ['custody.json'],
  });

  it('rejects an unset, empty, or relative configuration variable as missing and leaves the state directory empty', async () => {
    const layout = temporaryLayout();
    expect(await runRejected(layout, layout.env)).toEqual(rejectedWith('missing'));
    expect(await runRejected(layout, { ...layout.env, [configurationVariable]: '' })).toEqual(
      rejectedWith('missing'),
    );
    expect(
      await runRejected(layout, { ...layout.env, [configurationVariable]: 'venue.json' }),
    ).toEqual(rejectedWith('missing'));
  });

  it('rejects an absent or oversized configuration file as unreadable and leaves the state directory empty', async () => {
    const layout = temporaryLayout();
    expect(
      await runRejected(layout, {
        ...layout.env,
        [configurationVariable]: path.join(layout.root, 'absent.json'),
      }),
    ).toEqual(rejectedWith('unreadable'));
    const oversized = venueFile(layout, JSON.stringify(venueConfiguration).padEnd(65_537, ' '));
    expect(
      await runRejected(layout, { ...layout.env, [configurationVariable]: oversized }),
    ).toEqual(rejectedWith('unreadable'));
  });

  it('rejects configuration content that is not JSON as malformed and leaves the state directory empty', async () => {
    const layout = temporaryLayout();
    const malformed = venueFile(layout, '{"revision":');
    expect(
      await runRejected(layout, { ...layout.env, [configurationVariable]: malformed }),
    ).toEqual(rejectedWith('malformed'));
  });

  it('rejects JSON the venue configuration schema refuses as schema and leaves the state directory empty', async () => {
    const layout = temporaryLayout();
    const refused = venueFile(
      layout,
      JSON.stringify({ ...venueConfiguration, revision: 'verification-venue-config.v0' }),
    );
    expect(await runRejected(layout, { ...layout.env, [configurationVariable]: refused })).toEqual(
      rejectedWith('schema'),
    );
  });
});

describe('verification daemon entrypoint readiness', () => {
  it('finds the runtime socket in the ready line the production daemon logger writes with the state directory redacted', async () => {
    const layout = temporaryLayout();
    const daemonLog = recordedDaemonLog(layout);
    const runtimeSocket = path.join(layout.stateDirectory, 'ipc', 'runtime.sock');
    daemonLog.logger.info(`runtime ready ${runtimeSocket}`);

    expect(daemonLog.lines().join('\n')).toContain('runtime ready <state>/ipc/runtime.sock');
    expect(
      await readyEndpoints(layout, {
        daemonLog,
        stderr: { lines: () => [] },
        running: new Promise(() => undefined),
      }),
    ).toMatchObject({ runtimeSocket });
  });
});

describe('verification daemon entrypoint lineage', () => {
  it('boots a fresh verification lineage with exchange execution active and audits the configuration digest once', async () => {
    const layout = temporaryLayout();
    const content = JSON.stringify(venueConfiguration);
    const configurationPath = venueFile(layout, content);
    const stderr = capturedStderr();
    const daemonLog = recordedDaemonLog(layout);
    const controller = new AbortController();
    const { client, daemonSide } = await admissionDescriptorPair();
    const admission = enrollmentAdmission(client);
    const running = runVerificationEntry({
      env: { ...unlockedEnv(layout.env), [configurationVariable]: configurationPath },
      signal: controller.signal,
      enrollmentAdmission: daemonSide,
      logger: daemonLog.logger,
    });
    const endpoints = {
      ...(await readyEndpoints(layout, { daemonLog, stderr, running })),
      admission,
    };

    const human = await authenticateHuman(endpoints);
    const status = await invokeOperation(
      endpoints,
      human.privateKey,
      human.session,
      'lifecycle.status',
      {},
      'verification-entry-status',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: {
        families: matching.arrayContaining([
          { family: 'exchange-execution', status: 'active', restoringUnit: null },
        ]),
      },
    });
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      readonly: true,
    });
    const assembled = database
      .prepare(
        "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'lifecycle.execution-binding.assembled'",
      )
      .all() as { readonly evidence_json: string }[];
    database.close();
    expect(assembled).toHaveLength(1);
    expect(JSON.parse(assembled[0]?.evidence_json ?? 'null')).toMatchObject({
      bindingId: 'verification-venue',
      configurationDigest: verificationVenueConfigurationDigest(
        VerificationVenueConfigurationSchema.parse(JSON.parse(content)),
      ),
      executionPosture: 'verification_fixture',
    });

    controller.abort();
    expect(await running).toBe(0);
    expect(existsSync(path.join(layout.stateDirectory, VERIFICATION_VENUE_STATE_FILE))).toBe(true);
  }, 180_000);

  it('boots a fresh verification lineage whose product database has the M5 capability-controls and valuation-settings tables', async () => {
    const layout = temporaryLayout();
    const configurationPath = venueFile(layout, JSON.stringify(venueConfiguration));
    const stderr = capturedStderr();
    const daemonLog = recordedDaemonLog(layout);
    const controller = new AbortController();
    const running = runVerificationEntry({
      env: { ...unlockedEnv(layout.env), [configurationVariable]: configurationPath },
      signal: controller.signal,
      logger: daemonLog.logger,
    });
    await readyEndpoints(layout, { daemonLog, stderr, running });

    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'), {
      readonly: true,
    });
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('stendar_authority_capability_controls', 'stendar_authority_valuation_settings') ORDER BY name",
      )
      .all();
    database.close();

    controller.abort();
    expect(await running).toBe(0);
    expect(tables).toEqual([
      { name: 'stendar_authority_capability_controls' },
      { name: 'stendar_authority_valuation_settings' },
    ]);
  }, 180_000);

  it('reports a verification start without the unlock passphrase as a protected-secret-custody startup exit instead of waiting for readiness', async () => {
    const layout = temporaryLayout();
    const stderr = capturedStderr();
    const daemonLog = recordedDaemonLog(layout);
    const running = runVerificationEntry({
      env: {
        ...layout.env,
        [configurationVariable]: venueFile(layout, JSON.stringify(venueConfiguration)),
      },
      signal: new AbortController().signal,
      logger: daemonLog.logger,
    });

    await expect(readyEndpoints(layout, { daemonLog, stderr, running })).rejects.toThrow(
      'verification entry ended with 1',
    );
    expect(await running).toBe(1);
    expect(stderr.lines()).toContain('DaemonStartupFailed protected-secret-custody');
    expect(daemonLog.lines().some((line) => readinessPattern.test(line))).toBe(false);
  }, 180_000);

  it('refuses a lineage first run as ordinary with LineagePostureMismatch, leaves the directory unchanged, and creates no venue state', async () => {
    const layout = temporaryLayout();
    const ordinary = await startInProcessDaemon({
      layout,
      lineagePosture: 'ordinary',
      executionBindings: [],
    });
    await ordinary.stop();
    const configurationPath = venueFile(layout, JSON.stringify(venueConfiguration));
    const before = digestDirectory(layout.root);
    const stderr = capturedStderr();

    const code = await runVerificationEntry({
      env: { ...unlockedEnv(layout.env), [configurationVariable]: configurationPath },
      signal: new AbortController().signal,
    });

    expect(code).toBe(1);
    expect(stderr.lines().some((line) => line.startsWith('LineagePostureMismatch'))).toBe(true);
    expect(digestDirectory(layout.root)).toEqual(before);
    expect(existsSync(path.join(layout.stateDirectory, VERIFICATION_VENUE_STATE_FILE))).toBe(false);
  }, 180_000);
});

describe('verification daemon entrypoint registration inventory', () => {
  it('fails a verification composition with UndeclaredRegistration when the registration inventory omits the venue binding entry', async () => {
    const layout = temporaryLayout();
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        registrationInventory: inventoryWithoutVenueEntry(),
        lineagePosture: 'verification_fixture',
        executionBindings: [verificationVenueAssembly(parsedVenueConfiguration())],
        additionalSnapshotEntries: [venueEntry],
      }).pipe(Effect.scoped, Effect.exit),
    );

    expect(compositionFailure(exit)).toMatchObject({
      _tag: 'UndeclaredRegistration',
      namespace: 'binding.verification-venue',
    });
  }, 180_000);

  it('fails an ordinary composition with FixtureCompositionRejected when the venue binding entry is supplied', async () => {
    const layout = temporaryLayout();
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        lineagePosture: 'ordinary',
        executionBindings: [],
        additionalSnapshotEntries: [venueEntry],
      }).pipe(Effect.scoped, Effect.exit),
    );

    expect(compositionFailure(exit)).toMatchObject({
      _tag: 'FixtureCompositionRejected',
      entry: 'tooling/verification-venue/src/binding.ts',
    });
  }, 180_000);
});

const telegramConfigurationVariable = 'STENDAR_VERIFICATION_TELEGRAM_CONFIG';
const fixtureBotToken = `7000002:AAH${'r'.repeat(32)}`;

const telegramConfiguration = {
  bot: {
    id: 7_000_002,
    firstName: 'Verification bot',
    username: 'stendar_verification_bot',
    tokenSha256: [createHash('sha256').update(fixtureBotToken).digest('hex')],
  },
  users: [{ name: 'enrolled', id: 4_300_001, firstName: 'Ada' }],
};

const connectThroughEntry = async (
  layout: CompositionLayout,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly connect: unknown; readonly stop: () => Promise<number> }> => {
  const stderr = capturedStderr();
  const daemonLog = recordedDaemonLog(layout);
  const controller = new AbortController();
  const { client, daemonSide } = await admissionDescriptorPair();
  const admission = enrollmentAdmission(client);
  const running = runVerificationEntry({
    env,
    signal: controller.signal,
    enrollmentAdmission: daemonSide,
    logger: daemonLog.logger,
  });
  const endpoints = {
    ...(await readyEndpoints(layout, { daemonLog, stderr, running })),
    admission,
  };
  const human = await authenticateHuman(endpoints);
  const connect = await invokeOperation(
    endpoints,
    human.privateKey,
    human.session,
    'messaging.channel.connect',
    { botToken: fixtureBotToken },
    'verification-entry-messaging-connect',
  );
  return {
    connect,
    stop: () => {
      controller.abort();
      return running;
    },
  };
};

describe('verification daemon entrypoint Telegram fixture', () => {
  it('composes the Bot API fixture as the telegram transport when the Telegram configuration is set, so connect reaches the fixture', async () => {
    const layout = temporaryLayout();
    const telegramPath = path.join(layout.root, 'telegram.json');
    writeFileSync(telegramPath, JSON.stringify(telegramConfiguration));
    const { connect, stop } = await connectThroughEntry(layout, {
      ...unlockedEnv(layout.env),
      [configurationVariable]: venueFile(layout, JSON.stringify(venueConfiguration)),
      [telegramConfigurationVariable]: telegramPath,
    });
    expect(connect).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'started', botUsername: 'stendar_verification_bot' },
    });
    const record = await Effect.runPromise(readTelegramFixtureRecord(layout.stateDirectory));
    expect(record.requests.map((request) => request.method).slice(0, 2)).toEqual([
      'getMe',
      'getWebhookInfo',
    ]);
    expect(JSON.stringify(record)).not.toContain(fixtureBotToken);
    expect(await stop()).toBe(0);
  }, 180_000);

  it('fails a verification start whose Telegram configuration the fixture schema refuses', async () => {
    const layout = temporaryLayout();
    const telegramPath = path.join(layout.root, 'telegram.json');
    writeFileSync(telegramPath, JSON.stringify({ ...telegramConfiguration, users: [] }));
    const stderr = capturedStderr();
    const code = await runVerificationEntry({
      env: {
        ...layout.env,
        [configurationVariable]: venueFile(layout, JSON.stringify(venueConfiguration)),
        [telegramConfigurationVariable]: telegramPath,
      },
    });
    expect(code).toBe(1);
    expect(stderr.lines().join('\n')).toContain('TelegramConfigurationInvalid');
  }, 180_000);
});
