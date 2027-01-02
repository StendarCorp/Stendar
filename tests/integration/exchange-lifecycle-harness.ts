import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { readStoredRecords } from '../../apps/local-runtime/tests/fixtures/redesign/stored-records.ts';
import { fitting } from './fitting-answers.ts';
import { withoutAiClientMarkers } from '../../interfaces/cli/src/integration/index.ts';
import type { ClientProtocolCredential } from '@stendar/client-protocol';
import {
  createClientProtocolClient,
  createPinnedLocalIpcClientProtocolTransport,
} from '@stendar/client-wire';
import {
  createInstallationTrustRecordReader,
  recordEncryptedFileCustody,
  requestAdmission,
  type AdmissionDecision,
  type AdmissionFailure,
} from '@stendar/client-protocol/installation';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeBytes,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import type { ControlChangeRequest } from '@stendar/control/authority/control-changes';
import {
  PROPOSAL_DECISION_DECIDE_OPERATION,
  proposalDecisionChallengeMaterial,
} from '@stendar/control/authority/proposals';
import {
  enrollmentCompletionPayloadDigest,
  enrollmentCompletionSigningBytes,
} from '@stendar/control/identity/enrollment/assembly';
import { encodePassphrase } from '@stendar/control/identity';
import {
  CHALLENGE_BEGIN_METHOD,
  SESSION_USE_METHOD,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import {
  COINBASE_FIXTURE_CONFIGURATION_VARIABLE,
  type CoinbaseFixtureConfigurationInput,
} from '../../tooling/verification-venue/src/coinbase/index.ts';
import type { VerificationVenueConfigurationInput } from '../../tooling/verification-venue/src/configuration.ts';
import {
  readVenueExternalRecord,
  type VenueExternalRecord,
} from '../../tooling/verification-venue/src/store.ts';
import { lookUntil } from '@stendar/control/resources/wait';

type SigningKeyPair = { readonly publicKey: KeyObject; readonly privateKey: KeyObject };

export { readCoinbaseFixtureRecord } from '../../tooling/verification-venue/src/coinbase/index.ts';

export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const packageRoot = path.join(repositoryRoot, 'apps/local-runtime');
const verificationEntry = path.join(repositoryRoot, 'tooling/verification-venue/src/entrypoint.ts');
export const enrollmentPassphrase = 'correct horse battery enrollment';
const ignoredToken = 'daemon-token-must-be-ignored';
export const custodyPassphrase = 'composition-test-secret-store-passphrase';
const unlockDescriptor = 4;
const admissionDescriptor = 5;

const unlockStdio = (stdout: 'ignore' | 'pipe', channel: 'ignore' | 'ipc'): StdioOptions => [
  'ignore',
  stdout,
  'pipe',
  channel,
  'pipe',
  'pipe',
];

const sendUnlockPassphrase = (child: ChildProcess): void => {
  const unlock = child.stdio[unlockDescriptor];
  if (unlock === null || unlock === undefined || !('end' in unlock)) {
    throw new Error('the daemon child has no unlock descriptor');
  }
  unlock.on('error', () => undefined);
  unlock.end(custodyPassphrase);
};
const directories: string[] = [];

export const removeTemporaryLayouts = (): void => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

const layoutEnv = (input: {
  readonly home: string;
  readonly stateDirectory: string;
  readonly configDirectory: string;
  readonly token?: string;
}): NodeJS.ProcessEnv => ({
  HOME: input.home,
  STENDAR_LOCAL_RUNTIME_STATE_DIR: input.stateDirectory,
  STENDAR_LOCAL_RUNTIME_CONFIG_DIR: input.configDirectory,
  STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(
    input.stateDirectory,
    'protected-secrets.enc.json',
  ),
  ...(input.token === undefined ? {} : { STENDAR_LOCAL_RUNTIME_TOKEN: input.token }),
});

export const temporaryLayout = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-composition-'));
  directories.push(root);
  const stateDirectory = path.join(root, 'state');
  const configDirectory = path.join(root, 'config');
  mkdirSync(stateDirectory, { recursive: true });
  mkdirSync(configDirectory, { recursive: true });
  recordEncryptedFileCustody(configDirectory);
  return {
    root,
    stateDirectory,
    configDirectory,
    env: layoutEnv({
      home: root,
      stateDirectory,
      configDirectory,
      token: ignoredToken,
    }),
  };
};

export type TemporaryLayout = ReturnType<typeof temporaryLayout>;

export interface EnrollmentAdmission {
  readonly key: SigningKeyPair;
  readonly decision: Promise<AdmissionDecision | AdmissionFailure>;
}

export interface DaemonEndpoints {
  readonly runtimeSocket: string;
  readonly admission: EnrollmentAdmission;
  readonly trustRecordPath: string;
}

export interface RunningDaemon extends DaemonEndpoints {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly stderr: () => string;
  readonly stateDirectory: string;
  readonly layout: TemporaryLayout;
}

export interface VerificationDaemon extends RunningDaemon {
  readonly venueConfiguration: VerificationVenueConfigurationInput;
  readonly entry: 'source' | 'built' | 'built-bootstrap';
}

export interface DaemonLaunch extends Pick<
  RunningDaemon,
  'child' | 'pid' | 'stderr' | 'stateDirectory' | 'layout'
> {
  readonly ready: Promise<RunningDaemon>;
}

interface FixtureBootstrap {
  readonly source: string;
  readonly privateEnvironment: readonly string[];
}

type VerificationLaunch =
  | { readonly kind: 'source' }
  | { readonly kind: 'built-executable' }
  | { readonly kind: 'built-bootstrap'; readonly bootstrap: FixtureBootstrap };

type DaemonExit = Pick<ChildProcess, 'exitCode' | 'signalCode'>;

