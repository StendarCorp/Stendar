import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connect as connectTls } from 'node:tls';
import { build } from 'esbuild';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL } from '@stendar/client-protocol';
import { defineOperation } from '@stendar/control/contracts';
import type { ProgramLayout } from '@stendar/control/resources/packaged';
import {
  OperationIdSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { lifecyclePlaceholderOperations } from '@stendar/control/lifecycle/assembly';
import { ExecutionUncertain } from '@stendar/control/actions';
import { holdingFailures } from '@stendar/control/coordination/outcome-recording';
import { createInstallationTrustRecordReader } from '@stendar/client-protocol/installation';
import { locateInstallationEndpoint } from '../../../../interfaces/cli/src/integration/index.ts';
import {
  encryptedFileProtectedSecretCustody,
  encryptScryptAesGcmPayload,
  installationCustodyScope,
} from '../../src/adapters/configured-protected-secret-custody.js';
import { fixtureHandlerUnder } from '../fixtures/redesign/client-protocol-fixture.js';
import {
  DaemonPathsInvalid,
  DaemonStartupFailed,
  FixtureCompositionRejected,
  PRODUCTION_SHUTDOWN_BOUND_MS,
  UndeclaredRegistration,
  checkCompositionRegistrations,
  createRuntimeLogger,
  entrypointGraphViolations,
  loadToolingRoots,
  productionDaemonProgram,
  resolveDaemonLayout,
} from '../../src/composition/daemon.js';
import {
  admissionDescriptorPair,
  requestedAdmission,
  authedClient,
  authenticateHuman,
  loginHuman,
  cleanupCompositionHarness,
  completionSignature,
  custodyPassphrase,
  decideControlChange,
  directories,
  executableEntry,
  ignoredToken,
  invokeOperation,
  invokeSecret,
  pinnedClient,
  rawPublicKey,
  emittedRegistrationInventory,
  recordOf,
  registrationInventoryWithout,
  repositoryRoot,
  secret,
  spawnUnlockedDaemon,
  startDaemon,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  unlockedEnv,
  type CompositionLayout,
} from './composition-harness.js';
import { daemonLogs } from './daemon-logs.js';
import { recordingExecutionBindingAssembly } from './exchange-lifecycle-binding.js';
import { Secret } from '@stendar/control/resources';
import { matching } from '../../../../tests/matchers.js';

const writeImportFixture = (target: string, importedName: string): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-entry-import-'));
  directories.push(directory);
  const fixturePath = path.join(directory, 'entry-import-fixture.ts');
  const relative = path.relative(directory, target).split('\\').join('/');
  const specifier = relative.startsWith('.') ? relative : `./${relative}`;
  writeFileSync(
    fixturePath,
    `import { ${importedName} } from ${JSON.stringify(specifier)};\nexport const importedEntry = ${importedName};\n`,
  );
  return fixturePath;
};

const fixtureRoot = 'apps/local-runtime/tests/fixtures';

afterEach(() => cleanupCompositionHarness());

const relativeInputs = (inputs: readonly string[]): string[] =>
  inputs.map((entry) => {
    const normalized = entry.split('\\').join('/');
    if (!path.isAbsolute(normalized)) return normalized;
    return path.relative(repositoryRoot, normalized).split('\\').join('/');
  });

const graphInputs = async (entry: string): Promise<readonly string[]> => {
  const result = await build({
    absWorkingDir: repositoryRoot,
    entryPoints: [entry],
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    write: false,
    metafile: true,
  });
  return relativeInputs(Object.keys(result.metafile.inputs));
};

const postWithoutCredential = async (
  socketPath: string,
  trustRecordPath: string,
  body: string,
): Promise<{ readonly status: number; readonly body: unknown }> => {
  const record = await Effect.runPromise(
    createInstallationTrustRecordReader(trustRecordPath).read(),
  );
  return new Promise((resolve, reject) => {
    const socket = connectTls({
      path: socketPath,
      servername: 'stendar.localhost',
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [CLIENT_PROTOCOL_TLS_APPLICATION_PROTOCOL],
      rejectUnauthorized: false,
    });
    const chunks: Buffer[] = [];
    const fail = (cause: unknown) => {
      socket.destroy();
      reject(cause);
    };
    socket.once('error', fail);
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(true);
        const fingerprint = createHash('sha256')
          .update(new X509Certificate(peer.raw).publicKey.export({ type: 'spki', format: 'der' }))
          .digest('hex');
        if (fingerprint !== record.publicKeyFingerprint) {
          throw new Error('installation certificate does not match the trust record');
        }
        const bytes = Buffer.from(body);
        socket.end(
          [
            'POST /stendar/v1/invocations HTTP/1.1',
            'Host: stendar.localhost',
            'Content-Type: application/json',
            `Content-Length: ${String(bytes.byteLength)}`,
            'Stendar-Protocol-Major: 1',
            'Connection: close',
            '',
            bytes.toString(),
          ].join('\r\n'),
        );
      } catch (cause) {
        fail(cause);
      }
    });
    socket.once('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const separator = raw.indexOf('\r\n\r\n');
      const status = Number(/^HTTP\/1\.1 ([0-9]{3}) /u.exec(raw)?.[1]);
      try {
        resolve({ status, body: JSON.parse(raw.slice(separator + 4)) as unknown });
      } catch (cause) {
        reject(cause);
      }
    });
  });
};

const treeContains = (directory: string, needle: string): boolean => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (treeContains(full, needle)) return true;
      continue;
    }
    if (!entry.isFile()) continue;
    if (readFileSync(full).includes(Buffer.from(needle))) return true;
  }
  return false;
};

