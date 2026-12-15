import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { createSecureContext } from 'node:tls';
import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import { expect } from 'vitest';
import {
  authenticationChallengeSigningBytes,
  sessionProofSigningBytes,
} from '@stendar/control/identity/sessions/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { DAEMON_CLIENT_PROTOCOL_LIMITS } from '../../../apps/local-runtime/src/composition/daemon.js';
import {
  publishedExecution,
  publishedOperation,
  publishedOperationIds,
} from '../../../apps/local-runtime/tests/fixtures/redesign/published-operations.js';
import { encodeInstallationCertificate } from '../../../apps/local-runtime/src/adapters/installation-certificate.js';
import {
  createTlsLocalIpcClientProtocolListener,
  type ClientProtocolListenerOptions,
} from '../../../apps/local-runtime/src/adapters/client-protocol-listener.js';
import {
  connectCuratedRuntime,
  resolveIntegrationRuntime,
  withProcessSessionKey,
  type SecretInputStream,
} from '../src/integration/index.js';
import type { CuratedConnection } from '../src/integration/curated-support.js';
import type { ProcessSessionKey } from '../src/integration/session-key.js';
import { markerGate } from '../src/integration/login-passphrase.js';

export const digest = 'a'.repeat(64);
export const token = 'fixture-token';
const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');

export const streams = () => {
  let out = '';
  let err = '';
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      out += String(chunk);
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      err += String(chunk);
      callback();
    },
  });
  return {
    stdout,
    stderr,
    text: () => ({ out, err }),
  };
};