const readinessPattern = /"msg":"runtime ready ([^"\s]+)"/u;
const readinessTimeoutMilliseconds = 90_000;
const runUntilExitBoundMilliseconds = 90_000;
const venueConfigurationFile = 'venue.json';
const coinbaseConfigurationFile = 'coinbase.json';

const declaredExecutable = ({
  packageDirectory,
  name,
}: {
  readonly packageDirectory: string;
  readonly name: string;
}): string => {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'),
  );
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    !('bin' in manifest) ||
    typeof manifest.bin !== 'object' ||
    manifest.bin === null ||
    !(name in manifest.bin)
  ) {
    throw new Error(`${packageDirectory} does not declare the ${name} executable`);
  }
  const target: unknown = Reflect.get(manifest.bin, name);
  if (typeof target !== 'string') {
    throw new Error(`${packageDirectory} declares a non-path ${name} executable`);
  }
  return path.join(packageDirectory, target);
};

const builtEntryDeclarations = {
  verification: {
    packageDirectory: path.join(repositoryRoot, 'tooling/verification-venue'),
    name: 'stendar-verification-daemon',
  },
  production: { packageDirectory: packageRoot, name: 'stendar-local-runtime' },
};

type BuiltEntry = keyof typeof builtEntryDeclarations;

const builtEntry = (entry: BuiltEntry): string => {
  const verification = declaredExecutable(builtEntryDeclarations.verification);
  const production = declaredExecutable(builtEntryDeclarations.production);
  if (!existsSync(verification) || !existsSync(production)) {
    throw new Error(
      'built entries are missing, run pnpm turbo run build --filter=local-runtime --filter=@stendar/verification-venue',
    );
  }
  return entry === 'verification' ? verification : production;
};

const daemonEnv = (layout: TemporaryLayout, env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...withoutAiClientMarkers(process.env),
  ...layout.env,
  STENDAR_UNLOCK_PASSPHRASE_FD: String(unlockDescriptor),
  STENDAR_ENROLLMENT_ADMISSION_FD: String(admissionDescriptor),
  ...env,
});

export const admitThroughDescriptor = (socket: unknown): EnrollmentAdmission => {
  if (!(socket instanceof Socket)) throw new Error('the daemon child has no admission descriptor');
  socket.on('error', () => undefined);
  const key = generateKeyPairSync('ed25519');
  const decision = Effect.runPromise(requestAdmission(socket, rawPublicKey(key.publicKey)));
  return { key, decision };
};

const launchDaemon = (input: {
  readonly args: readonly string[];
  readonly layout: TemporaryLayout;
  readonly env?: NodeJS.ProcessEnv;
  readonly bootstrap?: FixtureBootstrap | undefined;
  readonly onLaunch?: (launch: DaemonLaunch) => void;
}): DaemonLaunch => {
  let stderr = '';
  const env = daemonEnv(input.layout, input.env);
  for (const name of input.bootstrap?.privateEnvironment ?? []) delete env[name];
  const child = spawn(process.execPath, input.args, {
    cwd: packageRoot,
    env,
    stdio: unlockStdio('pipe', input.bootstrap === undefined ? 'ignore' : 'ipc'),
  });
  sendUnlockPassphrase(child);
  const pid = child.pid;
  if (pid === undefined) throw new Error('the daemon did not spawn');
  const admission = admitThroughDescriptor(child.stdio.at(admissionDescriptor));
  const ready = new Promise<RunningDaemon>((resolve, reject) => {
    let settled = false;
    const fail = (cause: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(cause);
    };
    const timer = setTimeout(() => {
      fail(new Error(`the daemon was not ready\n${stderr}`));
    }, readinessTimeoutMilliseconds);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const runtimeSocket = readinessPattern.exec(stderr)?.[1];
      if (!settled && runtimeSocket !== undefined) {
        settled = true;
        clearTimeout(timer);
        resolve({
          child,
          pid,
          stderr: () => stderr,
          runtimeSocket: runtimeSocket.replace('<state>', input.layout.stateDirectory),
          admission,
          trustRecordPath: path.join(input.layout.configDirectory, 'installation-trust.json'),
          stateDirectory: input.layout.stateDirectory,
          layout: input.layout,
        });
      }
    });
    child.once('error', fail);
    child.once('exit', (code) => {
      fail(new Error(`the daemon exited ${String(code)} before ready\n${stderr}`));
    });
  });
  void ready.catch(() => undefined);
  const launch = {
    child,
    pid,
    stderr: () => stderr,
    stateDirectory: input.layout.stateDirectory,
    layout: input.layout,
    ready,
  };
  try {
    input.onLaunch?.(launch);
  } catch (cause) {
    child.kill('SIGKILL');
    throw cause;
  }
  return launch;
};

const spawnDaemon = (input: Parameters<typeof launchDaemon>[0]): Promise<RunningDaemon> =>
  launchDaemon(input).ready;

export const launchVerificationDaemon = (input: {
  readonly layout: TemporaryLayout;
  readonly venueConfiguration: VerificationVenueConfigurationInput;
  readonly coinbaseConfiguration?: CoinbaseFixtureConfigurationInput;
  readonly launch: VerificationLaunch;
  readonly onLaunch: (launch: DaemonLaunch) => void;
}): Omit<DaemonLaunch, 'ready'> & { readonly ready: Promise<VerificationDaemon> } => {
  const entry = input.launch.kind === 'built-executable' ? 'built' : input.launch.kind;
  const bootstrap = input.launch.kind === 'built-bootstrap' ? input.launch.bootstrap : undefined;
  const args = (() => {
    switch (input.launch.kind) {
      case 'source':
        return ['--import', 'tsx', verificationEntry];
      case 'built-executable':
        return [builtEntry('verification')];
      case 'built-bootstrap':
        builtEntry('verification');
        return [
          '--input-type=module',
          '--eval',
          input.launch.bootstrap.source,
          'stendar-private-fixture-bootstrap',
        ];
    }
  })();
  const configurationPath = writeVenueConfiguration(input.layout, input.venueConfiguration);
  const coinbaseEnv: NodeJS.ProcessEnv = {};
  if (input.coinbaseConfiguration !== undefined) {
    const coinbasePath = path.join(input.layout.root, coinbaseConfigurationFile);
    writeFileSync(coinbasePath, JSON.stringify(input.coinbaseConfiguration));
    coinbaseEnv[COINBASE_FIXTURE_CONFIGURATION_VARIABLE] = coinbasePath;
  }
  const daemon = launchDaemon({
    args,
    layout: input.layout,
    env: { STENDAR_VERIFICATION_VENUE_CONFIG: configurationPath, ...coinbaseEnv },
    bootstrap,
    onLaunch: input.onLaunch,
  });
  const ready = daemon.ready.then(
    (running): VerificationDaemon => ({
      ...running,
      venueConfiguration: input.venueConfiguration,
      entry,
    }),
  );
  void ready.catch(() => undefined);
  return { ...daemon, ready };
};

