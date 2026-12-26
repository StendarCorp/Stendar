import type { RelayTransport } from '../../src/adapters/relay-websocket.js';
import type { OwnerSelectionProofFiles } from '../../src/composition/owner-selection-proof.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Socket, connect as connectNet, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Cause, Clock, Effect, Exit, Fiber } from 'effect';
import { withoutAiClientMarkers } from '../../../../interfaces/cli/src/integration/index.ts';
import {
  requestAdmission,
  type AdmissionDecision,
  type AdmissionFailure,
} from '@stendar/client-protocol/installation';
import {
  createClientProtocolClient,
  createPinnedLocalIpcClientProtocolTransport,
  type ClientProtocolCredential,
} from '@stendar/client-protocol';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  CONTROL_CHANGE_DECIDE_OPERATION,
  decisionChallengeBytes,
  decisionChallengeMaterial,
} from '@stendar/control/authority/decisions';
import type { ControlChangeRequest } from '@stendar/control/authority/control-changes';
import {
  enrollmentCompletionPayloadDigest,
  enrollmentCompletionSigningBytes,
} from '@stendar/control/identity/enrollment/assembly';
import { DECISION_CHALLENGE_BEGIN_METHOD, encodePassphrase } from '@stendar/control/identity';
import {
  CHALLENGE_BEGIN_METHOD,
  SESSION_USE_METHOD,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  sessionProofSigningBytes,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import {
  createInstallationTrustRecordReader,
  recordEncryptedFileCustody,
} from '@stendar/client-protocol/installation';
import type { ClockReadings } from '../../src/adapters/trusted-clock.js';
import {
  RegistrationInventorySchema,
  createDaemonLogger,
  createRuntimeLogger,
  productionDaemonProgram,
  type RegistrationInventory,
} from '../../src/composition/daemon.js';
import type { ExecutionBindingAssembly } from '../../src/exchange-lifecycle/assembly.js';
import type { LineagePosture } from '@stendar/control/lifecycle';
import type { ProviderHttpTransport } from '@stendar/control/resources';
import { verificationLineageSnapshotEntries } from './exchange-lifecycle-binding.js';

type SigningKeyPair = { readonly publicKey: KeyObject; readonly privateKey: KeyObject };

export const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));
export const executableEntry = path.join(
  repositoryRoot,
  'apps/local-runtime/src/composition/executable-entry.ts',
);
export const packageRoot = path.join(repositoryRoot, 'apps/local-runtime');
export const secret = 'correct horse battery enrollment';

export const emittedRegistrationInventory = (): RegistrationInventory =>
  RegistrationInventorySchema.parse(
    JSON.parse(
      readFileSync(path.join(packageRoot, '.generated/registration-inventory.json'), 'utf8'),
    ),
  );

export const registrationInventoryWithout = (registration: {
  readonly namespace: string;
  readonly registeredByModuleId: string;
}): RegistrationInventory => {
  const inventory = emittedRegistrationInventory();
  const registrations = inventory.registrations.filter(
    (entry) =>
      entry.namespace !== registration.namespace ||
      entry.registeredByModuleId !== registration.registeredByModuleId,
  );
  if (registrations.length !== inventory.registrations.length - 1) {
    throw new Error(`expected to remove one ${registration.namespace} registration`);
  }
  return { ...inventory, registrations };
};
export const ignoredToken = 'daemon-token-must-be-ignored';
export const children: ChildProcess[] = [];
export const directories: string[] = [];
const logDescriptors: number[] = [];
const runningInProcessDaemons = new Set<() => Promise<void>>();
const admissionChannels = new Set<Socket>();
const readinessPattern = /"msg":"runtime ready ([^"\s]+)"/u;

export const cleanupCompositionHarness = async (): Promise<void> => {
  await Promise.all([...runningInProcessDaemons].map((stop) => stop()));
  for (const socket of admissionChannels) socket.destroy();
  admissionChannels.clear();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const descriptor of logDescriptors.splice(0)) closeSync(descriptor);
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const custodyPassphrase = 'composition-test-secret-store-passphrase';
const unlockDescriptorSlot = 3;
const admissionDescriptorSlot = 4;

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

export type CompositionLayout = ReturnType<typeof temporaryLayout>;

