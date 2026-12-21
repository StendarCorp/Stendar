import { Effect } from 'effect';
import type { VerifiedPrincipalContext } from '../contracts/domain-envelopes.js';
import type { EnrollmentState } from './enrollment/assembly.js';
import type { AuthenticatorRecoveryResult } from './recovery/assembly.js';
import type { HumanSession, HumanSessionService, SessionProof } from './sessions/assembly.js';
import {
  humanId,
  type HumanId,
  ENROLLMENT_BEGIN_METHOD,
  ENROLLMENT_COMPLETE_METHOD,
  ENROLLMENT_RECEIPT_METHOD,
  ENROLLMENT_CANCEL_METHOD,
  AUTHENTICATION_BEGIN_METHOD,
  AUTHENTICATION_COMPLETE_METHOD,
  DECISION_CHALLENGE_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_OPERATION,
  AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
  OWNER_SELECT_METHOD,
  type OwnerSelectionSecret,
} from './index.js';

export const identityCeremonyMethods = [
  ENROLLMENT_BEGIN_METHOD,
  ENROLLMENT_COMPLETE_METHOD,
  ENROLLMENT_RECEIPT_METHOD,
  ENROLLMENT_CANCEL_METHOD,
  AUTHENTICATION_BEGIN_METHOD,
  AUTHENTICATION_COMPLETE_METHOD,
  'identity.session.end',
  DECISION_CHALLENGE_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_BEGIN_METHOD,
  AUTHENTICATOR_RECOVERY_OPERATION,
  AUTHENTICATOR_RECOVERY_RECEIPT_METHOD,
  OWNER_SELECT_METHOD,
] as const;

export type IdentityCeremonyMethod = (typeof identityCeremonyMethods)[number];

export interface IdentityCeremonyRequest {
  readonly method: string;
  readonly payload: unknown;
  readonly caller?: VerifiedPrincipalContext;
}

export interface IdentityCeremonyResponse {
  readonly method: string;
  readonly payload: unknown;
}

export interface EnrollmentCompletionRequest {
  readonly attemptId: string;
  readonly signature: Uint8Array;
  readonly secret: unknown;
  readonly routeChoice: 'global' | 'decline';
  readonly recoveryCodeChoice: 'create' | 'decline';
}

export interface AuthenticatorRecoveryRequest {
  readonly humanId: HumanId;
  readonly code: unknown;
  readonly replacementPassphrase: unknown;
  readonly namedAuthenticatorId: string;
  readonly revokedAuthenticatorIds: readonly string[] | undefined;
  readonly expectedCredentialVersion: number;
  readonly expectedRevocationVersion: number;
  readonly challenge: Uint8Array;
  readonly challengeId: string;
  readonly attemptId: string;
  readonly clientPublicKey: Uint8Array;
  readonly signature: Uint8Array;
  readonly codeSignature: Uint8Array;
}

export type AuthenticatorRecoveryBeginRequest = Omit<
  AuthenticatorRecoveryRequest,
  | 'expectedCredentialVersion'
  | 'expectedRevocationVersion'
  | 'challenge'
  | 'challengeId'
  | 'code'
  | 'signature'
  | 'codeSignature'
>;

export interface IdentityCeremonyDependencies {
  readonly readEnrollmentState: () => Promise<EnrollmentState>;
  readonly completeEnrollment: (request: EnrollmentCompletionRequest) => Promise<unknown>;
  readonly readEnrollmentReceipt: (request: {
    readonly attemptId: string;
    readonly signature: Uint8Array;
  }) => Promise<unknown>;
  readonly cancelEnrollment: (request: {
    readonly attemptId: string;
    readonly signature: Uint8Array;
  }) => Promise<unknown>;
  readonly sessions: HumanSessionService;
  readonly beginAuthenticatorRecovery: (
    request: AuthenticatorRecoveryBeginRequest,
  ) => Promise<unknown>;
  readonly recoverAuthenticator: (request: AuthenticatorRecoveryRequest) => Promise<unknown>;
  readonly selectOwner: (request: {
    readonly caller: VerifiedPrincipalContext | undefined;
    readonly proof: SessionProof;
    readonly payload: Uint8Array;
    readonly secret: OwnerSelectionSecret;
  }) => Promise<unknown>;
  readonly readAuthenticatorRecoveryReceipt: (request: {
    readonly humanId: HumanId;
    readonly attemptId: string;
    readonly clientPublicKey: Uint8Array;
    readonly signature: Uint8Array;
  }) => Promise<unknown>;
}

const rejected = (method: string, reason: string): IdentityCeremonyResponse => ({
  method,
  payload: { kind: 'rejected', reason },
});

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const recordOf = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  isRecord(value) ? value : undefined;