export const startVerificationDaemon = (
  input: Omit<Parameters<typeof launchVerificationDaemon>[0], 'onLaunch' | 'launch'> & {
    readonly entry?: 'source' | 'built';
  },
): Promise<VerificationDaemon & { readonly entry: 'source' | 'built' }> => {
  const entry = input.entry ?? 'source';
  return launchVerificationDaemon({
    ...input,
    launch: { kind: entry === 'source' ? 'source' : 'built-executable' },
    onLaunch: () => undefined,
  }).ready.then((daemon) => ({ ...daemon, entry }));
};

export const startOrdinaryDaemon = (input: {
  readonly layout: TemporaryLayout;
}): Promise<RunningDaemon> =>
  spawnDaemon({ args: [builtEntry('production')], layout: input.layout });

export const stopDaemon = async (daemon: RunningDaemon): Promise<number | null> =>
  (await stopDaemonWithDetails(daemon)).code;

export const startProductionDaemon = (input: {
  readonly layout: TemporaryLayout;
  readonly extraEnv?: NodeJS.ProcessEnv;
}): Promise<RunningDaemon> =>
  spawnDaemon({
    args: [builtEntry('production')],
    layout: input.layout,
    ...(input.extraEnv === undefined ? {} : { env: input.extraEnv }),
  });

export const stopDaemonWithDetails = (
  daemon: Pick<RunningDaemon, 'child'>,
): Promise<{
  readonly code: DaemonExit['exitCode'];
  readonly signal: DaemonExit['signalCode'];
  readonly elapsedMilliseconds: number;
}> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
      resolve({
        code: daemon.child.exitCode,
        signal: daemon.child.signalCode,
        elapsedMilliseconds: 0,
      });
      return;
    }
    daemon.child.once('exit', (code, signal) => {
      resolve({ code, signal, elapsedMilliseconds: Date.now() - startedAt });
    });
    daemon.child.kill('SIGTERM');
  });

export const runUntilExit = (input: {
  readonly command: BuiltEntry;
  readonly layout: TemporaryLayout;
  readonly extraEnv?: NodeJS.ProcessEnv;
}): Promise<{ readonly code: DaemonExit['exitCode']; readonly stderr: string }> => {
  const child = spawn(process.execPath, [builtEntry(input.command)], {
    cwd: packageRoot,
    env: daemonEnv(input.layout, input.extraEnv),
    stdio: unlockStdio('ignore', 'ignore'),
  });
  sendUnlockPassphrase(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(
        new Error(
          `the built ${input.command} entry was still running after ${runUntilExitBoundMilliseconds} milliseconds\n${stderr}`,
        ),
      );
    }, runUntilExitBoundMilliseconds);
    child.once('error', (cause) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
};

export const directoryDigest = async (root: string): Promise<string> => {
  const hash = createHash('sha256');
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory);
    entries.sort();
    for (const entry of entries) {
      const absolute = path.join(directory, entry);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      const metadata = await stat(absolute);
      hash.update(`${relative}\0${metadata.mode.toString(8)}\0`);
      if (metadata.isDirectory()) await visit(absolute);
      else hash.update(await readFile(absolute));
    }
  };
  await visit(root);
  return hash.digest('hex');
};

export const readStateRecords = (layout: TemporaryLayout) =>
  readStoredRecords(layout.stateDirectory, path.join(layout.stateDirectory, 'product.sqlite'));

export const writeVenueConfiguration = (
  layout: TemporaryLayout,
  venueConfiguration: VerificationVenueConfigurationInput,
): string => {
  const configurationPath = path.join(layout.root, venueConfigurationFile);
  writeFileSync(configurationPath, JSON.stringify(venueConfiguration));
  return configurationPath;
};

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.byteLength - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const digest = (payload: Uint8Array): string => createHash('sha256').update(payload).digest('hex');

export const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: { readonly runtimeInstanceId: string; readonly sessionId: string };
  readonly payload: Uint8Array;
  readonly requestId: string;
  readonly methodId?: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId ?? SESSION_USE_METHOD },
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: new Date().toISOString(),
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

export const credentialFor = (proof: SessionProof): ClientProtocolCredential => ({
  kind: 'human-session-proof',
  sessionId: proof.sessionId,
  signature: Buffer.from(proof.signature).toString('base64url'),
  transcript: {
    revision: 'human-session-transcript.v1',
    runtimeInstanceId: proof.runtimeInstanceId,
    sessionId: proof.sessionId,
    method: SESSION_USE_METHOD,
    payloadDigest: proof.payloadDigest,
    requestId: proof.requestId,
    timestamp: proof.clientTimestamp,
  },
});

export const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

export const outputOf = (result: unknown): Readonly<Record<string, unknown>> | undefined =>
  recordOf(recordOf(result)?.output);