export const unlockedEnv = (
  env: NodeJS.ProcessEnv,
  passphrase: string = custodyPassphrase,
): NodeJS.ProcessEnv => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-unlock-'));
  directories.push(root);
  const file = path.join(root, 'unlock');
  writeFileSync(file, passphrase, { mode: 0o600 });
  return { ...env, STENDAR_UNLOCK_PASSPHRASE_FD: String(openSync(file, 'r')) };
};

export const unlockDescriptorEnv = {
  STENDAR_UNLOCK_PASSPHRASE_FD: String(unlockDescriptorSlot),
} as const satisfies NodeJS.ProcessEnv;

const admissionDescriptorEnv = {
  STENDAR_ENROLLMENT_ADMISSION_FD: String(admissionDescriptorSlot),
} as const satisfies NodeJS.ProcessEnv;

export const sendUnlockPassphrase = (
  child: ChildProcess,
  passphrase: string = custodyPassphrase,
): void => {
  const unlock = child.stdio[unlockDescriptorSlot];
  if (unlock === null || unlock === undefined || !('end' in unlock)) {
    throw new Error('the daemon child has no unlock descriptor');
  }
  unlock.on('error', () => undefined);
  unlock.end(passphrase);
};

export const markerFreeProcessEnv = (): NodeJS.ProcessEnv => withoutAiClientMarkers(process.env);

export const spawnUnlockedDaemon = (
  env: NodeJS.ProcessEnv,
  passphrase: string = custodyPassphrase,
): ChildProcess => {
  const child = spawn(process.execPath, ['--import', 'tsx', executableEntry], {
    cwd: packageRoot,
    env: {
      ...markerFreeProcessEnv(),
      ...env,
      ...unlockDescriptorEnv,
      ...admissionDescriptorEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  sendUnlockPassphrase(child, passphrase);
  return child;
};

export interface AdmissionClient {
  readonly admit: (publicKey: Uint8Array) => Promise<AdmissionDecision | AdmissionFailure>;
}

export type EnrollmentAdmission =
  | {
      readonly kind: 'requested';
      readonly key: SigningKeyPair;
      readonly decision: Promise<AdmissionDecision | AdmissionFailure>;
    }
  | { readonly kind: 'deferred'; readonly client: AdmissionClient };

export type AdmissionTiming = EnrollmentAdmission['kind'];

const admissionClientOf = (socket: Socket): AdmissionClient => {
  admissionChannels.add(socket);
  socket.on('error', () => undefined);
  let requested = false;
  return {
    admit: async (publicKey) => {
      if (requested) throw new Error('the admission descriptor takes one request');
      requested = true;
      try {
        return await Effect.runPromise(requestAdmission(socket, publicKey));
      } finally {
        admissionChannels.delete(socket);
      }
    },
  };
};

export const enrollmentAdmission = (
  client: AdmissionClient,
  timing: AdmissionTiming = 'requested',
): EnrollmentAdmission => {
  if (timing === 'deferred') return { kind: 'deferred', client };
  const key = generateKeyPairSync('ed25519');
  const decision = client.admit(rawPublicKey(key.publicKey));
  void decision.catch(() => undefined);
  return { kind: 'requested', key, decision };
};

const childAdmissionClient = (child: ChildProcess): AdmissionClient => {
  const stream = child.stdio[admissionDescriptorSlot];
  if (!(stream instanceof Socket)) throw new Error('the daemon child has no admission descriptor');
  return admissionClientOf(stream);
};

export const admissionDescriptorPair = async (): Promise<{
  readonly client: AdmissionClient;
  readonly daemonSide: Socket;
}> => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-admission-pair-'));
  directories.push(root);
  const server = createServer();
  const endpoint = path.join(root, 'pair');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    const accepted = new Promise<Socket>((resolve) => {
      server.once('connection', resolve);
    });
    const harnessSide = connectNet(endpoint);
    await new Promise<void>((resolve, reject) => {
      harnessSide.once('connect', resolve);
      harnessSide.once('error', reject);
    });
    const daemonSide = await accepted;
    admissionChannels.add(daemonSide);
    return { client: admissionClientOf(harnessSide), daemonSide };
  } finally {
    server.close();
  }
};

export const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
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

const credentialFor = (
  proof: SessionProof,
  method: string = SESSION_USE_METHOD,
): ClientProtocolCredential => ({
  kind: 'human-session-proof',
  sessionId: proof.sessionId,
  signature: Buffer.from(proof.signature).toString('base64url'),
  transcript: {
    revision: 'human-session-transcript.v1',
    runtimeInstanceId: proof.runtimeInstanceId,
    sessionId: proof.sessionId,
    method,
    payloadDigest: proof.payloadDigest,
    requestId: proof.requestId,
    timestamp: proof.clientTimestamp,
  },
});

export const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

export const textField = (value: unknown, field: string): string => {
  const record = recordOf(value);
  const fieldValue = record?.[field];
  if (typeof fieldValue !== 'string' || fieldValue.length === 0) {
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  }
  return fieldValue;
};

export const completionSignature = (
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

export const requestedAdmission = (
  admission: EnrollmentAdmission,
): {
  readonly key: SigningKeyPair;
  readonly decision: Promise<AdmissionDecision | AdmissionFailure>;
} => {
  if (admission.kind === 'requested') return admission;
  const key = generateKeyPairSync('ed25519');
  return { key, decision: admission.client.admit(rawPublicKey(key.publicKey)) };
};

export interface DaemonEndpoints {
  readonly runtimeSocket: string;
  readonly admission: EnrollmentAdmission;
  readonly trustRecordPath: string;
  readonly stateDirectory: string;
  readonly configDirectory: string;
}

export interface ReadyDaemon extends DaemonEndpoints {
  readonly child: ChildProcess;
  readonly stderr: () => string;
}

export interface InProcessDaemon extends DaemonEndpoints {
  readonly logLines: () => readonly string[];
  readonly stop: () => Promise<void>;
}

export const startDaemon = async (
  env: NodeJS.ProcessEnv,
  trustRecordPath: string,
  options: { readonly admission?: AdmissionTiming } = {},
): Promise<ReadyDaemon> => {
  let stderr = '';
  const child = spawnUnlockedDaemon(env);
  const admission = enrollmentAdmission(childAdmissionClient(child), options.admission);
  const runtimeSocket = await new Promise<string>((resolve, reject) => {
    const finish = (cause: Error) => {
      reject(cause);
    };
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const runtimeSocket = readinessPattern.exec(stderr)?.[1];
      if (runtimeSocket !== undefined) {
        resolve(runtimeSocket.replace('<state>', env.STENDAR_LOCAL_RUNTIME_STATE_DIR ?? ''));
      }
    });
    child.once('exit', (code) => {
      finish(new Error(`daemon exited ${String(code)} before ready\n${stderr}`));
    });
  });
  return {
    child,
    stderr: () => stderr,
    runtimeSocket,
    admission,
    trustRecordPath,
    stateDirectory: env.STENDAR_LOCAL_RUNTIME_STATE_DIR ?? '',
    configDirectory: env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR ?? '',
  };
};