const pemCertificate = (der: Uint8Array): string => {
  const base64 = Buffer.from(der).toString('base64');
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/gu)!.join('\n')}\n-----END CERTIFICATE-----\n`;
};

export const tlsIdentity = async () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const certificatePem = pemCertificate(
    await encodeInstallationCertificate({
      installationId: 'installation-cli-test',
      publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: new Date('2026-09-22T12:00:00.000Z'),
      serial: Uint8Array.from([1, 2, 3, 4]),
      sign: async (payload) => new Uint8Array(sign('sha256', payload, pair.privateKey)),
    }),
  );
  const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    certificatePem,
    privateKeyPem,
    secureContext: createSecureContext({ cert: certificatePem, key: privateKeyPem }),
    fingerprint: createHash('sha256')
      .update(new X509Certificate(certificatePem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'),
  };
};

export const principal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'fixture-principal',
  principalKind: 'agent',
  credentialId: 'fixture-credential',
  expiresAt: '2027-09-20T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'fixture-workspace',
  scopes: ['fixture.read'],
});

export const publicKeyObject = (publicKey: Uint8Array) => ({
  key: Buffer.concat([ed25519Prefix, Buffer.from(publicKey)]),
  format: 'der' as const,
  type: 'spki' as const,
});

export const listenerOptions = (
  overrides: Partial<ClientProtocolListenerOptions> = {},
): ClientProtocolListenerOptions => ({
  authenticate: (credential) =>
    credential.kind === 'non-human-credential' && credential.secret === token
      ? principal
      : undefined,
  protocolMajor: 1,
  catalogRevision: 'catalog_cli_fixture',
  requestBytes: DAEMON_CLIENT_PROTOCOL_LIMITS.requestBytes,
  responseBytes: DAEMON_CLIENT_PROTOCOL_LIMITS.responseBytes,
  maximumWaitMs: 5000,
  facilities: ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'],
  ceremonyMethods: [
    'identity.authentication.begin',
    'identity.authentication.complete',
    'identity.session.end',
  ],
  ceremony: async (request) => ({
    kind: 'ceremony-result',
    method: request.method,
    payload: request.payload,
  }),
  describe: (operationId) =>
    publishedOperationIds.includes(operationId)
      ? publishedOperation(operationId)
      : {
          contract: OperationReferenceSchema.parse({
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId: 'fixture.account.read',
            contractVersion: 1,
            inputDigest: digest,
            outputDigest: digest,
            contractDigest: digest,
          }),
          artifact: { name: 'fixture' },
        },
  invocationExecutionShape: (operation) => publishedExecution(operation.operationId) ?? 'immediate',
  invocationOutcome: () => ({ kind: 'succeeded' as const }),
  invoke: async (request) => ({
    revision: 'normalized-invocation-result.v1',
    kind: 'normalized-result',
    output: { accepted: true },
    trace: TraceCorrelationSchema.parse({
      revision: 'trace-correlation.v1',
      kind: 'trace-correlation',
      traceId: 'trace_fixture',
      requestId: request.requestId ?? 'req_missing',
    }),
  }),
  query: async (request) => ({
    revision: 'normalized-invocation-result.v1',
    kind: 'normalized-result',
    output: { rows: [] },
    trace: TraceCorrelationSchema.parse({
      revision: 'trace-correlation.v1',
      kind: 'trace-correlation',
      traceId: 'trace_fixture',
      requestId: request.requestId,
    }),
  }),
  recover: async () => ({ kind: 'record-unknown' }),
  wait: async (request) => ({
    kind: 'record-unchanged',
    record: request.record,
    version: request.lastObservedVersion,
    continuationAfterMs: request.durationMs,
  }),
  requestTimeoutMs: 6000,
  handlerDeadlineMs: 12000,
  maximumRequestsPerWindow: 100,
  rateLimitWindowMs: 1000,
  ...overrides,
});

type FixtureListenerOptions = Parameters<typeof createTlsLocalIpcClientProtocolListener>[0];

const refuseInTheRunningTest = (refusal: string): never => {
  expect.soft(undefined, refusal).toBeDefined();
  throw new Error(refusal);
};

export const describedAsPublished =
  (
    describe: ClientProtocolListenerOptions['describe'],
    refuse: (refusal: string) => never = refuseInTheRunningTest,
  ): ClientProtocolListenerOptions['describe'] =>
  (operationId, caller) => {
    const answer = describe(operationId, caller);
    if (answer === undefined) return answer;
    for (const named of new Set([operationId, answer.contract.operationId])) {
      if (!publishedOperationIds.includes(named)) continue;
      const published = publishedOperation(named);
      if (
        !isDeepStrictEqual(answer.contract, published.contract) ||
        !isDeepStrictEqual(answer.artifact, published.artifact)
      ) {
        refuse(
          `the fixture listener describes the published operation ${named} with a hand-written answer; describe it with publishedOperation`,
        );
      }
    }
    return answer;
  };

export const fixtureListener = (options: FixtureListenerOptions) =>
  createTlsLocalIpcClientProtocolListener({
    ...options,
    describe: describedAsPublished(options.describe),
  });

export type { ClientProtocolListenerOptions };

export const humanSessionFixture = (endSession: () => Promise<void> = async () => undefined) => {
  const publicKeys: Buffer[] = [];
  const endedSessions: string[] = [];
  const endProofs: object[] = [];
  let challengeKey: Uint8Array | undefined;
  const sessions = new Set<string>();
  const challenge = {
    id: `hch_${'ab'.repeat(16)}`,
    bytes: randomBytes(32),
    humanId: 'human_test',
    epoch: 3,
    runtimeInstanceId: `instance_${'cd'.repeat(16)}`,
  };
  const options: Pick<ClientProtocolListenerOptions, 'authenticate' | 'ceremony'> = {
    authenticate: (credential, request) => {
      if (credential.kind === 'non-human-credential') return undefined;
      if (credential.transcript.payloadDigest !== request.payloadDigest) return undefined;
      if (credential.transcript.method === 'identity.authentication.begin') {
        return credential.sessionId === 'pending' ? principal : undefined;
      }
      if (challengeKey === undefined) return undefined;
      const message = sessionProofSigningBytes({
        runtimeInstanceId: credential.transcript.runtimeInstanceId,
        sessionId: credential.transcript.sessionId,
        use: { kind: 'method', methodId: credential.transcript.method },
        payloadDigest: credential.transcript.payloadDigest,
        requestId: credential.transcript.requestId,
        clientTimestamp: credential.transcript.timestamp,
      });
      const ok = verify(
        null,
        Buffer.from(message),
        publicKeyObject(challengeKey),
        Buffer.from(credential.signature, 'base64url'),
      );
      if (!ok) return undefined;
      if (credential.transcript.method === 'identity.authentication.complete') return principal;
      return sessions.has(credential.sessionId) ? principal : undefined;
    },
    ceremony: async (request) => {
      if (request.method === 'identity.session.end') {
        const payload = request.payload;
        if (
          typeof payload !== 'object' ||
          payload === null ||
          !('proof' in payload) ||
          typeof payload.proof !== 'object' ||
          payload.proof === null ||
          !('sessionId' in payload.proof) ||
          typeof payload.proof.sessionId !== 'string'
        ) {
          throw new Error('malformed session-end proof');
        }
        endedSessions.push(payload.proof.sessionId);
        endProofs.push(payload.proof);
        await endSession();
        sessions.delete(payload.proof.sessionId);
        return {
          kind: 'ceremony-result' as const,
          method: request.method,
          payload: { kind: 'ended', sessionId: payload.proof.sessionId },
        };
      }
      const payload = request.payload as {
        clientPublicKey?: string;
        challengeId?: string;
        passphrase?: string;
        signature?: string;
      };
      if (request.method === 'identity.authentication.begin') {
        challengeKey = Uint8Array.from(Buffer.from(payload.clientPublicKey ?? '', 'base64url'));
        publicKeys.push(Buffer.from(challengeKey));
        return {
          kind: 'ceremony-result' as const,
          method: request.method,
          payload: {
            kind: 'challenge',
            challengeId: challenge.id,
            challenge: Buffer.from(challenge.bytes).toString('base64url'),
            humanId: challenge.humanId,
            admissionEpoch: challenge.epoch,
            runtimeInstanceId: challenge.runtimeInstanceId,
          },
        };
      }
      const signatureOk =
        challengeKey !== undefined &&
        verify(
          null,
          Buffer.from(
            authenticationChallengeSigningBytes({
              challengeId: challenge.id,
              challenge: challenge.bytes,
              humanId: challenge.humanId,
              admissionEpoch: challenge.epoch,
              runtimeInstanceId: challenge.runtimeInstanceId,
            }),
          ),
          publicKeyObject(challengeKey),
          Buffer.from(payload.signature ?? '', 'base64url'),
        );
      if (!signatureOk || payload.passphrase !== 'human-passphrase') {
        return {
          kind: 'ceremony-result' as const,
          method: request.method,
          payload: { kind: 'rejected' },
        };
      }
      const sessionId = `hse_${'ef'.repeat(16)}`;
      sessions.add(sessionId);
      return {
        kind: 'ceremony-result' as const,
        method: request.method,
        payload: {
          kind: 'authenticated',
          session: { sessionId, runtimeInstanceId: challenge.runtimeInstanceId },
        },
      };
    },
  };
  return { publicKeys, options, endedSessions, endProofs, sessions };
};

export const writeTrust = async (
  directory: string,
  identity: Awaited<ReturnType<typeof tlsIdentity>>,
) => {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'installation-trust.json'),
    JSON.stringify({
      certificatePem: identity.certificatePem,
      generation: 1,
      publicKeyFingerprint: identity.fingerprint,
    }),
  );
};

export type EnrolledHuman = 'with-human-id' | 'without-human-id' | { readonly humanId: string };

export const writeEnrollmentRecord = (directory: string, human: EnrolledHuman = 'with-human-id') =>
  writeFile(
    join(directory, 'enrollment-receipt.json'),
    JSON.stringify({
      version: 'enrollment-client.v1',
      attemptId: 'attempt_fixture',
      ...(human === 'with-human-id' ? { humanId: 'human_test' } : {}),
      ...(typeof human === 'object' ? { humanId: human.humanId } : {}),
    }),
  );

export const lifecycle = (recovery: Readonly<Record<string, unknown>>) => ({
  recovery,
  wait: { kind: 'not-applicable' },
  pagination: { kind: 'not-applicable' },
  freshness: { kind: 'not-applicable' },
  cancellationRequest: { kind: 'not-applicable' },
  stableInvocationRejectionCodes: ['INPUT_INVALID'],
});

export const layout = async () => {
  const root = await mkdtemp(join(tmpdir(), 'stendar-cli-'));
  const config = join(root, 'config');
  const state = join(root, 'state');
  const cache = join(root, 'cache');
  const home = join(root, 'home');
  const temp = join(root, 'tmp');
  await Promise.all([mkdir(config), mkdir(state), mkdir(cache), mkdir(home), mkdir(temp)]);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: cache,
    TMPDIR: temp,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
    STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
  };
  return {
    root,
    config,
    state,
    cache,
    home,
    temp,
    env,
    socketPath: join(state, 'ipc', 'runtime.sock'),
  };
};

export const secretStdin = (value: string): SecretInputStream =>
  Readable.from([Buffer.from(value)]) as SecretInputStream;

export const exerciseOwnedHumanCommand = async <A, E>(input: {
  readonly endSession?: () => Promise<void>;
  readonly listener?: Partial<ClientProtocolListenerOptions>;
  readonly use: (connection: CuratedConnection) => Effect.Effect<A, E>;
  readonly signal?: AbortSignal;
  readonly stderr?: Writable;
  readonly passphrase?: string;
}) => {
  const identity = await tlsIdentity();
  const paths = await layout();
  await writeTrust(paths.config, identity);
  await writeFile(
    join(paths.config, 'enrollment-receipt.json'),
    JSON.stringify({
      version: 'enrollment-client.v1',
      attemptId: 'attempt_fixture',
      humanId: 'human_test',
    }),
  );
  const human = humanSessionFixture(input.endSession);
  const borrowedSession = `hse_${'01'.repeat(16)}`;
  human.sessions.add(borrowedSession);
  const listener = await fixtureListener({
    ...listenerOptions({ ...input.listener, ...human.options }),
    socketPath: paths.socketPath,
    secureContext: identity.secureContext,
  });
  const captured = streams();
  const runtime = resolveIntegrationRuntime({
    env: paths.env,
    platform: 'linux',
    stdin: secretStdin(`${input.passphrase ?? 'human-passphrase'}\n`),
    stdinIsTTY: false,
    stdout: captured.stdout,
    stderr: input.stderr ?? captured.stderr,
    setExitCode: () => undefined,
  });
  let heldKey: ProcessSessionKey | undefined;
  try {
    const exit = await Effect.runPromiseExit(
      withProcessSessionKey((key) => {
        heldKey = key;
        return Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* connectCuratedRuntime(
              runtime,
              key,
              undefined,
              true,
              markerGate(),
            );
            return yield* input.use(connection);
          }),
        );
      }),
      input.signal === undefined ? undefined : { signal: input.signal },
    );
    return {
      exit,
      cleared: heldKey?.privateMaterialCleared(),
      ended: human.endedSessions,
      borrowedValid: human.sessions.has(borrowedSession),
      remaining: human.sessions.size,
      ...captured.text(),
    };
  } finally {
    await listener.close();
    await rm(paths.root, { recursive: true, force: true });
  }
};