export const textField = (value: unknown, field: string): string => {
  const record = recordOf(value);
  const fieldValue = record?.[field];
  if (typeof fieldValue !== 'string' || fieldValue.length === 0) {
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  }
  return fieldValue;
};

export const numberField = (value: unknown, field: string): number => {
  const record = recordOf(value);
  const fieldValue = record?.[field];
  if (typeof fieldValue !== 'number' || !Number.isSafeInteger(fieldValue)) {
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  }
  return fieldValue;
};

const completionSignature = (
  key: KeyObject,
  attemptId: string,
  passphrase: string,
  routeChoice: 'decline' | 'global' = 'decline',
): string => {
  const encoded = encodePassphrase(passphrase);
  if (encoded.kind !== 'encoded') throw new Error('test passphrase did not encode');
  const signature = signBytes(
    enrollmentCompletionSigningBytes({
      attemptId,
      payloadDigest: enrollmentCompletionPayloadDigest({
        attemptId,
        normalizedPassphrase: encoded.bytes,
        routeChoice,
        recoveryCodeChoice: 'decline',
      }),
    }),
    key,
  );
  return Buffer.from(signature).toString('base64url');
};

export const pinnedClient = (
  daemon: DaemonEndpoints,
  credential?: ClientProtocolCredential,
  signal?: AbortSignal,
) =>
  createClientProtocolClient({
    protocolMajor: 1,
    transport: createPinnedLocalIpcClientProtocolTransport({
      socketPath: daemon.runtimeSocket,
      trustRecordReader: createInstallationTrustRecordReader(daemon.trustRecordPath),
      ...(credential === undefined ? {} : { credential }),
      ...(signal === undefined ? {} : { signal }),
    }),
  });

export const authedClient = (
  daemon: DaemonEndpoints,
  privateKey: KeyObject,
  session: { readonly runtimeInstanceId: string; readonly sessionId: string },
  payload: Uint8Array,
  requestId: string,
) => pinnedClient(daemon, credentialFor(proofFor({ privateKey, session, payload, requestId })));

export const invokeOperation = async (
  daemon: DaemonEndpoints,
  privateKey: KeyObject,
  session: { readonly runtimeInstanceId: string; readonly sessionId: string },
  operationId: string,
  input: unknown,
  requestId: string,
  envelope: { readonly idempotencyKey?: string; readonly requestId?: string } = {},
) => {
  const described = await authedClient(
    daemon,
    privateKey,
    session,
    Buffer.from('{}'),
    `${requestId}-describe`,
  ).describe(OperationIdSchema.parse(operationId));
  if (described.kind !== 'operation-described') {
    throw new Error(`${operationId} was not described: ${JSON.stringify(described)}`);
  }
  const invocation = {
    operation: described.contract,
    input,
    ...(envelope.requestId === undefined ? {} : { requestId: envelope.requestId }),
    ...(envelope.idempotencyKey === undefined ? {} : { idempotencyKey: envelope.idempotencyKey }),
  };
  const result = await authedClient(
    daemon,
    privateKey,
    session,
    Buffer.from(JSON.stringify(invocation)),
    requestId,
  ).invoke(invocation);
  return fitting(operationId, input, result);
};

export const enrollThroughDescriptor = async (
  daemon: DaemonEndpoints,
  input: { readonly passphrase: string; readonly routeChoice: 'decline' | 'global' },
): Promise<{ readonly attemptId: string; readonly humanId: string; readonly receipt: unknown }> => {
  const enrolledKey = daemon.admission.key;
  const admission = await daemon.admission.decision;
  if (admission.kind !== 'admitted') {
    throw new Error(`admission was not admitted: ${JSON.stringify(admission)}`);
  }
  const { attemptId } = admission;
  const completed = await pinnedClient(daemon).ceremony({
    method: 'identity.enrollment.complete',
    payload: {
      attemptId,
      signature: completionSignature(
        enrolledKey.privateKey,
        attemptId,
        input.passphrase,
        input.routeChoice,
      ),
      secret: input.passphrase,
      routeChoice: input.routeChoice,
      recoveryCodeChoice: 'decline',
    },
  });
  const completedPayload = recordOf(completed.payload);
  if (completedPayload?.kind !== 'enrolled') throw new Error('enrollment did not complete');
  const receipt = completedPayload.receipt;
  return { attemptId, humanId: textField(recordOf(receipt), 'humanId'), receipt };
};

export const authenticateHuman = async (
  daemon: DaemonEndpoints,
  routeChoice: 'decline' | 'global' = 'decline',
): Promise<HumanSession> => {
  const { humanId } = await enrollThroughDescriptor(daemon, {
    passphrase: enrollmentPassphrase,
    routeChoice,
  });
  return loginHuman(daemon, humanId);
};

export const loginHuman = async (
  daemon: DaemonEndpoints,
  humanId: string,
): Promise<HumanSession> => {
  const anonymous = pinnedClient(daemon);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const begun = await anonymous.ceremony({
    method: 'identity.authentication.begin',
    payload: {
      humanId,
      clientPublicKey: Buffer.from(rawPublicKey(publicKey)).toString('base64url'),
    },
  });
  const challenge = recordOf(begun.payload);
  if (challenge?.kind !== 'challenge') throw new Error('authentication did not begin');
  const challengeId = textField(challenge, 'challengeId');
  const challengeBytes = Buffer.from(textField(challenge, 'challenge'), 'base64url');
  const admissionEpoch = challenge.admissionEpoch;
  const runtimeInstanceId = challenge.runtimeInstanceId;
  if (typeof admissionEpoch !== 'number' || typeof runtimeInstanceId !== 'string') {
    throw new Error('authentication challenge omitted its binding');
  }
  const authenticated = await anonymous.ceremony({
    method: 'identity.authentication.complete',
    payload: {
      challengeId,
      passphrase: enrollmentPassphrase,
      signature: Buffer.from(
        signBytes(
          authenticationChallengeSigningBytes({
            challengeId,
            challenge: challengeBytes,
            humanId,
            admissionEpoch,
            runtimeInstanceId,
          }),
          privateKey,
        ),
      ).toString('base64url'),
    },
  });
  const sessionPayload = recordOf(authenticated.payload);
  if (sessionPayload?.kind !== 'authenticated') throw new Error('authentication did not complete');
  return {
    privateKey,
    humanId,
    admissionEpoch,
    session: {
      sessionId: textField(sessionPayload, 'sessionId'),
      runtimeInstanceId: textField(sessionPayload, 'runtimeInstanceId'),
    },
  };
};