export const recordedDaemonLog = (layout: CompositionLayout) => {
  const file = path.join(layout.root, 'daemon-diagnostics.log');
  const descriptor = openSync(file, 'a', 0o600);
  logDescriptors.push(descriptor);
  return {
    logger: createDaemonLogger({ env: layout.env, platform: process.platform, descriptor }),
    lines: (): readonly string[] =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0),
  };
};

const fixedTransport = (transport: ProviderHttpTransport) => ({
  acquire: () => Effect.succeed(transport),
});

export const startInProcessDaemon = async (input: {
  readonly layout: CompositionLayout;
  readonly registrationInventory?: unknown;
  readonly onLog?: (line: string) => void;
  readonly lineagePosture?: LineagePosture;
  readonly executionBindings?: readonly ExecutionBindingAssembly[];
  readonly controlledTime?: {
    readonly readings: ClockReadings;
    readonly clock: Clock.Clock;
  };
  readonly verificationTransports?: ReadonlyMap<string, ProviderHttpTransport>;
  readonly relayTransport?: RelayTransport;
  readonly ownerSelectionProofFiles?: OwnerSelectionProofFiles;
  readonly messagingTransport?: ProviderHttpTransport;
  readonly admission?: AdmissionTiming;
}): Promise<InProcessDaemon> => {
  const { client, daemonSide } = await admissionDescriptorPair();
  const admission = enrollmentAdmission(client, input.admission);
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let phase: 'starting' | 'ready' = 'starting';
    let stopping: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      stopping ??= Effect.runPromise(Fiber.interrupt(fiber));
      return stopping;
    };
    const logger = createRuntimeLogger((_level, payload) => {
      lines.push(payload);
      input.onLog?.(payload);
      if (phase !== 'starting') return;
      const runtimeSocket = readinessPattern.exec(payload)?.[1];
      if (runtimeSocket === undefined) return;
      phase = 'ready';
      resolve({
        runtimeSocket,
        admission,
        trustRecordPath: path.join(input.layout.configDirectory, 'installation-trust.json'),
        stateDirectory: input.layout.stateDirectory,
        configDirectory: input.layout.configDirectory,
        logLines: () => [...lines],
        stop,
      });
    });
    const fiber = Effect.runFork(
      productionDaemonProgram({
        env: unlockedEnv(input.layout.env),
        platform: process.platform,
        logger,
        enrollmentAdmission: daemonSide,
        ...(input.registrationInventory === undefined
          ? {}
          : { registrationInventory: input.registrationInventory }),
        ...(input.lineagePosture === undefined ? {} : { lineagePosture: input.lineagePosture }),
        ...(input.executionBindings === undefined
          ? {}
          : { executionBindings: input.executionBindings }),
        additionalSnapshotEntries: verificationLineageSnapshotEntries(input.lineagePosture),
        ...(input.controlledTime === undefined ? {} : { clock: input.controlledTime.readings }),
        ...(input.relayTransport === undefined ? {} : { relayTransport: input.relayTransport }),
        ...(input.ownerSelectionProofFiles === undefined
          ? {}
          : { ownerSelectionProofFiles: input.ownerSelectionProofFiles }),
        ...(input.messagingTransport === undefined
          ? {}
          : { messagingTransport: fixedTransport(input.messagingTransport) }),
        ...(input.verificationTransports === undefined
          ? {}
          : { verificationTransports: input.verificationTransports }),
      }).pipe(Effect.scoped, (program) =>
        input.controlledTime === undefined
          ? program
          : Effect.provideService(program, Clock.Clock, input.controlledTime.clock),
      ),
    );
    runningInProcessDaemons.add(stop);
    fiber.addObserver((exit) => {
      runningInProcessDaemons.delete(stop);
      if (phase !== 'starting') return;
      reject(
        new Error(`daemon ended before ready\n${lines.join('\n')}`, {
          ...(Exit.isFailure(exit) ? { cause: Cause.squash(exit.cause) } : {}),
        }),
      );
    });
  });
};

