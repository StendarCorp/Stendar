import { createHash, randomBytes } from 'node:crypto';
import type { Writable } from 'node:stream';
import type { ClientProtocolCredential } from '@stendar/client-protocol';
import { createInstallationClient } from '@stendar/client-protocol/installation';
import {
  SESSION_END_METHOD,
  sessionProofSigningBytes,
} from '@stendar/control/identity/sessions/assembly';
import { Effect } from 'effect';
import type { LocatedEndpoint } from './execute.js';
import type { ProcessSessionKey } from './session-key.js';

interface AcknowledgedHumanSession {
  readonly sessionId: string;
  readonly runtimeInstanceId: string;
}

const humanSessionCleanupDeadlineMs = 5_000;

const cleanupWarning =
  'Warning: human session cleanup was not confirmed; server expiry remains the backstop.\n';

const warn = (stderr: Writable): void => {
  const ignore = (): void => undefined;
  try {
    stderr.once('error', ignore);
    stderr.write(cleanupWarning, (error) => {
      if (error === null || error === undefined) stderr.removeListener('error', ignore);
    });
  } catch {
    stderr.removeListener('error', ignore);
  }
};

const signedSessionProof = (input: {
  readonly key: ProcessSessionKey;
  readonly session: AcknowledgedHumanSession;
  readonly methodId: string;
  readonly payloadDigest: string;
  readonly requestId: string;
}) => {
  const proof = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    methodId: input.methodId,
    payloadDigest: input.payloadDigest,
    requestId: input.requestId,
    clientTimestamp: new Date().toISOString(),
  };
  const signature = input.key.sign(
    sessionProofSigningBytes({
      runtimeInstanceId: proof.runtimeInstanceId,
      sessionId: proof.sessionId,
      use: { kind: 'method', methodId: proof.methodId },
      payloadDigest: proof.payloadDigest,
      requestId: proof.requestId,
      clientTimestamp: proof.clientTimestamp,
    }),
  );
  return { ...proof, signature: Buffer.from(signature).toString('base64url') };
};

const endOwnedSession = async (input: {
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly session: AcknowledgedHumanSession;
}): Promise<void> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('human session cleanup deadline'));
    }, humanSessionCleanupDeadlineMs);
  });
  try {
    const payload = Buffer.from('{}');
    const ceremony = {
      method: SESSION_END_METHOD,
      payload: {
        payload: payload.toString('base64url'),
        proof: signedSessionProof({
          key: input.key,
          session: input.session,
          methodId: SESSION_END_METHOD,
          payloadDigest: createHash('sha256').update(payload).digest('hex'),
          requestId: `session-end-${randomBytes(12).toString('hex')}`,
        }),
      },
    } satisfies Parameters<ReturnType<typeof createInstallationClient>['ceremony']>[0];
    const ended = await Promise.race([
      createInstallationClient({
        socketPath: input.endpoint.socketPath,
        trustRecordPath: input.endpoint.trustRecordPath,
        signal: controller.signal,
        credential: humanSessionCredential({
          key: input.key,
          runtimeInstanceId: input.session.runtimeInstanceId,
          sessionId: input.session.sessionId,
          method: SESSION_END_METHOD,
          body: ceremony,
          requestId: `session-end-envelope-${randomBytes(12).toString('hex')}`,
        }),
      }).ceremony(ceremony),
      deadline,
    ]);
    if (
      typeof ended.payload !== 'object' ||
      ended.payload === null ||
      !('kind' in ended.payload) ||
      ended.payload.kind !== 'ended' ||
      !('sessionId' in ended.payload) ||
      ended.payload.sessionId !== input.session.sessionId
    ) {
      throw new Error('human session cleanup was not acknowledged');
    }
  } finally {
    clearTimeout(timer);
  }
};

export const acquireOwnedHumanSession = <E>(input: {
  readonly authenticate: Effect.Effect<AcknowledgedHumanSession, E>;
  readonly endpoint: LocatedEndpoint;
  readonly key: ProcessSessionKey;
  readonly stderr: Writable;
}) =>
  Effect.acquireRelease(input.authenticate, (session) =>
    Effect.tryPromise(() =>
      endOwnedSession({ endpoint: input.endpoint, key: input.key, session }),
    ).pipe(Effect.catchCause(() => Effect.sync(() => warn(input.stderr)))),
  );

export const humanSessionCredential = (input: {
  readonly key: ProcessSessionKey;
  readonly runtimeInstanceId: string;
  readonly sessionId: string;
  readonly method: string;
  readonly body: unknown;
  readonly requestId: string;
}): ClientProtocolCredential => {
  const proof = signedSessionProof({
    key: input.key,
    session: { runtimeInstanceId: input.runtimeInstanceId, sessionId: input.sessionId },
    methodId: input.method,
    payloadDigest: createHash('sha256').update(JSON.stringify(input.body)).digest('hex'),
    requestId: input.requestId,
  });
  return {
    kind: 'human-session-proof',
    sessionId: proof.sessionId,
    signature: proof.signature,
    transcript: {
      revision: 'human-session-transcript.v1',
      runtimeInstanceId: proof.runtimeInstanceId,
      sessionId: proof.sessionId,
      method: proof.methodId,
      payloadDigest: proof.payloadDigest,
      requestId: proof.requestId,
      timestamp: proof.clientTimestamp,
    },
  };
};