export const invokeSecret = async (
  daemon: DaemonEndpoints,
  credentialSecret: string,
  operationId: string,
  input: unknown,
  envelope: { readonly idempotencyKey?: string; readonly requestId?: string } = {},
) => {
  const client = pinnedClient(daemon, { kind: 'non-human-credential', secret: credentialSecret });
  const described = await client.describe(OperationIdSchema.parse(operationId));
  if (described.kind !== 'operation-described') return described;
  const invocation = {
    operation: described.contract,
    input,
    ...(envelope.requestId === undefined ? {} : { requestId: envelope.requestId }),
    ...(envelope.idempotencyKey === undefined ? {} : { idempotencyKey: envelope.idempotencyKey }),
  };
  return fitting(operationId, input, await client.invoke(invocation));
};

type ScopedOperations = Awaited<
  ReturnType<ReturnType<typeof pinnedClient>['capabilities']>
>['operations'];

export const agentCapabilities = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
}): Promise<ScopedOperations> =>
  (
    await pinnedClient(input.daemon, {
      kind: 'non-human-credential',
      secret: input.secret,
    }).capabilities()
  ).operations;

export const humanCapabilities = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
}): Promise<ScopedOperations> =>
  (
    await authedClient(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      Buffer.from('{}'),
      `capabilities-${randomUUID()}`,
    ).capabilities()
  ).operations;

export const recordingAgent = (agent: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
}) => {
  const client = pinnedClient(agent.daemon, {
    kind: 'non-human-credential',
    secret: agent.secret,
  });
  const responses: string[] = [];
  const record = async <Result>(pending: Promise<Result>): Promise<Result> => {
    const result = await pending;
    responses.push(JSON.stringify(result));
    return result;
  };
  return {
    responses,
    invoke: (
      operationId: string,
      input: unknown,
      envelope: { readonly idempotencyKey?: string; readonly requestId?: string } = {},
    ) => record(invokeSecret(agent.daemon, agent.secret, operationId, input, envelope)),
    describe: (operationId: string) =>
      record(client.describe(OperationIdSchema.parse(operationId))),
    capabilities: () => record(client.capabilities()),
    recover: (operationId: string, idempotencyKey: string) =>
      record(
        client.recover({
          operationId: OperationIdSchema.parse(operationId),
          idempotencyKey,
          requestId: `recover-${randomUUID()}`,
        }),
      ),
  };
};

export interface HumanSession {
  readonly privateKey: KeyObject;
  readonly humanId: string;
  readonly admissionEpoch: number;
  readonly session: { readonly runtimeInstanceId: string; readonly sessionId: string };
}

const createdRequestFacts = (created: unknown) => {
  const output = recordOf(recordOf(created)?.output);
  const request = recordOf(output?.request);
  const assignment = recordOf(request?.assignment);
  const material = decisionChallengeMaterial({
    id: textField(request, 'id'),
    revisionDigest: textField(request, 'revisionDigest'),
    recordVersion: numberField(request, 'recordVersion'),
    decisionEpoch: numberField(request, 'decisionEpoch'),
    assignment: {
      version: numberField(assignment, 'version'),
      humanAuthorityEpoch: numberField(assignment, 'humanAuthorityEpoch'),
    },
  } as ControlChangeRequest);
  return { request, assignment, material };
};

const beginControlChangeDecision = async (
  daemon: DaemonEndpoints,
  human: HumanSession,
  created: unknown,
  requestId: string,
) => {
  const { request, material } = createdRequestFacts(created);
  const payload = canonicalJsonBytes({
    materialVersions: material,
    operation: CONTROL_CHANGE_DECIDE_OPERATION,
  });
  const proof = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload,
    requestId: `${requestId}-proof`,
    methodId: CHALLENGE_BEGIN_METHOD,
  });
  return invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.decision.begin',
    {
      requestId: textField(request, 'id'),
      sessionId: human.session.sessionId,
      proof: { ...proof, signature: Buffer.from(proof.signature).toString('base64url') },
    },
    `${requestId}-begin`,
  );
};

export const decideControlChange = async (
  daemon: DaemonEndpoints,
  human: HumanSession,
  created: unknown,
  outcome: 'accepted' | 'rejected',
  requestId: string,
) => {
  const { request, assignment, material } = createdRequestFacts(created);
  const begun = await beginControlChangeDecision(daemon, human, created, requestId);
  const begunOutput = recordOf(recordOf(begun)?.output);
  if (begunOutput?.kind !== 'begun')
    throw new Error(`decision did not begin ${JSON.stringify(begun)}`);
  const challenge = decisionChallengeBytes(textField(begunOutput, 'challenge'));
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId: textField(begunOutput, 'challengeId'),
      challenge,
      operation: CONTROL_CHANGE_DECIDE_OPERATION,
      materialVersions: material,
      humanId: human.humanId,
      admissionEpoch: human.admissionEpoch,
      runtimeInstanceId: human.session.runtimeInstanceId,
    }),
    human.privateKey,
  );
  return invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    outcome === 'accepted' ? 'authority.decision.accept' : 'authority.decision.decline',
    {
      requestId: textField(request, 'id'),
      expectedRecordVersion: numberField(request, 'recordVersion'),
      expectedRevisionDigest: textField(request, 'revisionDigest'),
      expectedAssignmentVersion: numberField(assignment, 'version'),
      ...(outcome === 'accepted' ? {} : { outcome }),
      sessionId: human.session.sessionId,
      challengeId: textField(begunOutput, 'challengeId'),
      challenge: textField(begunOutput, 'challenge'),
      signature: Buffer.from(signature).toString('base64url'),
    },
    `${requestId}-decide`,
  );
};