const writeEncryptedCustodyRecord = async (
  layout: CompositionLayout,
  record: Readonly<Record<string, unknown>>,
): Promise<void> => {
  const payload = await encryptScryptAesGcmPayload({
    passphrase: Secret.fromText(custodyPassphrase),
    plaintext: JSON.stringify({
      [`${installationCustodyScope(layout.stateDirectory)}/protected-secret-custody:installation-identity`]:
        JSON.stringify(record),
    }),
  });
  writeFileSync(
    layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '',
    `${JSON.stringify(payload)}\n`,
    {
      mode: 0o600,
    },
  );
};

const installationIdentityPublicKeyPem = async (layout: CompositionLayout): Promise<string> => {
  const configured = encryptedFileProtectedSecretCustody({
    filePath: layout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE ?? '',
    passphrase: Secret.fromText(custodyPassphrase),
    installationScope: installationCustodyScope(layout.stateDirectory),
  });
  return (await Effect.runPromise(configured.custody.exportPublicMaterial('installation-identity')))
    .publicKeyPem;
};

const withProductDatabase = <A>(
  layout: CompositionLayout,
  operation: (database: Database.Database) => A,
): A => {
  const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'));
  try {
    database.pragma('busy_timeout = 2000');
    return operation(database);
  } finally {
    database.close();
  }
};

const publicKeyFingerprint = (publicKeyPem: string): string =>
  createHash('sha256')
    .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
    .digest('hex');

const sourceProgramLayout = {
  kind: 'source',
  root: path.resolve(repositoryRoot),
} as const satisfies ProgramLayout;

const releaseProgramLayout = {
  kind: 'release',
  program: '/opt/stendar-0.1.0-beta.3/bin/stendar',
  shipped: { kind: 'release', root: '/opt/stendar-0.1.0-beta.3' },
} as const satisfies ProgramLayout;

const failureError = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (Exit.isSuccess(exit)) return undefined;
  return Cause.squash(exit.cause);
};

const annotatedLogMessage = 'composition test binding annotated log';

const daemonLogContexts = async (
  annotationSets: readonly Readonly<Record<string, unknown>>[],
): Promise<readonly unknown[]> => {
  const { assembly } = recordingExecutionBindingAssembly({
    bindingId: 'annotated-log-binding',
    executionPosture: 'verification_fixture',
  });
  const daemon = await startInProcessDaemon({
    layout: temporaryLayout(),
    lineagePosture: 'verification_fixture',
    executionBindings: [
      {
        ...assembly,
        acquire: (input) =>
          Effect.andThen(
            Effect.forEach(annotationSets, (annotations, index) =>
              Effect.logWarning(`${annotatedLogMessage} ${String(index)}`).pipe(
                Effect.annotateLogs(annotations),
              ),
            ),
            assembly.acquire(input),
          ),
      },
    ],
  });
  const entries = daemon.logLines().map((line) => recordOf(JSON.parse(line) as unknown));
  return annotationSets.map((_annotations, index) => {
    const matching = entries.filter(
      (entry) => entry?.msg === `${annotatedLogMessage} ${String(index)}`,
    );
    expect(matching).toHaveLength(1);
    return matching[0]?.context;
  });
};

const idDigits = (digit: string): string => digit.repeat(32);