export const pinnedClient = (daemon: DaemonEndpoints, credential?: ClientProtocolCredential) =>
  createClientProtocolClient({
    protocolMajor: 1,
    transport: createPinnedLocalIpcClientProtocolTransport({
      socketPath: daemon.runtimeSocket,
      trustRecordReader: createInstallationTrustRecordReader(daemon.trustRecordPath),
      ...(credential === undefined ? {} : { credential }),
    }),
  });

export const authedClient = (
  daemon: DaemonEndpoints,
  privateKey: KeyObject,
  session: { readonly runtimeInstanceId: string; readonly sessionId: string },
  payload: Uint8Array,
  requestId: string,
) => pinnedClient(daemon, credentialFor(proofFor({ privateKey, session, payload, requestId })));

export const beginDecisionChallenge = async (
  daemon: DaemonEndpoints,
  human: HumanSession,
  change: {
    readonly operation: string;
    readonly materialVersions: Readonly<Record<string, number>>;
  },
  requestId: string,
) => {
  const payload = canonicalJsonBytes(change);
  const { use, ...proof } = proofFor({
    privateKey: human.privateKey,
    session: human.session,
    payload,
    requestId: `${requestId}-proof`,
    methodId: CHALLENGE_BEGIN_METHOD,
  });
  if (use.kind !== 'method') throw new Error('expected a method proof');
  const ceremony = {
    method: DECISION_CHALLENGE_BEGIN_METHOD,
    payload: {
      ...change,
      payload: Buffer.from(payload).toString('base64url'),
      proof: {
        ...proof,
        methodId: use.methodId,
        signature: Buffer.from(proof.signature).toString('base64url'),
      },
    },
  };
  const begun = await pinnedClient(
    daemon,
    credentialFor(
      proofFor({
        privateKey: human.privateKey,
        session: human.session,
        payload: Buffer.from(JSON.stringify(ceremony)),
        requestId,
        methodId: ceremony.method,
      }),
      ceremony.method,
    ),
  ).ceremony(ceremony);
  const challengeId = textField(begun.payload, 'challengeId');
  return {
    challengeId,
    signature: Buffer.from(
      signBytes(
        decisionChallengeSigningBytes({
          challengeId,
          challenge: Buffer.from(textField(begun.payload, 'challenge'), 'base64url'),
          ...change,
          humanId: human.humanId,
          admissionEpoch: human.admissionEpoch,
          runtimeInstanceId: human.session.runtimeInstanceId,
        }),
        human.privateKey,
      ),
    ).toString('base64url'),
  };
};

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
  return authedClient(
    daemon,
    privateKey,
    session,
    Buffer.from(JSON.stringify(invocation)),
    requestId,
  ).invoke(invocation);
};