const createControlChange = (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly proposal: Readonly<Record<string, unknown>>;
  readonly label: string;
}) =>
  invokeOperation(
    input.daemon,
    input.human.privateKey,
    input.human.session,
    'authority.control-change.create',
    {
      idempotencyKey: `idem-${input.label}`,
      callerRequestId: `caller-${input.label}`,
      proposal: input.proposal,
    },
    `create-${input.label}`,
    { idempotencyKey: `idem-${input.label}`, requestId: `caller-${input.label}` },
  );

export const requestAndAccept = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly proposal: Readonly<Record<string, unknown>>;
}): Promise<unknown> => {
  const label = `control-change-${randomUUID()}`;
  const created = await createControlChange({ ...input, label });
  if (outputOf(created)?.kind !== 'accepted') {
    throw new Error(`control change was not created ${JSON.stringify(created)}`);
  }
  const decided = await decideControlChange(input.daemon, input.human, created, 'accepted', label);
  if (outputOf(decided)?.kind !== 'decided') {
    throw new Error(`control change was not accepted ${JSON.stringify(decided)}`);
  }
  return decided;
};

const agentCredentialValidityMilliseconds = 86_400_000;

export const issueAgentCredential = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly scopes: readonly string[];
}): Promise<string> => {
  const decided = await requestAndAccept({
    daemon: input.daemon,
    human: input.human,
    proposal: {
      kind: 'issue_credential',
      principalKind: 'agent',
      displayName: 'exchange lifecycle agent',
      scopes: [...input.scopes],
      expiresAt: new Date(Date.now() + agentCredentialValidityMilliseconds).toISOString(),
    },
  });
  const credentialId = textField(outputOf(decided), 'credentialId');
  const revealed = await invokeOperation(
    input.daemon,
    input.human.privateKey,
    input.human.session,
    'authority.issuance-secret.reveal',
    { credentialId },
    `reveal-${credentialId}`,
  );
  return textField(outputOf(revealed), 'secret');
};

export const exchangeAgentScopes = [
  'exchange:plan',
  'actions:propose',
  'actions:read',
  'actions:cancel',
  'standing-authorizations:read',
  'books:read',
];

export const baseVenueConfiguration = (): VerificationVenueConfigurationInput => ({
  revision: 'verification-venue-config.v1',
  accounts: [{ accountId: 'acct-1', cash: [{ asset: 'USD', amount: '100' }], holdings: [] }],
  instruments: [{ baseAsset: 'BTC', quoteAsset: 'USD', bid: '0.99', ask: '1' }],
  feePerFill: '0.01',
  maximumFillsPerOrder: 4,
  faults: [],
});

export const delayedResponseVenueConfiguration = (): VerificationVenueConfigurationInput => ({
  ...baseVenueConfiguration(),
  faults: [
    {
      trigger: { kind: 'submission_ordinal', ordinal: 1 },
      point: {
        kind: 'lost_or_delayed_response',
        mode: 'delayed',
        delayMilliseconds: 6000,
        occurrences: 1,
      },
    },
  ],
});

export const buyPlanInput = (quantity: string, limitPrice = '1') => ({
  accountId: 'acct-1',
  baseAsset: 'BTC',
  quoteAsset: 'USD',
  side: 'buy',
  quantity,
  orderType: 'limit',
  limitPrice,
  timeInForce: 'good_til_cancelled',
  completion: { kind: 'exact', quantity },
  bindingId: 'verification-venue',
  executionPosture: 'verification_fixture',
});

type AgentCaller = { readonly daemon: DaemonEndpoints; readonly secret: string };
type HumanCaller = { readonly daemon: DaemonEndpoints; readonly human: HumanSession };
type OutputRecord = Readonly<Record<string, unknown>>;

const records = (value: unknown): readonly OutputRecord[] =>
  (Array.isArray(value) ? value : []).map((entry) => recordOf(entry) ?? {});

export const listAssignedProposals = async ({
  daemon,
  human,
}: HumanCaller): Promise<readonly OutputRecord[]> => {
  const listed = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.proposal-assignments.list',
    {},
    `list-proposals-${randomUUID()}`,
  );
  const output = outputOf(listed);
  if (output?.kind !== 'listed') {
    throw new Error(`expected listed proposal assignments ${JSON.stringify(listed)}`);
  }
  return records(output.proposals);
};

export const planBuy = async ({
  daemon,
  secret,
  quantity,
  limitPrice,
}: AgentCaller & {
  readonly quantity: string;
  readonly limitPrice?: string;
}): Promise<OutputRecord> => {
  const result = await invokeSecret(
    daemon,
    secret,
    'exchange.plan',
    buyPlanInput(quantity, limitPrice),
  );
  const planned = outputOf(result);
  if (planned?.kind !== 'planned') throw new Error(`expected a plan ${JSON.stringify(result)}`);
  return planned;
};

export const proposePlanned = async ({
  daemon,
  secret,
  planned,
}: AgentCaller & { readonly planned: OutputRecord }): Promise<OutputRecord> => {
  const idempotencyKey = `propose-${randomUUID()}`;
  const callerRequestId = `caller-propose-${randomUUID()}`;
  const result = await invokeSecret(
    daemon,
    secret,
    'action.propose',
    {
      idempotencyKey,
      callerRequestId,
      planId: textField(planned, 'planId'),
      planDigest: textField(planned, 'planDigest'),
    },
    { idempotencyKey, requestId: callerRequestId },
  );
  const accepted = outputOf(result);
  if (accepted?.kind !== 'accepted') {
    throw new Error(`expected an accepted proposal ${JSON.stringify(result)}`);
  }
  return accepted;
};