describe('production composition root', () => {
  it('a process that has built the daemon program keeps its JavaScript heap within 100 MB of its live data under sustained allocation churn', () => {
    const daemonUrl = new URL('../../src/composition/daemon.ts', import.meta.url).href;
    const output = execFileSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--expose-gc',
        '--input-type=module',
        '--eval',
        `
          const { productionDaemonProgram } = await import(${JSON.stringify(daemonUrl)});
          productionDaemonProgram();
          const recent = Array.from({ length: 64 }, () => null);
          globalThis.gc();
          const live = process.memoryUsage().heapUsed;
          let peak = live;
          for (let round = 0; round < 3_000; round += 1) {
            recent[round % recent.length] = Array.from({ length: 2_000 }, (_, index) => ({ index, name: 'row-' + round + '-' + index }));
            peak = Math.max(peak, process.memoryUsage().heapUsed);
          }
          process.stdout.write(JSON.stringify({ live, peak }));
        `,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    );
    const { live, peak } = z
      .object({ live: z.number(), peak: z.number() })
      .parse(JSON.parse(output));

    expect(peak - live).toBeLessThan(100 * 1024 * 1024);
  }, 90_000);

  it('locates the same installation paths as the client and ignores a daemon token', () => {
    const home = '/home/stendar';
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      XDG_CONFIG_HOME: '/xdg/config',
      XDG_STATE_HOME: '/xdg/state',
      STENDAR_LOCAL_RUNTIME_TOKEN: ignoredToken,
    };
    const withoutToken = { ...env };
    delete withoutToken.STENDAR_LOCAL_RUNTIME_TOKEN;
    const located = locateInstallationEndpoint({ platform: 'linux', env });
    const layout = resolveDaemonLayout({ platform: 'linux', env });
    const ignored = resolveDaemonLayout({ platform: 'linux', env: withoutToken });
    expect(located.kind).toBe('located');
    expect(layout.kind).toBe('located');
    expect(ignored.kind).toBe('located');
    if (located.kind !== 'located' || layout.kind !== 'located' || ignored.kind !== 'located') {
      throw new Error('installation layout was not located');
    }
    expect(layout.trustRecordPath).toBe(located.trustRecordPath);
    expect(layout.socketPath).toBe(located.socketPath);
    expect(layout.productDatabasePath).toBe('/xdg/state/stendar-dev/product.sqlite');
    expect(layout.ipcDirectory).toBe('/xdg/state/stendar-dev/ipc');
    expect(ignored).toEqual(layout);
    expect(JSON.stringify(layout)).not.toContain(ignoredToken);
  });

  it('reports a fixture that imports a file under the fixture root', async () => {
    const fixtureEntry = `${fixtureRoot}/redesign/installation-certificate-v1.ts`;
    const fixture = await graphInputs(
      writeImportFixture(
        path.join(repositoryRoot, fixtureEntry),
        'installationCertificateV1DerHex',
      ),
    );
    expect(
      entrypointGraphViolations({ inputs: fixture, toolingRoots: loadToolingRoots(), fixtureRoot }),
    ).toContain(fixtureEntry);
  });

  it('keeps every tooling root out of the executable entry graph and reports a fixture that imports the verification venue', async () => {
    const toolingRoots = loadToolingRoots();
    const production = await graphInputs(executableEntry);
    const fixture = await graphInputs(
      writeImportFixture(
        path.join(repositoryRoot, 'tooling/verification-venue/src/index.ts'),
        'openVerificationVenue',
      ),
    );
    expect(toolingRoots).toContain('tooling/verification-venue');
    expect(
      entrypointGraphViolations({
        inputs: production,
        toolingRoots,
        fixtureRoot,
      }),
    ).toEqual([]);
    expect(
      entrypointGraphViolations({
        inputs: fixture,
        toolingRoots,
        fixtureRoot,
      }),
    ).toContain('tooling/verification-venue/src/index.ts');
  });

  it('redacts a secret-shaped diagnostic through the runtime logger', () => {
    const secretValue = `0x${'ab'.repeat(32)}`;
    const lines: string[] = [];
    const logger = createRuntimeLogger((_level, payload) => {
      lines.push(payload);
    });
    logger.error('diagnostic', { material: secretValue });
    const written = lines.join('\n');
    expect(written).toContain('[REDACTED]');
    expect(written).not.toContain(secretValue);
    expect(written).toContain('"level":"error"');
  });

  it('forwards the allowlisted ID, error-tag and sweep annotations of a daemon Effect log to the runtime log and drops causes, messages, handles, key names, fingerprints and object annotations', async () => {
    const contexts = await daemonLogContexts([
      {
        connectionId: `con_${idDigits('a')}`,
        requestId: `cer_${idDigits('b')}`,
        secretEffectId: `sef_${idDigits('c')}`,
        error: 'ResourceUnavailable',
        sweep: 'secret_effects',
        cause: 'custody refused the delete of the stored key',
        message: 'provider said the credential was rejected',
        credentialHandle: `pcr_${idDigits('d')}`,
        keyName: 'organizations/org/apiKeys/key',
        fingerprint: idDigits('e'),
        details: { connectionId: `con_${idDigits('f')}` },
      },
      {
        channelId: `mch_${idDigits('1')}`,
        secretEffectId: `mse_${idDigits('2')}`,
        error: 'StorageTransactionError',
      },
      { sweep: 'enrollment_requests', error: 'StorageTransactionError' },
      { sweep: 'enrollment_claims', error: 'Error' },
    ]);

    expect(contexts).toStrictEqual([
      {
        connectionId: `con_${idDigits('a')}`,
        requestId: `cer_${idDigits('b')}`,
        secretEffectId: `sef_${idDigits('c')}`,
        error: 'ResourceUnavailable',
        sweep: 'secret_effects',
      },
      {
        channelId: `mch_${idDigits('1')}`,
        secretEffectId: `mse_${idDigits('2')}`,
        error: 'StorageTransactionError',
      },
      { sweep: 'enrollment_requests', error: 'StorageTransactionError' },
      { sweep: 'enrollment_claims', error: 'Error' },
    ]);
  }, 120_000);

  it('withholds an allowlisted annotation from the runtime log by name when its value is not the shape its producer writes', async () => {
    const contexts = await daemonLogContexts([
      {
        connectionId: `pcr_${idDigits('a')}`,
        secretEffectId: 'sef_short',
        channelId: `mcr_${idDigits('b')}`,
        requestId: 'list-locked',
        error: 'custody refused: key organizations/org/apiKeys/key',
        sweep: 'secret_effects_2',
      },
      {
        connectionId: 42,
        secretEffectId: { secretEffectId: `sef_${idDigits('c')}` },
        channelId: null,
        requestId: `con_${idDigits('d')}`,
        error: '',
        sweep: 'Secret_Effects',
      },
      {
        connectionId: `con_${idDigits('E')}`,
        secretEffectId: `sef_${idDigits('f')} `,
        requestId: `cer_${idDigits('1')}0`,
        error: `E${'r'.repeat(64)}`,
        sweep: `pcr_${idDigits('2')}`,
      },
      { error: `K${randomBytes(32).toString('hex').slice(1)}`, sweep: 'enrollment_secrets' },
    ]);

    expect(contexts).toStrictEqual([
      { withheldAnnotations: 'connectionId,secretEffectId,channelId,requestId,error,sweep' },
      { withheldAnnotations: 'connectionId,secretEffectId,channelId,requestId,error,sweep' },
      { withheldAnnotations: 'connectionId,secretEffectId,requestId,error,sweep' },
      { withheldAnnotations: 'error,sweep' },
    ]);
  }, 120_000);

  it('writes Unclassified for the error and its nested cause of a logged cause whose names are API-key-shaped, and never the names', async () => {
    const tag = `K${randomBytes(32).toString('hex').slice(1)}`;
    const causeName = `K${randomBytes(32).toString('hex').slice(1)}`;
    const failure = Object.assign(
      new Error('reconciliation target failed', {
        cause: Object.assign(new Error('stored fact unreadable'), { name: causeName }),
      }),
      { _tag: tag },
    );
    const logs = daemonLogs();

    await Effect.runPromise(
      Effect.logWarning('reconciliation target failed', Cause.fail(failure)).pipe(
        Effect.provide(logs.layer),
      ),
    );

    expect({
      contexts: logs.entries.map(({ context }) => context),
      named: logs.lines.filter((line) => line.includes(tag) || line.includes(causeName)),
    }).toStrictEqual({
      contexts: [{ error: 'Unclassified', errorCause: 'Unclassified' }],
      named: [],
    });
  });

  it('writes the tag of the uncertain execution that held an action to the runtime log', async () => {
    const logs = daemonLogs();

    await Effect.runPromise(
      holdingFailures(Effect.fail(new ExecutionUncertain({ reason: 'provider said nothing' })), {
        whenHeld: undefined,
        message: 'action held',
      }).pipe(Effect.provide(logs.layer)),
    );

    expect(logs.entries.map(({ context }) => context)).toStrictEqual([
      { error: 'ExecutionUncertain' },
    ]);
  });

  it('listens on no socket but the runtime socket while it waits for admission on its descriptor', async () => {
    const layout = temporaryLayout();
    const daemon = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
      { admission: 'deferred' },
    );
    const ipcDirectory = path.dirname(daemon.runtimeSocket);
    const sockets = readdirSync(ipcDirectory).filter((name) =>
      statSync(path.join(ipcDirectory, name)).isSocket(),
    );
    expect(sockets).toEqual([path.basename(daemon.runtimeSocket)]);
    expect(daemon.stderr()).toMatch(/"msg":"runtime ready [^"\s]+"/u);
  }, 180_000);

  it('reports uninitialized over TLS, refuses lifecycle.status without a credential, and reports initialized after admit, enroll, and login', async () => {
    const layout = temporaryLayout();
    const daemon = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
      { admission: 'deferred' },
    );
    expect(daemon.stderr()).toContain('"msg":"runtime ready ');
    expect(daemon.stderr()).not.toContain(ignoredToken);
    const anonymous = pinnedClient(daemon);
    await expect(
      anonymous.ceremony({ method: 'identity.enrollment.begin', payload: {} }),
    ).resolves.toEqual({
      kind: 'ceremony-result',
      method: 'identity.enrollment.begin',
      payload: { kind: 'uninitialized' },
    });
    const refused = await postWithoutCredential(
      daemon.runtimeSocket,
      daemon.trustRecordPath,
      JSON.stringify({ operationId: 'lifecycle.status' }),
    );
    expect(refused.status).toBe(401);
    expect(refused.body).toMatchObject({
      kind: 'protocol-error',
      code: 'AUTHENTICATION_REQUIRED',
    });
    const { privateKey, session } = await authenticateHuman(daemon);
    const status = await invokeOperation(
      daemon,
      privateKey,
      session,
      'lifecycle.status',
      {},
      'status-initialized',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: { enrollment: 'initialized', occupancyHeld: true, clock: 'trusted' },
    });
    const encryptedSecretsPath = path.join(layout.stateDirectory, 'protected-secrets.enc.json');
    expect(readFileSync(encryptedSecretsPath, 'utf8')).not.toContain('PRIVATE KEY');
    expect(statSync(encryptedSecretsPath).mode & 0o777).toBe(0o600);
    expect(statSync(layout.stateDirectory).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(layout.stateDirectory, 'occupancy.sqlite')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(layout.stateDirectory, 'product.sqlite')).mode & 0o777).toBe(0o600);
  }, 180_000);

  it('admits the first enrollment through the admission descriptor handed to an in-process composition and logs the inherited admission', async () => {
    const layout = temporaryLayout();
    const { client, daemonSide } = await admissionDescriptorPair();
    const lines: string[] = [];
    const fiber = Effect.runFork(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        platform: process.platform,
        logger: createRuntimeLogger((_level, payload) => {
          lines.push(payload);
        }),
        enrollmentAdmission: daemonSide,
      }).pipe(Effect.scoped),
    );
    try {
      const enrolledKey = generateKeyPairSync('ed25519');
      expect(await client.admit(rawPublicKey(enrolledKey.publicKey))).toEqual({
        kind: 'admitted',
        attemptId: matching.stringMatching(/^enr_[0-9a-f]{32}$/u),
      });
      expect(lines.some((line) => line.includes('inherited enrollment admission admitted'))).toBe(
        true,
      );
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
    }
  }, 60_000);

  it('refuses enrollment of the JSON string "\\uD800abc" with invalid-unicode and keeps the attempt open for a well-formed passphrase', async () => {
    const layout = temporaryLayout();
    const daemon = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
    );
    const { key: enrolledKey, decision } = requestedAdmission(daemon.admission);
    const admitted = await decision;
    if (admitted.kind !== 'admitted')
      throw new Error(`admission was not admitted: ${JSON.stringify(admitted)}`);
    const { attemptId } = admitted;
    const loneSurrogate: unknown = JSON.parse('"\\uD800abc"');
    const refused = await pinnedClient(daemon).ceremony({
      method: 'identity.enrollment.complete',
      payload: {
        attemptId,
        signature: Buffer.alloc(64, 7).toString('base64url'),
        secret: loneSurrogate,
        routeChoice: 'decline',
        recoveryCodeChoice: 'decline',
      },
    });
    expect(refused.payload).toEqual({ kind: 'invalid-secret', reason: 'invalid-unicode' });
    const enrolled = await pinnedClient(daemon).ceremony({
      method: 'identity.enrollment.complete',
      payload: {
        attemptId,
        signature: completionSignature(enrolledKey.privateKey, attemptId, secret),
        secret,
        routeChoice: 'decline',
        recoveryCodeChoice: 'decline',
      },
    });
    expect(recordOf(enrolled.payload)?.kind).toBe('enrolled');
  }, 180_000);

  it('drops the authenticated session when wall time moves backward', async () => {
    const layout = temporaryLayout();
    const daemon = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
    );
    const { privateKey, session } = await authenticateHuman(daemon);
    const database = new Database(path.join(layout.stateDirectory, 'product.sqlite'));
    database.pragma('busy_timeout = 2000');
    database
      .prepare(
        'UPDATE stendar_lifecycle_trusted_time_checkpoints SET wall_clock_milliseconds = wall_clock_milliseconds + 3600000 WHERE singleton = 1',
      )
      .run();
    database.close();
    await expect(
      invokeOperation(daemon, privateKey, session, 'lifecycle.status', {}, 'status-clock'),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    await expect(
      invokeOperation(daemon, privateKey, session, 'identity.self.read', {}, 'self-after-clock'),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
  }, 180_000);

  it('admits, enrolls, logs in, and reveals one audit credential once to the deciding session', async () => {
    const layout = temporaryLayout();
    const trustRecordPath = path.join(layout.configDirectory, 'installation-trust.json');
    const daemon = await startDaemon(layout.env, trustRecordPath);
    const human = await authenticateHuman(daemon, 'global');
    const self = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.self.read',
      {},
      'self-read',
    );
    expect(self.kind).toBe('normalized-result');
    expect(JSON.stringify(self)).not.toContain('verifier');
    expect(JSON.stringify(self)).not.toContain(secret);
    const listed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.credentials.list',
      {},
      'credentials-list',
    );
    expect(JSON.stringify(listed)).not.toContain('verifier');
    expect(JSON.stringify(listed)).not.toContain('salt');
    const missing = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.credential.revoke',
      { credentialId: `ncr_${'a'.repeat(32)}` },
      'revoke-missing',
    );
    expect(missing).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'rejected', reason: 'missing' },
    });
    const outside = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.control-change.create',
      {
        idempotencyKey: 'idem-outside-set',
        callerRequestId: 'caller-outside-set',
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'Reader',
          scopes: ['books.read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
      'create-outside',
      { idempotencyKey: 'idem-outside-set', requestId: 'caller-outside-set' },
    );
    expect(outside).toMatchObject({ kind: 'normalized-result', output: { kind: 'accepted' } });
    const outsideRecovery = {
      operationId: OperationIdSchema.parse('authority.control-change.create'),
      idempotencyKey: 'idem-outside-set',
      requestId: 'recover-outside-set',
    };
    const recovered = await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from(JSON.stringify(outsideRecovery)),
      'recover-outside-set',
    ).recover(outsideRecovery);
    expect(recovered.kind).toBe('record-recovered');
    const stale = await decideControlChange(daemon, human, outside, 'accepted', 'outside');
    expect(stale).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'action_stale' },
    });
    expect(JSON.stringify(stale)).not.toContain('stendar_credential_');
    const created = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.control-change.create',
      {
        idempotencyKey: 'idem-audit-read',
        callerRequestId: 'caller-audit-read',
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'Reader',
          scopes: ['audit:read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
      'create-audit-read',
      { idempotencyKey: 'idem-audit-read', requestId: 'caller-audit-read' },
    );
    const accepted = await decideControlChange(daemon, human, created, 'accepted', 'issue');
    expect(accepted).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'decided', outcome: 'accepted' },
    });
    const credentialId = textField(recordOf(recordOf(accepted)?.output), 'credentialId');
    expect(JSON.stringify(accepted)).not.toContain('stendar_credential_');
    const revealed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.issuance-secret.reveal',
      { credentialId },
      'reveal-once',
    );
    const revealedOutput = recordOf(recordOf(revealed)?.output);
    expect(revealedOutput?.kind).toBe('revealed');
    const credentialSecret = textField(revealedOutput, 'secret');
    expect(credentialSecret).toMatch(
      new RegExp(`^stendar_credential_${credentialId}_[A-Za-z0-9_-]{43}$`, 'u'),
    );
    const repeated = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.issuance-secret.reveal',
      { credentialId },
      'reveal-again',
    );
    expect(repeated).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'already_revealed', credentialId },
    });
    expect(JSON.stringify(repeated)).not.toContain(credentialSecret);
    const agentSelf = await invokeSecret(daemon, credentialSecret, 'identity.self.read', {});
    expect(agentSelf).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'self', principal: { principalKind: 'agent' } },
    });
    const agentRead = await invokeSecret(daemon, credentialSecret, 'audit.read', { limit: 50 });
    const agentRecords = recordOf(recordOf(agentRead)?.output)?.records;
    expect(Array.isArray(agentRecords)).toBe(true);
    if (!Array.isArray(agentRecords)) return;
    for (const record of agentRecords) {
      const evidence = recordOf(record);
      const subjects = evidence?.subjectCredentialIds;
      const concernsCredential =
        Array.isArray(subjects) && subjects.some((subject) => subject === credentialId);
      const ownActor =
        evidence?.actorId ===
        recordOf(recordOf(recordOf(agentSelf)?.output)?.principal)?.principalId;
      expect(concernsCredential || ownActor).toBe(true);
    }
    expect(JSON.stringify(agentRead)).not.toContain(credentialSecret);
    const missingScope = await invokeSecret(daemon, credentialSecret, 'audit.verify', {});
    expect(missingScope).toMatchObject({
      kind: 'invocation-rejected',
      code: 'MISSING_SCOPE',
    });
    const humanRead = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.read',
      { limit: 50 },
      'human-audit-read',
    );
    expect(humanRead).toMatchObject({
      kind: 'normalized-result',
      output: { accepted: true },
    });
    const humanVerify = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.verify',
      {},
      'human-audit-verify',
    );
    expect(humanVerify).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'verified', ok: true },
    });
    const widened = await invokeSecret(
      daemon,
      credentialSecret,
      'authority.control-change.create',
      {
        idempotencyKey: 'idem-add-verify',
        callerRequestId: 'caller-add-verify',
        proposal: {
          kind: 'change_credential_scopes',
          credentialId,
          scopes: ['audit:read', 'audit:verify'],
          expectedCredentialVersion: 1,
        },
      },
      { idempotencyKey: 'idem-add-verify', requestId: 'caller-add-verify' },
    );
    const widenedDecision = await decideControlChange(daemon, human, widened, 'accepted', 'widen');
    expect(widenedDecision).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'decided', outcome: 'accepted' },
    });
    const verified = await invokeSecret(daemon, credentialSecret, 'audit.verify', {});
    expect(verified).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'verified', ok: true },
    });
    const hiddenAccept = await pinnedClient(daemon, {
      kind: 'non-human-credential',
      secret: credentialSecret,
    }).describe(OperationIdSchema.parse('authority.decision.accept'));
    expect(hiddenAccept).toEqual({ kind: 'operation-unavailable' });
    const guessed = await pinnedClient(daemon, {
      kind: 'non-human-credential',
      secret: credentialSecret,
    }).invoke({
      operation: OperationReferenceSchema.parse({
        revision: 'operation-reference.v1',
        kind: 'operation-reference',
        operationId: 'authority.decision.accept',
        contractVersion: 1,
        inputDigest: 'a'.repeat(64),
        outputDigest: 'b'.repeat(64),
        contractDigest: 'c'.repeat(64),
      }),
      input: {},
    });
    expect(guessed).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    const revoked = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.credential.revoke',
      { credentialId },
      'revoke-issued',
    );
    expect(revoked).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'revoked', credentialId },
    });
    await expect(
      invokeSecret(daemon, credentialSecret, 'identity.self.read', {}),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION_REJECTED' });
    expect(daemon.stderr()).not.toContain(credentialSecret);
    expect(treeContains(layout.stateDirectory, credentialSecret)).toBe(false);
    expect(treeContains(layout.configDirectory, credentialSecret)).toBe(false);
  }, 180_000);

  it('discards a parked issuance secret when the daemon is killed before reveal', async () => {
    const layout = temporaryLayout();
    const trustRecordPath = path.join(layout.configDirectory, 'installation-trust.json');
    const daemon = await startDaemon(layout.env, trustRecordPath);
    const human = await authenticateHuman(daemon, 'global');
    const created = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.control-change.create',
      {
        idempotencyKey: 'idem-abrupt',
        callerRequestId: 'caller-abrupt',
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'Reader',
          scopes: ['audit:read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      },
      'create-abrupt',
      { idempotencyKey: 'idem-abrupt', requestId: 'caller-abrupt' },
    );
    const accepted = await decideControlChange(daemon, human, created, 'accepted', 'abrupt');
    const credentialId = textField(recordOf(recordOf(accepted)?.output), 'credentialId');
    expect(JSON.stringify(accepted)).not.toContain('stendar_credential_');
    daemon.child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      daemon.child.once('exit', () => resolve());
    });
    expect(treeContains(layout.stateDirectory, 'stendar_credential_')).toBe(false);
    const restarted = await startDaemon(layout.env, trustRecordPath);
    const again = await loginHuman(restarted, human.humanId);
    expect(again.humanId).toBe(human.humanId);
    expect(treeContains(layout.stateDirectory, 'stendar_credential_')).toBe(false);
    expect(credentialId).toMatch(/^ncr_[0-9a-f]{32}$/u);
  }, 180_000);

  it('exits zero on SIGTERM within the shutdown bound and releases occupancy', async () => {
    const layout = temporaryLayout();
    const daemon = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
    );
    const started = Date.now();
    daemon.child.kill('SIGTERM');
    const code = await new Promise<number | null>((resolve) => {
      daemon.child.once('exit', (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(0);
    expect(Date.now() - started).toBeLessThan(PRODUCTION_SHUTDOWN_BOUND_MS + 3_000);
    const restarted = await startDaemon(
      layout.env,
      path.join(layout.configDirectory, 'installation-trust.json'),
    );
    expect(restarted.runtimeSocket).toContain('runtime.sock');
  }, 180_000);

  it('exits OccupancyHeld without unlinking occupancy.sqlite while the first daemon holds it', async () => {
    const layout = temporaryLayout();
    const trustRecordPath = path.join(layout.configDirectory, 'installation-trust.json');
    const first = await startDaemon(layout.env, trustRecordPath);
    const occupancy = path.join(layout.stateDirectory, 'occupancy.sqlite');
    expect(readFileSync(occupancy).byteLength).toBeGreaterThan(0);
    let stderr = '';
    const second = spawnUnlockedDaemon(layout.env);
    second.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      second.once('exit', (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(1);
    expect(stderr).toContain('OccupancyHeld');
    expect(readFileSync(occupancy).byteLength).toBeGreaterThan(0);
    expect(first.child.exitCode).toBeNull();
  }, 180_000);

  it('refuses a second installation that shares the encrypted custody file while the first runs', async () => {
    const firstLayout = temporaryLayout();
    const first = await startDaemon(
      firstLayout.env,
      path.join(firstLayout.configDirectory, 'installation-trust.json'),
    );
    const secondLayout = temporaryLayout();
    const sharedSecretFile = firstLayout.env.STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE;
    if (sharedSecretFile === undefined) throw new Error('fixture omitted the custody file');
    let stderr = '';
    const second = spawnUnlockedDaemon({
      ...secondLayout.env,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: sharedSecretFile,
    });
    second.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      second.once('exit', resolve);
    });

    expect(code).toBe(1);
    expect(stderr).toContain('DaemonStartupFailed protected-secret-custody');
    expect(stderr).toContain('{"error":"EncryptedSecretFileOccupied"}');
    expect(first.child.exitCode).toBeNull();
    const reopened = await startDaemon(
      secondLayout.env,
      path.join(secondLayout.configDirectory, 'installation-trust.json'),
    );
    expect(reopened.child.exitCode).toBeNull();
  }, 240_000);

  it('exits LegacyStateLayout and leaves the preexisting legacy artifact unchanged', async () => {
    const layout = temporaryLayout();
    const legacy = path.join(layout.stateDirectory, 'audit.v1.jsonl');
    const contents = '{"legacy":true}\n';
    writeFileSync(legacy, contents);
    let stderr = '';
    const child = spawnUnlockedDaemon(layout.env);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once('exit', (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(1);
    expect(stderr).toContain('LegacyStateLayout');
    expect(readFileSync(legacy, 'utf8')).toBe(contents);
    expect(readdirSync(layout.stateDirectory).sort()).toEqual([
      'audit.v1.jsonl',
      'occupancy.sqlite',
    ]);
  }, 60_000);

  it('fails startup with UndeclaredRegistration when the registration inventory omits one live operation', async () => {
    const layout = temporaryLayout();
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        platform: 'linux',
        registrationInventory: registrationInventoryWithout({
          namespace: 'lifecycle.status',
          registeredByModuleId: 'local-runtime-composition',
        }),
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(UndeclaredRegistration);
    expect(failureError(exit)).toMatchObject({ namespace: 'lifecycle.status' });
  }, 60_000);

  it('fails startup with DaemonStartupFailed when the registration inventory is malformed', async () => {
    const layout = temporaryLayout();
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        platform: 'linux',
        registrationInventory: { modules: [{ id: 'control-actions' }], registrations: [] },
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(DaemonStartupFailed);
    expect(failureError(exit)).toMatchObject({ reason: 'registration-inventory' });
  }, 60_000);

  it('rejects at startup a fixture handler registered under a declared production operation ID', async () => {
    const declared = lifecyclePlaceholderOperations[0];
    if (declared === undefined) throw new Error('expected a declared production operation');
    const exit = await Effect.runPromise(
      checkCompositionRegistrations({
        inventory: emittedRegistrationInventory(),
        definitions: [fixtureHandlerUnder(declared.contract)],
        additionalSnapshotEntries: [],
        lineagePosture: 'ordinary',
        layout: sourceProgramLayout,
      }).pipe(Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(FixtureCompositionRejected);
    expect(failureError(exit)).toMatchObject({
      entry: 'apps/local-runtime/tests/fixtures/redesign/client-protocol-fixture.ts',
    });
  });

  it('accepts in a release a handler the running checkout would reject as a fixture, because a release holds no module paths and its bundle check admits the modules instead', async () => {
    const declared = lifecyclePlaceholderOperations[0];
    if (declared === undefined) throw new Error('expected a declared production operation');
    const inventory = emittedRegistrationInventory();
    const declaredOnce = {
      ...inventory,
      registrations: inventory.registrations.filter(
        (entry) => entry.namespace === declared.contract.operationId,
      ),
    };
    expect(declaredOnce.registrations).toHaveLength(1);
    const exit = await Effect.runPromise(
      checkCompositionRegistrations({
        inventory: declaredOnce,
        definitions: [fixtureHandlerUnder(declared.contract)],
        additionalSnapshotEntries: [],
        lineagePosture: 'ordinary',
        layout: releaseProgramLayout,
      }).pipe(Effect.exit),
    );
    expect(Exit.isSuccess(exit), String(failureError(exit))).toBe(true);
  });

  it('rejects at startup a registration whose defining module has the test-only role', async () => {
    const declared = lifecyclePlaceholderOperations[0];
    if (declared === undefined) throw new Error('expected a declared production operation');
    const inventory = emittedRegistrationInventory();
    const exit = await Effect.runPromise(
      checkCompositionRegistrations({
        inventory: {
          ...inventory,
          modules: inventory.modules.map((entry) =>
            entry.id === 'local-runtime-redesign-tests' ? { ...entry, testOnly: true } : entry,
          ),
        },
        definitions: [
          defineOperation<unknown, unknown>({
            contract: declared.contract,
            handler: async () => ({}),
          }),
        ],
        additionalSnapshotEntries: [],
        lineagePosture: 'ordinary',
        layout: sourceProgramLayout,
      }).pipe(Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(FixtureCompositionRejected);
    expect(failureError(exit)).toMatchObject({
      entry: 'apps/local-runtime/tests/redesign/production-composition.test.ts',
    });
  });

  it('rejects at startup a production definition copied with a handler that has no recorded origin', async () => {
    const declared = lifecyclePlaceholderOperations[0];
    if (declared === undefined) throw new Error('expected a declared production operation');
    const exit = await Effect.runPromise(
      checkCompositionRegistrations({
        inventory: emittedRegistrationInventory(),
        definitions: [{ ...declared, handler: async () => ({}) }],
        additionalSnapshotEntries: [],
        lineagePosture: 'ordinary',
        layout: sourceProgramLayout,
      }).pipe(Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(FixtureCompositionRejected);
    expect(failureError(exit)).toMatchObject({ entry: declared.contract.operationId });
  });

  it('fails startup with FixtureCompositionRejected when a handler is a fixture entry', async () => {
    const layout = temporaryLayout();
    const entry = 'apps/local-runtime/tests/fixtures/redesign/isolated-composition.ts';
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        platform: 'linux',
        additionalSnapshotEntries: [
          {
            namespace: 'fixture.account.read',
            ownerModuleId: 'local-runtime-redesign-fixtures',
            sourcePath: entry,
            targetInterface: entry,
            handler: { kind: 'module', repositoryPath: entry },
            registeredByModuleId: 'local-runtime-composition',
            capturedModuleIds: ['local-runtime-redesign-fixtures'],
          },
        ],
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(FixtureCompositionRejected);
    expect(failureError(exit)).toMatchObject({ entry });
  }, 180_000);

  it('fails startup with FixtureCompositionRejected when a handler lies under a tooling root', async () => {
    const layout = temporaryLayout();
    const entry = 'tooling/verification-venue/src/binding.ts';
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: unlockedEnv(layout.env),
        platform: 'linux',
        additionalSnapshotEntries: [
          {
            namespace: 'binding.verification-venue',
            ownerModuleId: 'package-verification-venue',
            sourcePath: entry,
            targetInterface: 'tooling/verification-venue/src/index.ts',
            handler: { kind: 'module', repositoryPath: entry },
            registeredByModuleId: 'package-verification-venue',
            capturedModuleIds: ['package-verification-venue'],
          },
        ],
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(FixtureCompositionRejected);
    expect(failureError(exit)).toMatchObject({ entry });
  }, 180_000);

  it('fails startup with the custody error and opens no listener when the installation key pair does not match', async () => {
    const layout = temporaryLayout();
    const installation = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const foreign = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await writeEncryptedCustodyRecord(layout, {
      purpose: 'installation-identity',
      algorithm: 'ecdsa-p256',
      privateKeyPem: installation.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKeyPem: foreign.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      installationStaging: { installationId: 'installation-mismatch', stagingId: 'staging-1' },
    });
    const daemonLayout = resolveDaemonLayout({ platform: 'linux', env: layout.env });
    if (daemonLayout.kind !== 'located') throw new Error('expected a located daemon layout');

    const exit = await Effect.runPromise(
      productionDaemonProgram({ env: unlockedEnv(layout.env), platform: 'linux' }).pipe(
        Effect.scoped,
        Effect.exit,
      ),
    );

    expect(failureError(exit)).toMatchObject({
      _tag: 'ResourceUnavailable',
      resource: 'protected-secret-custody',
      cause: { message: 'protected secret custody key pair does not match' },
    });
    expect(existsSync(daemonLayout.socketPath)).toBe(false);
  }, 60_000);

  it('reconciles an interruption between custody key generation and the generation row to one published generation with that key and the staging installation ID', async () => {
    const layout = temporaryLayout();
    const migrated = await Effect.runPromise(
      productionDaemonProgram({
        env: layout.env,
        platform: 'linux',
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(migrated)).toMatchObject({ reason: 'protected-secret-custody' });
    withProductDatabase(layout, (database) =>
      database.exec(
        "CREATE TRIGGER interrupt_first_generation BEFORE INSERT ON stendar_lifecycle_installation_identity_generations BEGIN SELECT RAISE(ABORT, 'interrupted before the generation row'); END",
      ),
    );

    const interrupted = await Effect.runPromise(
      productionDaemonProgram({ env: unlockedEnv(layout.env), platform: 'linux' }).pipe(
        Effect.scoped,
        Effect.exit,
      ),
    );
    expect(Exit.isFailure(interrupted)).toBe(true);
    const staged = withProductDatabase(layout, (database) => {
      database.exec('DROP TRIGGER interrupt_first_generation');
      return {
        stagingInstallationIds: database
          .prepare('SELECT installation_id FROM stendar_lifecycle_installation_identity_staging')
          .pluck()
          .all(),
        generations: database
          .prepare('SELECT generation FROM stendar_lifecycle_installation_identity_generations')
          .all(),
      };
    });
    expect(staged.generations).toEqual([]);
    expect(staged.stagingInstallationIds).toEqual([matching.any(String)]);
    const custodyPublicKeyPem = await installationIdentityPublicKeyPem(layout);

    const daemon = await startInProcessDaemon({ layout });
    await daemon.stop();

    const generations = withProductDatabase(layout, (database) =>
      database
        .prepare(
          'SELECT generation, installation_id, public_key_fingerprint, state FROM stendar_lifecycle_installation_identity_generations',
        )
        .all(),
    );
    expect(generations).toEqual([
      {
        generation: 1,
        installation_id: staged.stagingInstallationIds[0],
        public_key_fingerprint: publicKeyFingerprint(custodyPublicKeyPem),
        state: 'published',
      },
    ]);
    expect(await installationIdentityPublicKeyPem(layout)).toBe(custodyPublicKeyPem);
  }, 180_000);

  it('leaves the installation identity staging table empty once the first generation row is written', async () => {
    const layout = temporaryLayout();

    const daemon = await startInProcessDaemon({ layout });
    await daemon.stop();

    const rows = withProductDatabase(layout, (database) => ({
      staging: database
        .prepare('SELECT COUNT(*) AS count FROM stendar_lifecycle_installation_identity_staging')
        .get(),
      generations: database
        .prepare(
          'SELECT COUNT(*) AS count FROM stendar_lifecycle_installation_identity_generations',
        )
        .get(),
    }));
    expect(rows).toEqual({ staging: { count: 0 }, generations: { count: 1 } });
  }, 180_000);

  it('starts from the custody mode the configuration records and the unlock passphrase on the named descriptor, ignoring the old custody variables', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({
      layout: {
        ...layout,
        env: {
          ...layout.env,
          STENDAR_LOCAL_RUNTIME_SECRET_STORE: 'keychain',
          STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: 'environment custody passphrase',
        },
      },
    });
    await daemon.stop();

    expect(await installationIdentityPublicKeyPem(layout)).toContain('PUBLIC KEY');
  }, 180_000);

  it('fails startup with the custody error and opens no listener when no unlock descriptor is named, even with the old passphrase variable set', async () => {
    const layout = temporaryLayout();
    const daemonLayout = resolveDaemonLayout({ platform: 'linux', env: layout.env });
    if (daemonLayout.kind !== 'located') throw new Error('expected a located daemon layout');

    const exit = await Effect.runPromise(
      productionDaemonProgram({
        env: { ...layout.env, STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: custodyPassphrase },
        platform: 'linux',
      }).pipe(Effect.scoped, Effect.exit),
    );

    expect(failureError(exit)).toMatchObject({
      reason: 'protected-secret-custody',
      cause: {
        cause: { message: 'Encrypted protected custody requires the unlock passphrase' },
      },
    });
    expect(existsSync(daemonLayout.socketPath)).toBe(false);
  }, 60_000);

  it('fails closed with DaemonPathsInvalid when an override is not absolute', async () => {
    const exit = await Effect.runPromise(
      productionDaemonProgram({
        platform: 'linux',
        env: {
          HOME: '/home/stendar',
          STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative',
        },
      }).pipe(Effect.scoped, Effect.exit),
    );
    expect(failureError(exit)).toBeInstanceOf(DaemonPathsInvalid);
  });
});