const exactBytes = (value: unknown, length: number): Uint8Array | undefined => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength !== length || bytes.toString('base64url') !== value) return undefined;
  return new Uint8Array(bytes);
};

const boundedBytes = (value: unknown, maximum: number): Uint8Array | undefined => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{0,2097152}$/u.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.byteLength > maximum || bytes.toString('base64url') !== value) return undefined;
  return new Uint8Array(bytes);
};

const text = (value: unknown, maximum: number): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : undefined;

const proofFrom = (value: unknown): SessionProof | undefined => {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const signature = exactBytes(record.signature, 64);
  if (
    signature === undefined ||
    typeof record.runtimeInstanceId !== 'string' ||
    typeof record.sessionId !== 'string' ||
    typeof record.methodId !== 'string' ||
    typeof record.payloadDigest !== 'string' ||
    typeof record.requestId !== 'string' ||
    typeof record.clientTimestamp !== 'string'
  ) {
    return undefined;
  }
  return {
    runtimeInstanceId: record.runtimeInstanceId,
    sessionId: record.sessionId,
    use: { kind: 'method', methodId: record.methodId },
    payloadDigest: record.payloadDigest,
    requestId: record.requestId,
    clientTimestamp: record.clientTimestamp,
    signature,
  };
};

const sessionView = (session: HumanSession) => ({
  kind: 'authenticated' as const,
  sessionId: session.sessionId,
  humanId: session.humanId,
  runtimeInstanceId: session.runtimeInstanceId,
  authenticatedAt: session.authenticatedAt,
  expiresAt: session.expiresAt,
  authorityEpoch: session.authorityEpoch,
});

const safeRecovery = (result: unknown): unknown => {
  const record = recordOf(result);
  if (record === undefined || typeof record.kind !== 'string') {
    return { kind: 'rejected', reason: 'malformed' };
  }
  if (record.kind === 'recovered') {
    return {
      kind: 'recovered',
      attemptId: record.attemptId,
      humanId: record.humanId,
      remainingCodeCount: record.remainingCodeCount,
      credentialVersion: record.credentialVersion,
      revocationVersion: record.revocationVersion,
      recordedAt: record.recordedAt,
    };
  }
  if (record.kind === 'rejected') return { kind: 'rejected', reason: record.reason };
  if (record.kind === 'invalid-secret') return { kind: 'invalid-secret', reason: record.reason };
  if (record.kind === 'admission-limited' || record.kind === 'dependency-failure') {
    return { kind: record.kind };
  }
  return { kind: 'rejected', reason: 'malformed' };
};

const completionRequest = (payload: unknown): EnrollmentCompletionRequest | undefined => {
  const record = recordOf(payload);
  if (record === undefined) return undefined;
  const signature = exactBytes(record.signature, 64);
  const attemptId = text(record.attemptId, 128);
  if (signature === undefined || attemptId === undefined) return undefined;
  if (record.routeChoice !== 'global' && record.routeChoice !== 'decline') return undefined;
  if (record.recoveryCodeChoice !== 'create' && record.recoveryCodeChoice !== 'decline') {
    return undefined;
  }
  return {
    attemptId,
    signature,
    secret: record.secret,
    routeChoice: record.routeChoice,
    recoveryCodeChoice: record.recoveryCodeChoice,
  };
};

const recoveryRequest = (payload: unknown): AuthenticatorRecoveryRequest | undefined => {
  const record = recordOf(payload);
  if (record === undefined) return undefined;
  const signature = exactBytes(record.signature, 64);
  const codeSignature = exactBytes(record.codeSignature, 64);
  const clientPublicKey = exactBytes(record.clientPublicKey, 32);
  const challenge = exactBytes(record.challenge, 32);
  const humanText = text(record.humanId, 128);
  const namedAuthenticatorId = text(record.namedAuthenticatorId, 128);
  const attemptId = text(record.attemptId, 128);
  const challengeId = text(record.challengeId, 128);
  if (
    signature === undefined ||
    codeSignature === undefined ||
    clientPublicKey === undefined ||
    challenge === undefined ||
    humanText === undefined ||
    namedAuthenticatorId === undefined ||
    attemptId === undefined ||
    challengeId === undefined ||
    typeof record.expectedCredentialVersion !== 'number' ||
    typeof record.expectedRevocationVersion !== 'number'
  ) {
    return undefined;
  }
  let parsedHuman;
  try {
    parsedHuman = humanId(humanText);
  } catch {
    return undefined;
  }
  const revoked =
    record.revokedAuthenticatorIds === undefined
      ? undefined
      : Array.isArray(record.revokedAuthenticatorIds) &&
          record.revokedAuthenticatorIds.every((entry) => typeof entry === 'string')
        ? record.revokedAuthenticatorIds
        : null;
  if (revoked === null) return undefined;
  return {
    humanId: parsedHuman,
    code: record.code,
    replacementPassphrase: record.replacementPassphrase,
    namedAuthenticatorId,
    revokedAuthenticatorIds: revoked,
    expectedCredentialVersion: record.expectedCredentialVersion,
    expectedRevocationVersion: record.expectedRevocationVersion,
    challenge,
    challengeId,
    attemptId,
    clientPublicKey,
    signature,
    codeSignature,
  };
};