export const proposeBuy = async (
  input: AgentCaller & { readonly quantity: string; readonly limitPrice?: string },
): Promise<OutputRecord> => proposePlanned({ ...input, planned: await planBuy(input) });

export const agentPrincipalId = async ({ daemon, secret }: AgentCaller): Promise<string> => {
  const result = await invokeSecret(daemon, secret, 'identity.self.read', {});
  return textField(recordOf(outputOf(result)?.principal), 'principalId');
};

const standingWindowMilliseconds = 86_400_000;

export const liveSmokeGrantDocument = ({
  principalId,
  expiresAt,
}: {
  readonly principalId: string;
  readonly expiresAt: string;
}) => ({
  subject: { principalKind: 'agent', principalId },
  workspaceId: 'default',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['acct-1'] },
  instruments: { kind: 'list', values: ['BTC-USD'] },
  sides: { kind: 'list', values: ['buy'] },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'list', values: [{ bindingId: 'verification-venue', revision: 1 }] },
  perActionNotional: { kind: 'bounded', amount: '5' },
  rollingNotional: {
    kind: 'bounded',
    amount: '10',
    windowMilliseconds: standingWindowMilliseconds,
  },
  rollingCount: { kind: 'bounded', count: 2, windowMilliseconds: standingWindowMilliseconds },
  expiry: { kind: 'at', expiresAt },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

export const wideGrantDocument = (input: {
  readonly principalId: string;
  readonly expiresAt: string;
}): OutputRecord => ({
  ...liveSmokeGrantDocument(input),
  perActionNotional: { kind: 'bounded', amount: '20' },
  rollingNotional: {
    kind: 'bounded',
    amount: '100',
    windowMilliseconds: standingWindowMilliseconds,
  },
  rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: standingWindowMilliseconds },
});

export const createStandingAuthorization = ({
  daemon,
  human,
  document,
}: HumanCaller & { readonly document: OutputRecord }): Promise<unknown> =>
  requestAndAccept({
    daemon,
    human,
    proposal: { kind: 'create_standing_authorization', document },
  });

const listedGrants = (result: unknown): readonly OutputRecord[] => {
  const output = outputOf(result);
  if (output?.kind !== 'listed') {
    throw new Error(`expected listed standing authorizations ${JSON.stringify(result)}`);
  }
  return records(output.grants);
};

export const listAgentGrants = async ({
  daemon,
  secret,
}: AgentCaller): Promise<readonly OutputRecord[]> =>
  listedGrants(await invokeSecret(daemon, secret, 'authority.standing-authorization.list', {}));

export const listHumanGrants = async ({
  daemon,
  human,
}: HumanCaller): Promise<readonly OutputRecord[]> =>
  listedGrants(
    await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.standing-authorization.list',
      {},
      `human-grants-${randomUUID()}`,
    ),
  );

export const revokeGrant = ({
  daemon,
  human,
  id,
  expectedVersion,
}: HumanCaller & { readonly id: string; readonly expectedVersion: number }): Promise<unknown> =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.standing-authorization.revoke',
    { id, expectedVersion },
    `revoke-${randomUUID()}`,
  );

export const auditEventTypes = async ({
  daemon,
  human,
}: HumanCaller): Promise<readonly string[]> => {
  const eventTypes: string[] = [];
  let cursor: string | null = null;
  do {
    const read = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.read',
      { limit: 50, ...(cursor === null ? {} : { cursor }) },
      `audit-read-${randomUUID()}`,
    );
    const page = outputOf(read);
    if (page?.accepted !== true) throw new Error(`expected an audit page ${JSON.stringify(read)}`);
    for (const record of records(page.records)) eventTypes.push(textField(record, 'eventType'));
    cursor = typeof page.nextCursor === 'string' ? page.nextCursor : null;
  } while (cursor !== null);
  return eventTypes;
};

export const decideProposal = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly actionId: string;
  readonly outcome: 'approved_once' | 'changes_requested' | 'rejected';
  readonly pinPolicyRevision: boolean;
  readonly approvalValidity:
    | { readonly kind: 'milliseconds'; readonly milliseconds: number }
    | { readonly kind: 'no_expiry' }
    | null;
}): Promise<unknown> => {
  const { daemon, human, actionId } = input;
  const proposals = await listAssignedProposals({ daemon, human });
  const proposal = proposals.find((entry) => entry.actionId === actionId);
  if (proposal === undefined) {
    throw new Error(`expected an assigned proposal for ${actionId} ${JSON.stringify(proposals)}`);
  }
  const material = proposalDecisionChallengeMaterial({
    actionId,
    actionVersion: numberField(proposal, 'actionVersion'),
    planDigest: textField(proposal, 'planDigest'),
    materialDigest: textField(proposal, 'materialDigest'),
    assignmentVersion: numberField(proposal, 'assignmentVersion'),
    decisionEpoch: numberField(proposal, 'decisionEpoch'),
    humanAuthorityEpoch: numberField(proposal, 'humanAuthorityEpoch'),
  });
  const label = `${actionId}-${randomUUID()}`;
  const proof = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload: canonicalJsonBytes({
      materialVersions: material,
      operation: PROPOSAL_DECISION_DECIDE_OPERATION,
    }),
    requestId: `proposal-proof-${label}`,
    methodId: CHALLENGE_BEGIN_METHOD,
  });
  const begun = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.proposal-decision.begin',
    {
      actionId,
      sessionId: human.session.sessionId,
      proof: { ...proof, signature: Buffer.from(proof.signature).toString('base64url') },
    },
    `begin-proposal-${label}`,
  );
  const challenge = outputOf(begun);
  if (challenge?.kind !== 'begun') {
    throw new Error(`expected a begun decision ${JSON.stringify(begun)}`);
  }
  const expected = recordOf(challenge.expected);
  const challengeId = textField(challenge, 'challengeId');
  const challengeHex = textField(challenge, 'challenge');
  const signature = signBytes(
    decisionChallengeSigningBytes({
      challengeId,
      challenge: new Uint8Array(Buffer.from(challengeHex, 'hex')),
      operation: PROPOSAL_DECISION_DECIDE_OPERATION,
      materialVersions: material,
      humanId: human.humanId,
      admissionEpoch: human.admissionEpoch,
      runtimeInstanceId: human.session.runtimeInstanceId,
    }),
    human.privateKey,
  );
  return invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    input.outcome === 'approved_once'
      ? 'authority.proposal-decision.approve'
      : 'authority.proposal-decision.decline',
    {
      actionId,
      expectedActionVersion: numberField(expected, 'actionVersion'),
      expectedPlanDigest: textField(expected, 'planDigest'),
      expectedAssignmentVersion: numberField(expected, 'assignmentVersion'),
      ...(input.outcome === 'approved_once'
        ? { pinPolicyRevision: input.pinPolicyRevision, approvalValidity: input.approvalValidity }
        : { outcome: input.outcome }),
      sessionId: human.session.sessionId,
      challengeId,
      challenge: challengeHex,
      signature: Buffer.from(signature).toString('base64url'),
    },
    `decide-proposal-${label}`,
  );
};