export const authenticateHuman = async (
  daemon: DaemonEndpoints,
  routeChoice: 'decline' | 'global' = 'decline',
): Promise<{
  readonly privateKey: KeyObject;
  readonly humanId: string;
  readonly admissionEpoch: number;
  readonly session: { readonly runtimeInstanceId: string; readonly sessionId: string };
}> => {
  const anonymous = pinnedClient(daemon);
  const { key: enrolledKey, decision } = requestedAdmission(daemon.admission);
  const admission = await decision;
  if (admission.kind !== 'admitted') {
    throw new Error(`admission was not admitted: ${JSON.stringify(admission)}`);
  }
  const { attemptId } = admission;
  const completed = await anonymous.ceremony({
    method: 'identity.enrollment.complete',
    payload: {
      attemptId,
      signature: completionSignature(enrolledKey.privateKey, attemptId, secret, routeChoice),
      secret,
      routeChoice,
      recoveryCodeChoice: 'decline',
    },
  });
  const completedPayload = recordOf(completed.payload);
  if (completedPayload?.kind !== 'enrolled') throw new Error('enrollment did not complete');
  const humanId = textField(recordOf(completedPayload.receipt), 'humanId');
  return loginHuman(daemon, humanId);
};

export const beginAuthentication = async (daemon: DaemonEndpoints, humanId: string) => {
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
  return { privateKey, humanId, challengeId, challengeBytes, admissionEpoch, runtimeInstanceId };
};

export const completeAuthentication = async (
  daemon: DaemonEndpoints,
  begun: Awaited<ReturnType<typeof beginAuthentication>>,
) => {
  const { privateKey, humanId, challengeId, challengeBytes, admissionEpoch, runtimeInstanceId } =
    begun;
  const authenticated = await pinnedClient(daemon).ceremony({
    method: 'identity.authentication.complete',
    payload: {
      challengeId,
      passphrase: secret,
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
  return recordOf(authenticated.payload);
};

export const loginHuman = async (
  daemon: DaemonEndpoints,
  humanId: string,
): Promise<{
  readonly privateKey: KeyObject;
  readonly humanId: string;
  readonly admissionEpoch: number;
  readonly session: { readonly runtimeInstanceId: string; readonly sessionId: string };
}> => {
  const begun = await beginAuthentication(daemon, humanId);
  const sessionPayload = await completeAuthentication(daemon, begun);
  if (sessionPayload?.kind !== 'authenticated') throw new Error('authentication did not complete');
  return {
    privateKey: begun.privateKey,
    humanId,
    admissionEpoch: begun.admissionEpoch,
    session: {
      sessionId: textField(sessionPayload, 'sessionId'),
      runtimeInstanceId: textField(sessionPayload, 'runtimeInstanceId'),
    },
  };
};

const numberField = (value: unknown, field: string): number => {
  const record = recordOf(value);
  const fieldValue = record?.[field];
  if (typeof fieldValue !== 'number' || !Number.isSafeInteger(fieldValue)) {
    throw new Error(`expected ${field} in ${JSON.stringify(value)}`);
  }
  return fieldValue;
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
  return client.invoke(invocation);
};

interface HumanSession {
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

export const beginControlChangeDecision = async (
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