const recoveryBeginRequest = (payload: unknown): AuthenticatorRecoveryBeginRequest | undefined => {
  const record = recordOf(payload);
  if (record === undefined) return undefined;
  const clientPublicKey = exactBytes(record.clientPublicKey, 32);
  const humanText = text(record.humanId, 128);
  const namedAuthenticatorId = text(record.namedAuthenticatorId, 128);
  const attemptId = text(record.attemptId, 128);
  if (
    clientPublicKey === undefined ||
    humanText === undefined ||
    namedAuthenticatorId === undefined ||
    attemptId === undefined
  ) {
    return undefined;
  }
  let parsedHuman;
  try {
    parsedHuman = humanId(humanText);
  } catch {
    return undefined;
  }
  const revoked =
    record.revokedAuthenticatorIds === undefined
      ? undefined
      : Array.isArray(record.revokedAuthenticatorIds) &&
          record.revokedAuthenticatorIds.every(
            (entry) => typeof entry === 'string' && entry.length > 0 && entry.length <= 128,
          )
        ? record.revokedAuthenticatorIds
        : null;
  if (revoked === null) return undefined;
  return {
    humanId: parsedHuman,
    replacementPassphrase: record.replacementPassphrase,
    namedAuthenticatorId,
    revokedAuthenticatorIds: revoked,
    attemptId,
    clientPublicKey,
  };
};

const attemptProof = (
  value: unknown,
): { readonly attemptId: string; readonly signature: Uint8Array } | undefined => {
  const record = recordOf(value);
  const attemptId = text(record?.attemptId, 128);
  const signature = exactBytes(record?.signature, 64);
  if (attemptId === undefined || signature === undefined) return undefined;
  return { attemptId, signature };
};