const actionPollMilliseconds = 100;
const defaultActionWaitMilliseconds = 20_000;

export const waitForAction = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly actionId: string;
  readonly states: readonly string[];
  readonly timeoutMilliseconds?: number;
  readonly until?: (action: Readonly<Record<string, unknown>>) => boolean;
}): Promise<Readonly<Record<string, unknown>>> => {
  const { answer, reached } = await lookUntil(
    async () => {
      const read = await invokeSecret(input.daemon, input.secret, 'action.read', {
        actionId: input.actionId,
      });
      const action = recordOf(outputOf(read)?.action);
      const accepted =
        typeof action?.state === 'string' &&
        input.states.includes(action.state) &&
        (input.until === undefined || input.until(action));
      return { answer: read, reached: accepted ? action : undefined };
    },
    (read) => read.reached !== undefined,
    {
      within: input.timeoutMilliseconds ?? defaultActionWaitMilliseconds,
      pause: actionPollMilliseconds,
    },
  );
  if (reached === undefined) {
    throw new Error(
      `action ${input.actionId} did not reach ${input.states.join(' or ')}: ${JSON.stringify(answer)}`,
    );
  }
  return reached;
};

export const readVenueRecord = (
  daemon: Pick<VerificationDaemon, 'stateDirectory'>,
): Promise<VenueExternalRecord> =>
  Effect.runPromise(readVenueExternalRecord({ stateDirectory: daemon.stateDirectory }));

export const sixOfTenVenueConfiguration = (): VerificationVenueConfigurationInput => ({
  ...baseVenueConfiguration(),
  faults: [
    {
      trigger: { kind: 'submission_ordinal', ordinal: 1 },
      point: {
        kind: 'partial_completion',
        fills: [
          { quantity: '4', price: '0.98' },
          { quantity: '2', price: '1' },
        ],
        completion: { kind: 'none' },
      },
    },
  ],
});

export interface FaultCase {
  readonly daemon: VerificationDaemon;
  readonly human: HumanSession;
  readonly secret: string;
  readonly principalId: string;
}

const faultCaseGrantValidityMilliseconds = 3_600_000;

export const startFaultCase = async (
  venueConfiguration: VerificationVenueConfigurationInput,
): Promise<FaultCase> => {
  const daemon = await startVerificationDaemon({ layout: temporaryLayout(), venueConfiguration });
  try {
    const human = await authenticateHuman(daemon, 'global');
    const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
    const principalId = await agentPrincipalId({ daemon, secret });
    const expiresAt = new Date(Date.now() + faultCaseGrantValidityMilliseconds).toISOString();
    await createStandingAuthorization({
      daemon,
      human,
      document: wideGrantDocument({ principalId, expiresAt }),
    });
    return { daemon, human, secret, principalId };
  } catch (cause) {
    await stopDaemon(daemon);
    throw cause;
  }
};

export const recoverAsAgent = (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
}) =>
  pinnedClient(input.daemon, { kind: 'non-human-credential', secret: input.secret }).recover({
    operationId: OperationIdSchema.parse(input.operationId),
    idempotencyKey: input.idempotencyKey,
    requestId: `recover-${randomUUID()}`,
  });

export const cancelAsAgent = (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly actionId: string;
  readonly idempotencyKey: string;
}) => {
  const callerRequestId = `caller-${input.idempotencyKey}`;
  return invokeSecret(
    input.daemon,
    input.secret,
    'action.cancel',
    { idempotencyKey: input.idempotencyKey, callerRequestId, actionId: input.actionId },
    { idempotencyKey: input.idempotencyKey, requestId: callerRequestId },
  );
};

const cancellationPollMilliseconds = 100;
const cancellationWaitMilliseconds = 20_000;

export const waitForCancellationState = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly states: readonly string[];
}): Promise<OutputRecord> => {
  const reached = (replayed: OutputRecord | undefined): replayed is OutputRecord => {
    const state = recordOf(replayed?.request)?.state;
    return typeof state === 'string' && input.states.includes(state);
  };
  const replayed = await lookUntil(async () => outputOf(await cancelAsAgent(input)), reached, {
    within: cancellationWaitMilliseconds,
    pause: cancellationPollMilliseconds,
  });
  if (!reached(replayed)) {
    throw new Error(
      `cancellation of ${input.actionId} did not reach ${input.states.join(' or ')}: ${JSON.stringify(replayed)}`,
    );
  }
  return replayed;
};