export const createIdentityCeremonyHandler = (dependencies: IdentityCeremonyDependencies) => {
  const sessions = dependencies.sessions;
  return async (request: IdentityCeremonyRequest): Promise<IdentityCeremonyResponse> => {
    const method = request.method;
    if (method === 'identity.enrollment.begin') {
      return { method, payload: await dependencies.readEnrollmentState() };
    }
    if (method === 'identity.enrollment.complete') {
      const completion = completionRequest(request.payload);
      if (completion === undefined) return rejected(method, 'malformed');
      return { method, payload: await dependencies.completeEnrollment(completion) };
    }
    if (method === 'identity.enrollment.receipt') {
      const proof = attemptProof(request.payload);
      if (proof === undefined) return rejected(method, 'malformed');
      return { method, payload: await dependencies.readEnrollmentReceipt(proof) };
    }
    if (method === 'identity.enrollment.cancel') {
      const proof = attemptProof(request.payload);
      if (proof === undefined) return rejected(method, 'malformed');
      return { method, payload: await dependencies.cancelEnrollment(proof) };
    }
    if (method === 'identity.authentication.begin') {
      const record = recordOf(request.payload);
      const key = exactBytes(record?.clientPublicKey, 32);
      const id = text(record?.humanId, 128);
      if (record === undefined || key === undefined || id === undefined) {
        return rejected(method, 'malformed');
      }
      let parsedHuman;
      try {
        parsedHuman = humanId(id);
      } catch {
        return rejected(method, 'malformed');
      }
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({ humanId: parsedHuman, clientPublicKey: key }),
      );
      if (begun.kind !== 'challenge') return { method, payload: begun };
      return {
        method,
        payload: {
          kind: 'challenge',
          challengeId: begun.challengeId,
          challenge: Buffer.from(begun.challenge).toString('base64url'),
          expiresAt: begun.expiresAt,
          admissionEpoch: begun.admissionEpoch,
          runtimeInstanceId: begun.runtimeInstanceId,
        },
      };
    }
    if (method === 'identity.authentication.complete') {
      const record = recordOf(request.payload);
      const signature = exactBytes(record?.signature, 64);
      const challengeId = text(record?.challengeId, 128);
      if (record === undefined || signature === undefined || challengeId === undefined) {
        return rejected(method, 'malformed');
      }
      const completed = await Effect.runPromise(
        sessions.completeAuthentication({
          challengeId,
          passphrase: record.passphrase,
          signature,
        }),
      );
      if (completed.kind !== 'authenticated') return { method, payload: completed };
      return { method, payload: sessionView(completed.session) };
    }
    if (method === 'identity.session.end') {
      const record = recordOf(request.payload);
      const proof = proofFrom(record?.proof);
      const payload = boundedBytes(record?.payload, 1_048_576);
      if (record === undefined || proof === undefined || payload === undefined) {
        return rejected(method, 'malformed');
      }
      const ended = await Effect.runPromise(sessions.endSession({ proof, payload }));
      return { method, payload: ended };
    }
    if (method === 'authority.decision-challenge.begin') {
      const record = recordOf(request.payload);
      const proof = proofFrom(record?.proof);
      const payload = boundedBytes(record?.payload, 1_048_576);
      const operation = text(record?.operation, 256);
      const versions = recordOf(record?.materialVersions);
      const materialVersions: Record<string, number> = {};
      if (versions !== undefined) {
        for (const [key, version] of Object.entries(versions)) {
          if (typeof version !== 'number') {
            return rejected(method, 'malformed');
          }
          materialVersions[key] = version;
        }
      }
      if (
        record === undefined ||
        proof === undefined ||
        payload === undefined ||
        operation === undefined ||
        versions === undefined
      ) {
        return rejected(method, 'malformed');
      }
      const begun = await Effect.runPromise(
        sessions.beginChallenge({
          proof,
          payload,
          operation,
          materialVersions,
        }),
      );
      if (begun.kind !== 'challenge') return { method, payload: begun };
      return {
        method,
        payload: {
          kind: 'challenge',
          challengeId: begun.challengeId,
          challenge: Buffer.from(begun.challenge).toString('base64url'),
          expiresAt: begun.expiresAt,
        },
      };
    }
    if (method === 'identity.authenticator.recovery.begin') {
      const recovery = recoveryBeginRequest(request.payload);
      if (recovery === undefined) return rejected(method, 'malformed');
      try {
        const result = recordOf(await dependencies.beginAuthenticatorRecovery(recovery));
        if (
          result?.kind === 'challenge' &&
          typeof result.challengeId === 'string' &&
          result.challenge instanceof Uint8Array &&
          typeof result.expiresAt === 'string' &&
          typeof result.credentialVersion === 'number' &&
          typeof result.revocationVersion === 'number'
        ) {
          return {
            method,
            payload: {
              kind: 'challenge',
              challengeId: result.challengeId,
              challenge: Buffer.from(result.challenge).toString('base64url'),
              expiresAt: result.expiresAt,
              credentialVersion: result.credentialVersion,
              revocationVersion: result.revocationVersion,
            },
          };
        }
        return { method, payload: safeRecovery(result) };
      } catch {
        return { method, payload: { kind: 'dependency-failure' } };
      }
    }
    if (method === 'identity.authenticator.recover') {
      const recovery = recoveryRequest(request.payload);
      if (recovery === undefined) return rejected(method, 'malformed');
      try {
        const result = await dependencies.recoverAuthenticator(recovery);
        return { method, payload: safeRecovery(result) };
      } catch {
        return { method, payload: { kind: 'dependency-failure' } };
      }
    }
    if (method === 'identity.authenticator.recovery.receipt') {
      const record = recordOf(request.payload);
      const humanText = text(record?.humanId, 128);
      const attemptId = text(record?.attemptId, 128);
      const clientPublicKey = exactBytes(record?.clientPublicKey, 32);
      const signature = exactBytes(record?.signature, 64);
      if (
        humanText === undefined ||
        attemptId === undefined ||
        clientPublicKey === undefined ||
        signature === undefined
      ) {
        return rejected(method, 'malformed');
      }
      try {
        return {
          method,
          payload: await dependencies.readAuthenticatorRecoveryReceipt({
            humanId: humanId(humanText),
            attemptId,
            clientPublicKey,
            signature,
          }),
        };
      } catch {
        return { method, payload: { kind: 'dependency-failure' } };
      }
    }
    if (method === OWNER_SELECT_METHOD) {
      const record = recordOf(request.payload);
      const proof = proofFrom(record?.proof);
      const payload = boundedBytes(record?.payload, 4096);
      const code = text(record?.code, 64);
      const stateProof = text(record?.stateProof, 128);
      if (
        record === undefined ||
        proof === undefined ||
        payload === undefined ||
        (code === undefined) === (stateProof === undefined)
      ) {
        return rejected(method, 'malformed');
      }
      const secret: OwnerSelectionSecret =
        code === undefined
          ? { kind: 'state-proof', proof: stateProof ?? '' }
          : { kind: 'recovery-code', code };
      try {
        return {
          method,
          payload: await dependencies.selectOwner({
            caller: request.caller,
            proof,
            payload,
            secret,
          }),
        };
      } catch {
        return { method, payload: { kind: 'dependency-failure' } };
      }
    }
    return rejected(method, 'unknown-method');
  };
};

export type { AuthenticatorRecoveryResult };
