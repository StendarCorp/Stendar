import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import { confirmGrantInTransaction } from '../owner/assembly.js';
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { Cause, Effect, Exit, type Scope } from 'effect';
import { canonicalJsonBytes, canonicalJsonStringify } from '../../contracts/index.js';
import type {
  AuthenticationStrength,
  SessionMethodClass,
} from '../../contracts/domain-envelopes.js';
import {
  clockUncertaintyReport,
  readTrustedTime,
  type ClockUncertaintyReport,
  type TrustedTimeObservation,
} from '../../lifecycle/index.js';
import { readTrustedTimeOnContext } from '../../lifecycle/assembly.js';
import {
  runtimeInstanceId,
  type ProductDatabaseResource,
  type ResourceUnavailable,
  type RuntimeInstanceId,
  type StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId, type VerificationResult } from '../index.js';

export const AUTHENTICATION_CHALLENGE_DOMAIN_PREFIX = 'stendar:human-authentication-challenge:v1';
export const DECISION_CHALLENGE_DOMAIN_PREFIX = 'stendar:human-decision-challenge:v1';
export const BOUND_CHALLENGE_DOMAIN_PREFIX = 'stendar:bound-challenge:v1';
export const SESSION_PROOF_DOMAIN_PREFIX = 'stendar:human-session-proof:v1';
export const SESSION_LIFETIME_OPERATION = 'identity.session-lifetime.change';
export const SESSION_LIFETIME_CHANGED_EVENT_TYPE = 'identity.session-lifetime.changed';
export const SESSION_USE_METHOD = 'identity.session.use';
export const SESSION_END_METHOD = 'identity.session.end';
export const CHALLENGE_BEGIN_METHOD = 'identity.challenge.begin';
export const defaultSessionLifetimeMinutes = 10;
export const minimumSessionLifetimeMinutes = 1;
export const maximumSessionLifetimeMinutes = 60;
export const challengeLifetimeMilliseconds = 120_000;
export const maximumOutstandingChallengesPerHuman = 8;
export const maximumOutstandingChallenges = 128;
export const maximumSessionsPerHuman = 32;
export const maximumSessionRequestIds = 1024;
export const maximumSessionProofPayloadBytes = 1_048_576;

export const AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION = {
  factId: 'identity.authentication-settings',
  tableName: 'stendar_identity_authentication_settings',
  createStatement:
    "CREATE TABLE IF NOT EXISTS stendar_identity_authentication_settings (id TEXT PRIMARY KEY CHECK (id = 'session-lifetime'), lifetime_minutes INTEGER NOT NULL CHECK (lifetime_minutes BETWEEN 1 AND 60), version INTEGER NOT NULL CHECK (version >= 1))",
} as const;

const settingsId = 'session-lifetime';
const ed25519Prefix = Buffer.from('302a300506032b6570032100', 'hex');
const operationPattern = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/u;
const requestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const challengeIdPattern = /^hch_[0-9a-f]{32}$/u;
const sessionIdPattern = /^hse_[0-9a-f]{32}$/u;
const materialKeyPattern = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const tombstoneLimit = 1024;

export type SessionId = string & { readonly __brand: 'SessionId' };
export type ChallengeId = string & { readonly __brand: 'ChallengeId' };

const isSessionId = (value: string): value is SessionId => sessionIdPattern.test(value);

export const sessionId = (value: string): SessionId => {
  if (!isSessionId(value)) {
    throw new TypeError('session ID must match the generated session identifier');
  }
  return value;
};

const isChallengeId = (value: string): value is ChallengeId => challengeIdPattern.test(value);

export const challengeId = (value: string): ChallengeId => {
  if (!isChallengeId(value)) {
    throw new TypeError('challenge ID must match the generated challenge identifier');
  }
  return value;
};

export type SessionUse =
  | { readonly kind: 'method'; readonly methodId: string }
  | {
      readonly kind: 'operation';
      readonly operationId: string;
      readonly contractDigest: string;
    };

export interface SessionProof {
  readonly runtimeInstanceId: string;
  readonly sessionId: string;
  readonly use: SessionUse;
  readonly payloadDigest: string;
  readonly requestId: string;
  readonly clientTimestamp: string;
  readonly signature: Uint8Array;
}

export interface HumanSession {
  readonly sessionId: SessionId;
  readonly humanId: HumanId;
  readonly authenticatorId: HumanId;
  readonly methodClass: SessionMethodClass;
  readonly strength: AuthenticationStrength;
  readonly runtimeInstanceId: RuntimeInstanceId;
  readonly admissionEpoch: number;
  readonly audience: 'human';
  readonly scopes: readonly string[];
  readonly authenticatedAt: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly clientPublicKey: Uint8Array;
  readonly authorityEpoch: number;
  readonly revocationVersion: number;
  readonly credentialVersion: number;
}

export interface DecisionChallengeConsumption {
  readonly challengeId: string;
  readonly signature: Uint8Array;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly humanId: HumanId;
  readonly sessionId: string | undefined;
  readonly callerClock: 'transaction-only' | 'trusted' | 'uncertain';
  readonly bindingDigest?: string;
}

export type DecisionChallengeSpendInput = Omit<DecisionChallengeConsumption, 'materialVersions'> & {
  readonly challenge?: Uint8Array;
};

export type DecisionChallengeSpend =
  | {
      readonly kind: 'spent';
      readonly materialCanonical: string;
      readonly spentAt: string;
    }
  | { readonly kind: 'rejected'; readonly reason: SessionTransitionReason };

export type DecisionChallengeConsumed =
  | { readonly kind: 'consumed'; readonly consumedAt: string }
  | { readonly kind: 'rejected'; readonly reason: SessionTransitionReason };

export interface SettlingDatabaseResource extends ProductDatabaseResource {
  readonly write: <A, E, R>(
    operation: (context: TransactionContext, refuse: (value: A) => never) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | StorageTransactionError, R>;
}

export type SessionTransitionReason =
  | 'missing'
  | 'malformed'
  | 'expired'
  | 'consumed'
  | 'epoch'
  | 'client-key'
  | 'invalid-signature'
  | 'material'
  | 'operation'
  | 'human'
  | 'inactive-human'
  | 'revoked'
  | 'authority-epoch'
  | 'credential-replaced'
  | 'released'
  | 'binding'
  | 'presented-session'
  | 'clock-uncertain';

type SecretRejectionReason = Extract<
  VerificationResult,
  { readonly kind: 'invalid-secret' }
>['reason'];
type RecordRejectionReason =
  | 'unknown-profile'
  | 'invalid-salt'
  | 'invalid-verifier'
  | 'invalid-encoding';

export type SessionRejection =
  | {
      readonly kind: 'rejected';
      readonly reason:
        | 'malformed'
        | 'expired'
        | 'consumed'
        | 'missing'
        | 'epoch'
        | 'client-key'
        | 'invalid-signature'
        | 'invalid-client-key'
        | 'clock-uncertain'
        | 'challenge-limit'
        | 'challenge-capacity'
        | 'session-limit'
        | 'released'
        | 'wrong-secret'
        | 'dependency-failure'
        | 'credential-stale'
        | 'admission-limited'
        | 'inactive-human'
        | 'payload-digest'
        | 'payload-bounds'
        | 'request-replay'
        | 'request-limit'
        | 'runtime-instance'
        | 'session'
        | 'ended'
        | 'authority-epoch'
        | 'revoked'
        | 'credential-replaced'
        | 'method'
        | 'operation'
        | 'material'
        | 'human'
        | 'lifetime-bounds'
        | 'stale-version'
        | 'binding';
      readonly clock?: ClockUncertaintyReport;
    }
  | { readonly kind: 'cooldown'; readonly notBefore: number }
  | { readonly kind: 'invalid-secret'; readonly secretReason: SecretRejectionReason }
  | { readonly kind: 'invalid-record'; readonly recordReason: RecordRejectionReason };

const rejected = <Reason extends SessionTransitionReason>(reason: Reason) => ({
  kind: 'rejected' as const,
  reason,
});

type IssuedChallenge = {
  readonly kind: 'challenge';
  readonly challengeId: ChallengeId;
  readonly challenge: Uint8Array;
  readonly expiresAt: string;
};

type IssuedAuthenticationChallenge = IssuedChallenge & {
  readonly admissionEpoch: number;
  readonly runtimeInstanceId: string;
};

type IssuedBoundChallenge = IssuedChallenge & {
  readonly credentialVersion: number;
  readonly revocationVersion: number;
};

type AuthenticationCompletion =
  | { readonly kind: 'authenticated'; readonly session: HumanSession }
  | SessionRejection;

type SessionVerification =
  | { readonly kind: 'verified'; readonly session: HumanSession }
  | SessionRejection;

type SessionEnd = { readonly kind: 'ended'; readonly sessionId: SessionId } | SessionRejection;

type LifetimeChange =
  | { readonly kind: 'changed'; readonly lifetimeMinutes: number; readonly version: number }
  | SessionRejection;

const authentication = (value: AuthenticationCompletion): AuthenticationCompletion => value;
const lifetimeChange = (value: LifetimeChange): LifetimeChange => value;

const lifetimeRejection = (reason: SessionTransitionReason): LifetimeChange => {
  switch (reason) {
    case 'missing':
    case 'malformed':
    case 'expired':
    case 'consumed':
    case 'epoch':
    case 'invalid-signature':
    case 'material':
    case 'operation':
    case 'human':
    case 'inactive-human':
    case 'revoked':
    case 'authority-epoch':
    case 'credential-replaced':
    case 'released':
    case 'binding':
    case 'clock-uncertain':
      return { kind: 'rejected', reason };
    case 'client-key':
    case 'presented-session':
      return { kind: 'rejected', reason: 'client-key' };
    default: {
      const unexpected: never = reason;
      throw new TypeError(`unexpected session transition reason ${String(unexpected)}`);
    }
  }
};

class DecisionRefusalRollback extends Error {
  constructor() {
    super('a refused decision rolled its write back');
    this.name = 'DecisionRefusalRollback';
  }
}

export interface ReleasedHumanSession {
  readonly sessionId: string;
  readonly humanId: string;
  readonly reason: 'ended' | 'expired' | 'invalidated';
}

export interface HumanSessionService {
  readonly resource: SettlingDatabaseResource;
  readonly beginAuthentication: (input: {
    readonly humanId: HumanId;
    readonly clientPublicKey: Uint8Array;
  }) => Effect.Effect<
    IssuedAuthenticationChallenge | SessionRejection,
    ResourceUnavailable | StorageTransactionError
  >;
  readonly completeAuthentication: (input: {
    readonly challengeId: string;
    readonly passphrase: unknown;
    readonly signature: Uint8Array;
  }) => Effect.Effect<AuthenticationCompletion, ResourceUnavailable | StorageTransactionError>;
  readonly endSession: (input: {
    readonly proof: SessionProof;
    readonly payload: Uint8Array;
  }) => Effect.Effect<SessionEnd, ResourceUnavailable | StorageTransactionError>;
  readonly verifySessionProof: (input: {
    readonly proof: SessionProof;
    readonly payload: Uint8Array;
  }) => Effect.Effect<SessionVerification, ResourceUnavailable | StorageTransactionError>;
  readonly beginChallenge: (input: {
    readonly proof: SessionProof;
    readonly payload: Uint8Array;
    readonly operation: string;
    readonly materialVersions: Readonly<Record<string, number>>;
    readonly issuable?: (challenge: Uint8Array) => boolean;
  }) => Effect.Effect<
    IssuedChallenge | SessionRejection,
    ResourceUnavailable | StorageTransactionError
  >;
  readonly beginBoundChallenge: (input: {
    readonly humanId: HumanId;
    readonly clientPublicKey: Uint8Array;
    readonly operation: string;
    readonly bindingDigest: string;
  }) => Effect.Effect<
    IssuedBoundChallenge | SessionRejection,
    ResourceUnavailable | StorageTransactionError
  >;
  readonly consumeDecisionChallenge: (
    context: TransactionContext,
    input: DecisionChallengeConsumption,
  ) => DecisionChallengeConsumed;
  readonly spendDecisionChallenge: (
    context: TransactionContext,
    input: DecisionChallengeSpendInput,
  ) => DecisionChallengeSpend;
  readonly readTransactionClock: (
    context: TransactionContext,
  ) => { readonly kind: 'trusted'; readonly now: number } | { readonly kind: 'uncertain' };
  readonly changeSessionLifetime: (input: {
    readonly humanId: HumanId;
    readonly sessionId: string;
    readonly lifetimeMinutes: number;
    readonly expectedVersion: number;
    readonly challengeId: string;
    readonly signature: Uint8Array;
    readonly grant: OperationGrantEvidence;
  }) => Effect.Effect<LifetimeChange, ResourceUnavailable | StorageTransactionError>;
  readonly readSessionLifetime: () => Effect.Effect<
    | { readonly kind: 'lifetime'; readonly minutes: number; readonly version: number }
    | { readonly kind: 'rejected'; readonly reason: 'released' },
    StorageTransactionError
  >;
  readonly readSession: (
    sessionId: string,
  ) => Effect.Effect<
    | { readonly kind: 'session'; readonly session: HumanSession }
    | { readonly kind: 'missing' }
    | { readonly kind: 'rejected'; readonly reason: 'released' }
  >;
  readonly readEphemeralState: () => Effect.Effect<
    | { readonly kind: 'ephemeral'; readonly sessionCount: number; readonly challengeCount: number }
    | { readonly kind: 'rejected'; readonly reason: 'released' }
  >;
  readonly replaceAdmissionEpoch: (input: {
    readonly epoch: number;
    readonly instanceId: string;
  }) => Effect.Effect<void>;
  readonly applyLifecycleObservation: (input: {
    readonly hostResumed: boolean;
    readonly sessionsAndChallengesValid: boolean;
  }) => Effect.Effect<void>;
  readonly invalidateHuman: (id: HumanId) => Effect.Effect<void>;
  readonly invalidateAuthenticator: (input: {
    readonly humanId: HumanId;
    readonly revocationVersion: number;
  }) => Effect.Effect<void>;
  readonly observeSessionRelease: (listener: (released: ReleasedHumanSession) => void) => void;
}

const prefixed = (prefix: string, value: unknown): Uint8Array =>
  Buffer.concat([Buffer.from(`${prefix}\n`, 'utf8'), canonicalJsonBytes(value)]);

export const authenticationChallengeSigningBytes = (input: {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly humanId: string;
  readonly admissionEpoch: number;
  readonly runtimeInstanceId: string;
}): Uint8Array =>
  prefixed(AUTHENTICATION_CHALLENGE_DOMAIN_PREFIX, {
    version: 'human-authentication-challenge.v1',
    challengeId: input.challengeId,
    challengeHex: Buffer.from(input.challenge).toString('hex'),
    humanId: input.humanId,
    admissionEpoch: input.admissionEpoch,
    runtimeInstanceId: input.runtimeInstanceId,
  });

export const decisionChallengeSigningBytes = (input: {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly humanId: string;
  readonly admissionEpoch: number;
  readonly runtimeInstanceId: string;
  readonly bindingDigest?: string;
}): Uint8Array =>
  input.bindingDigest === undefined
    ? prefixed(DECISION_CHALLENGE_DOMAIN_PREFIX, {
        version: 'human-decision-challenge.v1',
        challengeId: input.challengeId,
        challengeHex: Buffer.from(input.challenge).toString('hex'),
        operation: input.operation,
        materialVersions: input.materialVersions,
        humanId: input.humanId,
        admissionEpoch: input.admissionEpoch,
        runtimeInstanceId: input.runtimeInstanceId,
      })
    : boundChallengeSigningBytes({
        challengeId: input.challengeId,
        challenge: input.challenge,
        operation: input.operation,
        materialVersions: input.materialVersions,
        humanId: input.humanId,
        bindingDigest: input.bindingDigest,
      });

export const boundChallengeSigningBytes = (input: {
  readonly challengeId: string;
  readonly challenge: Uint8Array;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly humanId: string;
  readonly bindingDigest: string;
}): Uint8Array =>
  prefixed(BOUND_CHALLENGE_DOMAIN_PREFIX, {
    version: 'bound-challenge.v1',
    challengeId: input.challengeId,
    challengeHex: Buffer.from(input.challenge).toString('hex'),
    operation: input.operation,
    materialVersions: input.materialVersions,
    humanId: input.humanId,
    bindingDigest: input.bindingDigest,
  });

export const sessionProofSigningBytes = (proof: Omit<SessionProof, 'signature'>): Uint8Array =>
  prefixed(SESSION_PROOF_DOMAIN_PREFIX, {
    version: 'human-session-proof.v1',
    runtimeInstanceId: proof.runtimeInstanceId,
    sessionId: proof.sessionId,
    subjectKind: proof.use.kind,
    subject: proof.use.kind === 'method' ? proof.use.methodId : proof.use.operationId,
    contractDigest: proof.use.kind === 'operation' ? proof.use.contractDigest : null,
    payloadDigest: proof.payloadDigest,
    requestId: proof.requestId,
    clientTimestamp: proof.clientTimestamp,
  });

const bytes = (value: unknown, length: number): Uint8Array | undefined => {
  if (!(value instanceof Uint8Array) || value.byteLength !== length) return undefined;
  return new Uint8Array(value);
};

const verifyEd25519 = (
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean => {
  if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return false;
  try {
    return verify(
      null,
      Buffer.from(message),
      createPublicKey({
        key: Buffer.concat([ed25519Prefix, Buffer.from(publicKey)]),
        format: 'der',
        type: 'spki',
      }),
      Buffer.from(signature),
    );
  } catch {
    return false;
  }
};

const remember = (set: Set<string>, id: string) => {
  if (set.size >= tombstoneLimit) set.clear();
  set.add(id);
};

export type ReservedDecisionChallenge = Omit<DecisionChallengeConsumption, 'callerClock'>;

const reservedDecisionChallenges = new WeakMap<TransactionContext, ReservedDecisionChallenge>();

export const reservedDecisionChallenge = (
  context: TransactionContext,
): ReservedDecisionChallenge | undefined => reservedDecisionChallenges.get(context);

const rememberReservedDecisionChallenge = (
  context: TransactionContext,
  consumption: ReservedDecisionChallenge,
): void => {
  reservedDecisionChallenges.set(context, {
    challengeId: consumption.challengeId,
    signature: new Uint8Array(consumption.signature),
    operation: consumption.operation,
    materialVersions: { ...consumption.materialVersions },
    humanId: consumption.humanId,
    sessionId: consumption.sessionId,
    ...(consumption.bindingDigest === undefined
      ? {}
      : { bindingDigest: consumption.bindingDigest }),
  });
};

const clearReservedDecisionChallenge = (context: TransactionContext): void => {
  reservedDecisionChallenges.delete(context);
};

const isoTime = (milliseconds: number): string => new Date(milliseconds).toISOString();

export interface SessionLifetimeAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof SESSION_LIFETIME_CHANGED_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly previousLifetimeMinutes: number;
    readonly lifetimeMinutes: number;
    readonly version: number;
  };
}

export const writeSessionLifetime = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly lifetimeMinutes: number;
    readonly expectedVersion: number;
  },
): 'written' | 'stale-version' => {
  if (input.expectedVersion === 0) {
    input.access.execute(
      context,
      "INSERT INTO stendar_identity_authentication_settings (id, lifetime_minutes, version) SELECT 'session-lifetime', ?, 1 WHERE NOT EXISTS (SELECT 1 FROM stendar_identity_authentication_settings WHERE id = 'session-lifetime')",
      [input.lifetimeMinutes],
    );
  } else {
    input.access.execute(
      context,
      "UPDATE stendar_identity_authentication_settings SET lifetime_minutes = ?, version = version + 1 WHERE id = 'session-lifetime' AND version = ?",
      [input.lifetimeMinutes, input.expectedVersion],
    );
  }
  const changes = input.access.queryRows(context, 'SELECT changes() AS count')[0];
  return changes?.count === 1 ? 'written' : 'stale-version';
};

const validTimestamp = (value: string): boolean => {
  if (!timestampPattern.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  const canonical = value.includes('.') ? value : `${value.slice(0, -1)}.000Z`;
  return new Date(parsed).toISOString() === canonical;
};

export const DECISION_CHALLENGE_MATERIAL_ENTRY_LIMIT = 16;

const normalizedMaterial = (
  material: Readonly<Record<string, number>>,
): Readonly<Record<string, number>> | undefined => {
  const entries = Object.entries(material);
  if (entries.length < 1 || entries.length > DECISION_CHALLENGE_MATERIAL_ENTRY_LIMIT) {
    return undefined;
  }
  const normalized: Record<string, number> = {};
  for (const [key, value] of entries) {
    if (!materialKeyPattern.test(key) || !Number.isSafeInteger(value) || value < 0)
      return undefined;
    normalized[key] = value;
  }
  return normalized;
};

const materialCanonical = (material: Readonly<Record<string, number>>): string | undefined => {
  const normalized = normalizedMaterial(material);
  return normalized === undefined ? undefined : canonicalJsonStringify(normalized);
};

export const decisionChallengeMaterialCanonical = (
  material: Readonly<Record<string, number>>,
): string | undefined => materialCanonical(material);

const lifetimeMinutes = (value: number): boolean =>
  Number.isSafeInteger(value) &&
  value >= minimumSessionLifetimeMinutes &&
  value <= maximumSessionLifetimeMinutes;

const binding = (input: { readonly epoch: number; readonly instanceId: string }) => {
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 1) {
    throw new TypeError('admission epoch must be a positive safe integer');
  }
  return { epoch: input.epoch, instanceId: runtimeInstanceId(input.instanceId) };
};

interface LiveSession {
  readonly id: string;
  readonly humanId: HumanId;
  readonly runtimeInstanceId: RuntimeInstanceId;
  readonly admissionEpoch: number;
  readonly clientPublicKey: Uint8Array;
  readonly authorityEpoch: number;
  readonly revocationVersion: number;
  readonly credentialVersion: number;
  readonly authenticatedAt: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly requestIds: Set<string>;
  readonly pendingRequestIds: Set<string>;
}

interface BaseChallenge {
  readonly id: string;
  readonly challenge: Uint8Array;
  readonly humanId: HumanId;
  readonly clientPublicKey: Uint8Array;
  readonly epoch: number;
  readonly instanceId: RuntimeInstanceId;
  readonly expiresAt: number;
  state: 'open' | 'reserved' | 'consumed';
}

interface AuthenticationChallenge extends BaseChallenge {
  readonly kind: 'authentication';
  readonly boundAuthority: ActiveHuman | null;
}

interface DecisionChallenge extends BaseChallenge {
  readonly kind: 'decision';
  readonly sessionId: string | undefined;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly authorityEpoch: number;
  readonly revocationVersion: number;
  readonly credentialVersion: number;
  readonly bindingDigest?: string;
}

type LiveChallenge = AuthenticationChallenge | DecisionChallenge;

interface ActiveHuman {
  readonly authorityEpoch: number;
  readonly revocationVersion: number;
  readonly credentialVersion: number;
}

const sessionView = (session: LiveSession, scopes: readonly string[]): HumanSession => ({
  sessionId: sessionId(session.id),
  humanId: session.humanId,
  authenticatorId: session.humanId,
  methodClass: 'secret-knowledge',
  strength: 'single-factor',
  runtimeInstanceId: session.runtimeInstanceId,
  admissionEpoch: session.admissionEpoch,
  audience: 'human',
  scopes,
  authenticatedAt: isoTime(session.authenticatedAt),
  issuedAt: isoTime(session.issuedAt),
  expiresAt: isoTime(session.expiresAt),
  clientPublicKey: new Uint8Array(session.clientPublicKey),
  authorityEpoch: session.authorityEpoch,
  revocationVersion: session.revocationVersion,
  credentialVersion: session.credentialVersion,
});

const createHumanSessions = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly verifyPassphrase: (request: {
    readonly humanId: HumanId;
    readonly secret: unknown;
  }) => Effect.Effect<VerificationResult, StorageTransactionError>;
  readonly clock: TrustedClockResource;
  readonly admissionEpoch: { readonly epoch: number; readonly instanceId: string };
  readonly permittedScopes: readonly string[];
  readonly appendAudit: (context: TransactionContext, record: SessionLifetimeAuditRecord) => void;
}): { readonly service: HumanSessionService; readonly release: () => void } => {
  const permittedScopes = Object.freeze([...input.permittedScopes]);
  const releaseListeners = new Set<(released: ReleasedHumanSession) => void>();
  const notifyReleased = (
    session: { readonly id: string; readonly humanId: HumanId },
    reason: ReleasedHumanSession['reason'],
  ) => {
    const released = {
      sessionId: session.id,
      humanId: String(session.humanId),
      reason,
    };
    for (const listener of releaseListeners) listener(released);
  };
  const state = {
    released: false,
    generation: 0,
    admission: binding(input.admissionEpoch),
    sessions: new Map<string, LiveSession>(),
    challenges: new Map<string, LiveChallenge>(),
    consumedChallengeIds: new Set<string>(),
    expiredChallengeIds: new Set<string>(),
    expiredSessionIds: new Set<string>(),
    endedSessionIds: new Set<string>(),
    reservations: new WeakMap<TransactionContext, LiveChallenge[]>(),
    transactionNow: new WeakMap<
      TransactionContext,
      { readonly kind: 'trusted'; readonly now: number } | { readonly kind: 'uncertain' }
    >(),
  };
  const randomId = (prefix: string): string => `${prefix}_${randomBytes(16).toString('hex')}`;
  const discardEphemeral = () => {
    const releasedSessions = [...state.sessions.values()];
    state.generation += 1;
    state.sessions.clear();
    state.challenges.clear();
    state.consumedChallengeIds.clear();
    state.expiredChallengeIds.clear();
    state.expiredSessionIds.clear();
    state.endedSessionIds.clear();
    for (const session of releasedSessions) notifyReleased(session, 'invalidated');
  };
  const dropHuman = (id: HumanId) => {
    for (const session of [...state.sessions.values()]) {
      if (session.humanId === id) {
        state.sessions.delete(session.id);
        notifyReleased(session, 'invalidated');
      }
    }
    for (const challenge of [...state.challenges.values()]) {
      if (challenge.humanId === id && challenge.state === 'open')
        state.challenges.delete(challenge.id);
    }
  };
  const matchesCurrent = (bound: ActiveHuman, current: ActiveHuman) =>
    bound.authorityEpoch === current.authorityEpoch &&
    bound.revocationVersion === current.revocationVersion &&
    bound.credentialVersion === current.credentialVersion;
  const dropStaleBindings = (id: HumanId, current: ActiveHuman) => {
    for (const session of [...state.sessions.values()]) {
      if (session.humanId === id && !matchesCurrent(session, current)) {
        state.sessions.delete(session.id);
        notifyReleased(session, 'invalidated');
      }
    }
    for (const challenge of [...state.challenges.values()]) {
      if (challenge.humanId !== id || challenge.state !== 'open') continue;
      if (challenge.kind === 'authentication') {
        if (
          challenge.boundAuthority !== null &&
          !matchesCurrent(challenge.boundAuthority, current)
        ) {
          state.challenges.delete(challenge.id);
        }
        continue;
      }
      if (!matchesCurrent(challenge, current)) state.challenges.delete(challenge.id);
    }
  };
  const expireChallenge = (id: string) => {
    state.challenges.delete(id);
    remember(state.expiredChallengeIds, id);
  };
  const expireSession = (id: string) => {
    const session = state.sessions.get(id);
    state.sessions.delete(id);
    remember(state.expiredSessionIds, id);
    if (session !== undefined) notifyReleased(session, 'expired');
  };
  const purge = (now: number) => {
    for (const challenge of [...state.challenges.values()]) {
      if (challenge.state === 'open' && now >= challenge.expiresAt) expireChallenge(challenge.id);
    }
    for (const session of [...state.sessions.values()]) {
      if (now >= session.expiresAt) expireSession(session.id);
    }
  };
  const countChallenges = (id: HumanId, kind: LiveChallenge['kind']): number => {
    let count = 0;
    for (const challenge of state.challenges.values()) {
      if (challenge.humanId === id && challenge.kind === kind && challenge.state !== 'consumed')
        count += 1;
    }
    return count;
  };
  const sessionClock = (observation: TrustedTimeObservation) =>
    observation.status === 'trusted'
      ? { kind: 'trusted' as const, now: observation.wallClockMilliseconds }
      : { kind: 'uncertain' as const, clock: clockUncertaintyReport(observation) };
  const readClock = () => Effect.map(readTrustedTime(input.clock), sessionClock);
  const readClockInTransaction = (context: TransactionContext) =>
    Effect.map(
      readTrustedTimeOnContext(context, { clock: input.clock, access: input.access }),
      sessionClock,
    );
  const readLifetime = (context: TransactionContext) => {
    const row = input.access.queryRows(
      context,
      'SELECT lifetime_minutes, version FROM stendar_identity_authentication_settings WHERE id = ?',
      [settingsId],
    )[0];
    if (row === undefined) return { minutes: defaultSessionLifetimeMinutes, version: 0 };
    if (
      !Number.isSafeInteger(row.lifetime_minutes) ||
      !lifetimeMinutes(Number(row.lifetime_minutes)) ||
      !Number.isSafeInteger(row.version) ||
      Number(row.version) < 1
    ) {
      throw new TypeError('invalid session lifetime setting');
    }
    return { minutes: Number(row.lifetime_minutes), version: Number(row.version) };
  };
  const readHuman = (context: TransactionContext, id: HumanId): ActiveHuman | 'inactive-human' => {
    const row = input.access.queryRows(
      context,
      'SELECT h.authority_state, h.authority_epoch, a.revocation_version, a.credential_version FROM stendar_identity_humans h JOIN stendar_identity_passphrase_authenticators a ON a.human_id = h.id WHERE h.id = ?',
      [id],
    )[0];
    if (row === undefined) return 'inactive-human';
    if (row.authority_state === 'inactive') return 'inactive-human';
    if (
      row.authority_state !== 'active' ||
      !Number.isSafeInteger(row.authority_epoch) ||
      Number(row.authority_epoch) < 1 ||
      !Number.isSafeInteger(row.revocation_version) ||
      Number(row.revocation_version) < 0 ||
      !Number.isSafeInteger(row.credential_version) ||
      Number(row.credential_version) < 1
    ) {
      throw new TypeError('invalid human authenticator record');
    }
    return {
      authorityEpoch: Number(row.authority_epoch),
      revocationVersion: Number(row.revocation_version),
      credentialVersion: Number(row.credential_version),
    };
  };
  const readHumanEffect = (id: HumanId) =>
    input.resource.read((context) => Effect.sync(() => readHuman(context, id)));
  const readLifetimeEffect = () =>
    input.resource.read((context) => Effect.sync(() => readLifetime(context)));
  const write = <A, E, R>(
    operation: (context: TransactionContext, refuse: (value: A) => never) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | StorageTransactionError, R> => {
    const pending: LiveChallenge[] = [];
    let transactionContext: TransactionContext | undefined;
    const rollback = new DecisionRefusalRollback();
    const refusal: { current: { readonly value: A } | undefined } = { current: undefined };
    const refuse = (value: A): never => {
      refusal.current = { value };
      throw rollback;
    };
    const refusedBy = (cause: Cause.Cause<unknown>): boolean =>
      refusal.current !== undefined && Cause.squash(cause) === rollback;
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.onExit(
          input.resource.write((context) =>
            Effect.gen(function* () {
              transactionContext = context;
              const clock = yield* readClockInTransaction(context);
              yield* Effect.sync(() => {
                state.reservations.set(context, pending);
                if (clock.kind !== 'trusted') {
                  state.transactionNow.set(context, { kind: 'uncertain' });
                  discardEphemeral();
                  return;
                }
                state.transactionNow.set(context, { kind: 'trusted', now: clock.now });
              });
              return yield* operation(context, refuse);
            }),
          ),
          (settled) =>
            Effect.sync(() => {
              if (transactionContext !== undefined)
                clearReservedDecisionChallenge(transactionContext);
              const spent = settled._tag === 'Success' || refusedBy(settled.cause);
              for (const challenge of pending.splice(0)) {
                if (challenge.state !== 'reserved') continue;
                if (!spent) {
                  challenge.state = 'open';
                  continue;
                }
                challenge.state = 'consumed';
                state.challenges.delete(challenge.id);
                remember(state.consumedChallengeIds, challenge.id);
              }
            }),
        ),
      );
      if (Exit.isSuccess(exit)) return exit.value;
      const refused = refusal.current;
      if (refused !== undefined && refusedBy(exit.cause)) return refused.value;
      return yield* Effect.failCause(exit.cause);
    });
  };
  const resource: SettlingDatabaseResource = {
    settings: input.resource.settings,
    inspect: input.resource.inspect,
    checkpoint: input.resource.checkpoint,
    read: input.resource.read,
    write,
  };
  const currentAuthority = (
    human: ActiveHuman | 'inactive-human',
    bound: {
      readonly humanId: HumanId;
      readonly authorityEpoch: number;
      readonly revocationVersion: number;
      readonly credentialVersion: number;
    },
  ): 'inactive-human' | 'authority-epoch' | 'revoked' | 'credential-replaced' | undefined => {
    if (typeof human === 'string') {
      dropHuman(bound.humanId);
      return human;
    }
    if (human.authorityEpoch !== bound.authorityEpoch) {
      dropStaleBindings(bound.humanId, human);
      return 'authority-epoch';
    }
    if (human.revocationVersion !== bound.revocationVersion) {
      dropStaleBindings(bound.humanId, human);
      return 'revoked';
    }
    if (human.credentialVersion !== bound.credentialVersion) {
      dropStaleBindings(bound.humanId, human);
      return 'credential-replaced';
    }
    return undefined;
  };
  const spendDecisionChallenge = (
    context: TransactionContext,
    spend: DecisionChallengeSpendInput,
  ): DecisionChallengeSpend => {
    const rejected = (reason: SessionTransitionReason): DecisionChallengeSpend => ({
      kind: 'rejected',
      reason,
    });
    if (state.released) return rejected('released');
    const pending = state.reservations.get(context);
    if (pending === undefined)
      throw new TypeError('decision challenge settlement requires the session transaction');
    const transactionNow = state.transactionNow.get(context);
    if (transactionNow === undefined)
      throw new TypeError('decision challenge settlement requires the session transaction clock');
    if (transactionNow.kind !== 'trusted' || spend.callerClock === 'uncertain') {
      return rejected('clock-uncertain');
    }
    if (!challengeIdPattern.test(spend.challengeId)) return rejected('malformed');
    if (state.consumedChallengeIds.has(spend.challengeId)) return rejected('consumed');
    if (state.expiredChallengeIds.has(spend.challengeId)) return rejected('expired');
    const challenge = state.challenges.get(spend.challengeId);
    if (challenge === undefined) return rejected('missing');
    if (challenge.kind !== 'decision') return rejected('missing');
    if (challenge.state !== 'open') return rejected('consumed');
    if (
      challenge.epoch !== state.admission.epoch ||
      challenge.instanceId !== state.admission.instanceId
    ) {
      return rejected('epoch');
    }
    if (transactionNow.now >= challenge.expiresAt) {
      expireChallenge(challenge.id);
      return rejected('expired');
    }
    if (challenge.humanId !== spend.humanId) return rejected('human');
    if (challenge.operation !== spend.operation) return rejected('operation');
    if (challenge.bindingDigest !== spend.bindingDigest) return rejected('binding');
    if (spend.challenge !== undefined) {
      const stated = bytes(spend.challenge, challenge.challenge.byteLength);
      if (stated === undefined || !timingSafeEqual(Buffer.from(stated), challenge.challenge)) {
        return rejected('malformed');
      }
    }
    const signature = bytes(spend.signature, 64);
    if (signature === undefined) return rejected('invalid-signature');
    const signed = decisionChallengeSigningBytes({
      challengeId: challenge.id,
      challenge: challenge.challenge,
      operation: challenge.operation,
      materialVersions: challenge.materialVersions,
      humanId: challenge.humanId,
      admissionEpoch: challenge.epoch,
      runtimeInstanceId: challenge.instanceId,
      ...(challenge.bindingDigest === undefined ? {} : { bindingDigest: challenge.bindingDigest }),
    });
    if (!verifyEd25519(challenge.clientPublicKey, signed, signature)) {
      return rejected('client-key');
    }
    if (challenge.sessionId !== spend.sessionId) return rejected('presented-session');
    if (spend.sessionId !== undefined) {
      const presented = state.sessions.get(spend.sessionId);
      if (
        presented === undefined ||
        presented.humanId !== challenge.humanId ||
        presented.clientPublicKey.byteLength !== challenge.clientPublicKey.byteLength ||
        !timingSafeEqual(
          Buffer.from(presented.clientPublicKey),
          Buffer.from(challenge.clientPublicKey),
        )
      ) {
        return rejected('presented-session');
      }
    }
    const authority = currentAuthority(readHuman(context, challenge.humanId), challenge);
    if (authority !== undefined) return rejected(authority);
    challenge.state = 'reserved';
    pending.push(challenge);
    rememberReservedDecisionChallenge(context, {
      challengeId: spend.challengeId,
      signature: spend.signature,
      operation: spend.operation,
      materialVersions: challenge.materialVersions,
      humanId: spend.humanId,
      sessionId: spend.sessionId,
      ...(spend.bindingDigest === undefined ? {} : { bindingDigest: spend.bindingDigest }),
    });
    return {
      kind: 'spent',
      materialCanonical: canonicalJsonStringify(challenge.materialVersions),
      spentAt: isoTime(transactionNow.now),
    };
  };
  const consumeDecisionChallenge = (
    context: TransactionContext,
    consumption: DecisionChallengeConsumption,
  ): DecisionChallengeConsumed => {
    const stated = materialCanonical(consumption.materialVersions);
    const settled = spendDecisionChallenge(context, consumption);
    if (settled.kind === 'rejected') return settled;
    return stated !== undefined && stated === settled.materialCanonical
      ? { kind: 'consumed', consumedAt: settled.spentAt }
      : { kind: 'rejected', reason: 'material' };
  };
  const readTransactionClock = (
    context: TransactionContext,
  ): { readonly kind: 'trusted'; readonly now: number } | { readonly kind: 'uncertain' } => {
    if (state.released) return { kind: 'uncertain' };
    const transactionNow = state.transactionNow.get(context);
    if (transactionNow === undefined) {
      throw new TypeError('session transaction clock is unavailable');
    }
    if (transactionNow.kind !== 'trusted') return { kind: 'uncertain' };
    return { kind: 'trusted', now: transactionNow.now };
  };
  const proofShape = (
    proof: SessionProof,
    payload: Uint8Array,
  ): { readonly kind: 'ready' } | SessionRejection => {
    if (!(payload instanceof Uint8Array)) return { kind: 'rejected', reason: 'malformed' };
    if (
      !sessionIdPattern.test(proof.sessionId) ||
      !requestIdPattern.test(proof.requestId) ||
      !digestPattern.test(proof.payloadDigest) ||
      !validTimestamp(proof.clientTimestamp) ||
      (proof.use.kind === 'method' && !operationPattern.test(proof.use.methodId)) ||
      (proof.use.kind === 'operation' &&
        (!operationPattern.test(proof.use.operationId) ||
          !digestPattern.test(proof.use.contractDigest))) ||
      (proof.use.kind !== 'method' && proof.use.kind !== 'operation')
    ) {
      return { kind: 'rejected', reason: 'malformed' };
    }
    if (payload.byteLength > maximumSessionProofPayloadBytes) {
      return { kind: 'rejected', reason: 'payload-bounds' };
    }
    return { kind: 'ready' };
  };
  const verifySessionProof = (request: {
    readonly proof: SessionProof;
    readonly payload: Uint8Array;
  }) => {
    let releaseRequest = () => {};
    let committed = false;
    return Effect.gen(function* (): Effect.gen.Return<
      SessionVerification,
      ResourceUnavailable | StorageTransactionError
    > {
      if (state.released) return { kind: 'rejected' as const, reason: 'released' };
      const shape = proofShape(request.proof, request.payload);
      if (shape.kind === 'rejected') return shape;
      const session = state.sessions.get(request.proof.sessionId);
      if (session === undefined) {
        if (state.expiredSessionIds.has(request.proof.sessionId)) {
          return { kind: 'rejected' as const, reason: 'expired' };
        }
        if (state.endedSessionIds.has(request.proof.sessionId)) {
          return { kind: 'rejected' as const, reason: 'ended' };
        }
        return { kind: 'rejected' as const, reason: 'session' };
      }
      if (request.proof.runtimeInstanceId !== session.runtimeInstanceId) {
        return { kind: 'rejected' as const, reason: 'runtime-instance' };
      }
      const payloadDigest = createHash('sha256').update(request.payload).digest('hex');
      if (payloadDigest !== request.proof.payloadDigest) {
        return { kind: 'rejected' as const, reason: 'payload-digest' };
      }
      const signature = bytes(request.proof.signature, 64);
      if (signature === undefined)
        return { kind: 'rejected' as const, reason: 'invalid-signature' };
      if (
        !verifyEd25519(session.clientPublicKey, sessionProofSigningBytes(request.proof), signature)
      ) {
        return { kind: 'rejected' as const, reason: 'client-key' };
      }
      const generation = state.generation;
      if (
        session.requestIds.has(request.proof.requestId) ||
        session.pendingRequestIds.has(request.proof.requestId)
      ) {
        return { kind: 'rejected' as const, reason: 'request-replay' };
      }
      if (session.requestIds.size + session.pendingRequestIds.size >= maximumSessionRequestIds) {
        return { kind: 'rejected' as const, reason: 'request-limit' };
      }
      session.pendingRequestIds.add(request.proof.requestId);
      releaseRequest = () => {
        session.pendingRequestIds.delete(request.proof.requestId);
      };
      const clock = yield* readClock();
      if (clock.kind !== 'trusted') {
        discardEphemeral();
        return { kind: 'rejected' as const, reason: 'clock-uncertain' };
      }
      purge(clock.now);
      if (!state.sessions.has(session.id) || clock.now >= session.expiresAt) {
        expireSession(session.id);
        return { kind: 'rejected' as const, reason: 'expired' };
      }
      const human = yield* readHumanEffect(session.humanId);
      const authority = currentAuthority(human, session);
      if (authority !== undefined) return rejected(authority);
      if (state.generation !== generation || state.released || !state.sessions.has(session.id)) {
        return { kind: 'rejected' as const, reason: 'epoch' };
      }
      session.pendingRequestIds.delete(request.proof.requestId);
      session.requestIds.add(request.proof.requestId);
      committed = true;
      return { kind: 'verified' as const, session: sessionView(session, permittedScopes) };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!committed) releaseRequest();
        }),
      ),
    );
  };
  const open = <A, E, R>(run: () => Effect.Effect<A, E, R>) =>
    state.released
      ? Effect.succeed({ kind: 'rejected' as const, reason: 'released' as const })
      : run();
  const service: HumanSessionService = {
    resource,
    beginAuthentication: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          IssuedAuthenticationChallenge | SessionRejection,
          ResourceUnavailable | StorageTransactionError
        > {
          const clientPublicKey = bytes(request.clientPublicKey, 32);
          if (clientPublicKey === undefined)
            return { kind: 'rejected' as const, reason: 'invalid-client-key' as const };
          const clock = yield* readClock();
          if (clock.kind !== 'trusted') {
            discardEphemeral();
            return {
              kind: 'rejected' as const,
              reason: 'clock-uncertain' as const,
              clock: clock.clock,
            };
          }
          purge(clock.now);
          if (
            countChallenges(request.humanId, 'authentication') >=
            maximumOutstandingChallengesPerHuman
          ) {
            return { kind: 'rejected' as const, reason: 'challenge-limit' as const };
          }
          if (state.challenges.size >= maximumOutstandingChallenges) {
            return { kind: 'rejected' as const, reason: 'challenge-capacity' as const };
          }
          const expiresAt = clock.now + challengeLifetimeMilliseconds;
          if (!Number.isSafeInteger(expiresAt)) {
            return {
              kind: 'rejected' as const,
              reason: 'clock-uncertain' as const,
              clock: { state: 'stabilizing' as const, retryAfterMilliseconds: 0 },
            };
          }
          const human = yield* readHumanEffect(request.humanId);
          const challenge: AuthenticationChallenge = {
            kind: 'authentication',
            id: randomId('hch'),
            challenge: randomBytes(32),
            humanId: request.humanId,
            clientPublicKey,
            epoch: state.admission.epoch,
            instanceId: state.admission.instanceId,
            expiresAt,
            state: 'open',
            boundAuthority: human === 'inactive-human' ? null : human,
          };
          state.challenges.set(challenge.id, challenge);
          return {
            kind: 'challenge' as const,
            challengeId: challengeId(challenge.id),
            challenge: new Uint8Array(challenge.challenge),
            expiresAt: isoTime(expiresAt),
            admissionEpoch: challenge.epoch,
            runtimeInstanceId: challenge.instanceId,
          };
        }),
      ),
    completeAuthentication: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          AuthenticationCompletion,
          ResourceUnavailable | StorageTransactionError
        > {
          const clock = yield* readClock();
          if (clock.kind !== 'trusted') {
            discardEphemeral();
            return { kind: 'rejected' as const, reason: 'clock-uncertain', clock: clock.clock };
          }
          purge(clock.now);
          if (!challengeIdPattern.test(request.challengeId)) {
            return { kind: 'rejected' as const, reason: 'malformed' };
          }
          if (state.consumedChallengeIds.has(request.challengeId)) {
            return { kind: 'rejected' as const, reason: 'consumed' };
          }
          if (state.expiredChallengeIds.has(request.challengeId)) {
            return { kind: 'rejected' as const, reason: 'expired' };
          }
          const challenge = state.challenges.get(request.challengeId);
          if (challenge === undefined || challenge.kind !== 'authentication') {
            return { kind: 'rejected' as const, reason: 'missing' };
          }
          if (
            challenge.epoch !== state.admission.epoch ||
            challenge.instanceId !== state.admission.instanceId
          ) {
            return { kind: 'rejected' as const, reason: 'epoch' };
          }
          if (clock.now >= challenge.expiresAt) {
            expireChallenge(challenge.id);
            return { kind: 'rejected' as const, reason: 'expired' };
          }
          const signature = bytes(request.signature, 64);
          if (signature === undefined)
            return { kind: 'rejected' as const, reason: 'invalid-signature' };
          if (
            !verifyEd25519(
              challenge.clientPublicKey,
              authenticationChallengeSigningBytes({
                challengeId: challengeId(challenge.id),
                challenge: challenge.challenge,
                humanId: challenge.humanId,
                admissionEpoch: challenge.epoch,
                runtimeInstanceId: challenge.instanceId,
              }),
              signature,
            )
          ) {
            return { kind: 'rejected' as const, reason: 'client-key' };
          }
          const verified = yield* input.verifyPassphrase({
            humanId: challenge.humanId,
            secret: request.passphrase,
          });
          switch (verified.kind) {
            case 'verified':
              break;
            case 'cooldown':
              return { kind: 'cooldown' as const, notBefore: verified.notBefore };
            case 'invalid-secret':
              return { kind: 'invalid-secret' as const, secretReason: verified.reason };
            case 'invalid-record':
              return { kind: 'invalid-record' as const, recordReason: verified.reason };
            case 'wrong-secret':
            case 'dependency-failure':
            case 'credential-stale':
            case 'admission-limited':
              return { kind: 'rejected' as const, reason: verified.kind };
            default: {
              const unexpected: never = verified;
              throw new TypeError(String(unexpected));
            }
          }
          const generation = state.generation;
          return yield* Effect.uninterruptible(
            Effect.gen(function* (): Effect.gen.Return<
              AuthenticationCompletion,
              ResourceUnavailable | StorageTransactionError
            > {
              const freshClock = yield* readClock();
              if (freshClock.kind !== 'trusted') {
                discardEphemeral();
                return {
                  kind: 'rejected' as const,
                  reason: 'clock-uncertain',
                  clock: freshClock.clock,
                };
              }
              const lifetime = yield* readLifetimeEffect();
              const human = yield* readHumanEffect(challenge.humanId);
              return yield* Effect.sync(() => {
                if (
                  state.released ||
                  state.generation !== generation ||
                  !state.challenges.has(challenge.id)
                ) {
                  return authentication({ kind: 'rejected', reason: 'epoch' });
                }
                if (freshClock.now >= challenge.expiresAt) {
                  expireChallenge(challenge.id);
                  return authentication({ kind: 'rejected', reason: 'expired' });
                }
                if (human === 'inactive-human') {
                  dropHuman(challenge.humanId);
                  return authentication({ kind: 'rejected', reason: 'inactive-human' });
                }
                if (challenge.boundAuthority !== null) {
                  const authority = currentAuthority(human, {
                    humanId: challenge.humanId,
                    authorityEpoch: challenge.boundAuthority.authorityEpoch,
                    revocationVersion: challenge.boundAuthority.revocationVersion,
                    credentialVersion: challenge.boundAuthority.credentialVersion,
                  });
                  if (authority !== undefined) {
                    return authentication({ kind: 'rejected', reason: authority });
                  }
                }
                const owned = [...state.sessions.values()].filter(
                  (session) => session.humanId === challenge.humanId,
                ).length;
                if (owned >= maximumSessionsPerHuman) {
                  return authentication({ kind: 'rejected', reason: 'session-limit' });
                }
                const expiresAt = freshClock.now + lifetime.minutes * 60_000;
                if (!Number.isSafeInteger(expiresAt)) {
                  return authentication({
                    kind: 'rejected',
                    reason: 'clock-uncertain',
                    clock: { state: 'stabilizing', retryAfterMilliseconds: 0 },
                  });
                }
                const session: LiveSession = {
                  id: randomId('hse'),
                  humanId: challenge.humanId,
                  runtimeInstanceId: state.admission.instanceId,
                  admissionEpoch: state.admission.epoch,
                  clientPublicKey: new Uint8Array(challenge.clientPublicKey),
                  authorityEpoch: human.authorityEpoch,
                  revocationVersion: human.revocationVersion,
                  credentialVersion: human.credentialVersion,
                  authenticatedAt: freshClock.now,
                  issuedAt: freshClock.now,
                  expiresAt,
                  requestIds: new Set(),
                  pendingRequestIds: new Set(),
                };
                state.sessions.set(session.id, session);
                challenge.state = 'consumed';
                state.challenges.delete(challenge.id);
                remember(state.consumedChallengeIds, challenge.id);
                return authentication({
                  kind: 'authenticated',
                  session: sessionView(session, permittedScopes),
                });
              });
            }),
          );
        }),
      ),
    verifySessionProof,
    endSession: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          SessionEnd,
          ResourceUnavailable | StorageTransactionError
        > {
          if (
            request.proof.use.kind !== 'method' ||
            request.proof.use.methodId !== SESSION_END_METHOD
          ) {
            return { kind: 'rejected' as const, reason: 'method' };
          }
          const verified = yield* verifySessionProof(request);
          if (verified.kind !== 'verified') return verified;
          const ended = state.sessions.get(verified.session.sessionId);
          state.sessions.delete(verified.session.sessionId);
          remember(state.endedSessionIds, verified.session.sessionId);
          if (ended !== undefined) notifyReleased(ended, 'ended');
          return { kind: 'ended' as const, sessionId: verified.session.sessionId };
        }),
      ),
    beginChallenge: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          IssuedChallenge | SessionRejection,
          ResourceUnavailable | StorageTransactionError
        > {
          if (
            request.proof.use.kind !== 'method' ||
            request.proof.use.methodId !== CHALLENGE_BEGIN_METHOD
          ) {
            return { kind: 'rejected' as const, reason: 'method' };
          }
          if (!operationPattern.test(request.operation))
            return { kind: 'rejected' as const, reason: 'operation' };
          const material = normalizedMaterial(request.materialVersions);
          if (material === undefined) return { kind: 'rejected' as const, reason: 'material' };
          const expectedPayload = canonicalJsonBytes({
            materialVersions: request.materialVersions,
            operation: request.operation,
          });
          if (
            request.payload.byteLength !== expectedPayload.byteLength ||
            !timingSafeEqual(Buffer.from(request.payload), expectedPayload)
          ) {
            return { kind: 'rejected' as const, reason: 'material' };
          }
          const verified = yield* verifySessionProof(request);
          if (verified.kind !== 'verified') return verified;
          const clock = yield* readClock();
          if (clock.kind !== 'trusted') {
            discardEphemeral();
            return { kind: 'rejected' as const, reason: 'clock-uncertain' };
          }
          const current = state.sessions.get(verified.session.sessionId);
          if (current === undefined) return { kind: 'rejected' as const, reason: 'session' };
          if (
            countChallenges(current.humanId, 'decision') >= maximumOutstandingChallengesPerHuman
          ) {
            return { kind: 'rejected' as const, reason: 'challenge-limit' };
          }
          if (state.challenges.size >= maximumOutstandingChallenges) {
            return { kind: 'rejected' as const, reason: 'challenge-capacity' };
          }
          const expiresAt = clock.now + challengeLifetimeMilliseconds;
          if (!Number.isSafeInteger(expiresAt))
            return { kind: 'rejected' as const, reason: 'clock-uncertain' };
          let drawn = randomBytes(32);
          while (request.issuable?.(new Uint8Array(drawn)) === false) drawn = randomBytes(32);
          const challenge: DecisionChallenge = {
            kind: 'decision',
            id: randomId('hch'),
            challenge: drawn,
            humanId: current.humanId,
            sessionId: current.id,
            clientPublicKey: new Uint8Array(current.clientPublicKey),
            epoch: state.admission.epoch,
            instanceId: state.admission.instanceId,
            expiresAt,
            operation: request.operation,
            materialVersions: material,
            authorityEpoch: current.authorityEpoch,
            revocationVersion: current.revocationVersion,
            credentialVersion: current.credentialVersion,
            state: 'open',
          };
          state.challenges.set(challenge.id, challenge);
          return {
            kind: 'challenge' as const,
            challengeId: challengeId(challenge.id),
            challenge: new Uint8Array(challenge.challenge),
            expiresAt: isoTime(expiresAt),
          };
        }),
      ),
    beginBoundChallenge: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          IssuedBoundChallenge | SessionRejection,
          ResourceUnavailable | StorageTransactionError
        > {
          const clientPublicKey = bytes(request.clientPublicKey, 32);
          if (
            clientPublicKey === undefined ||
            !operationPattern.test(request.operation) ||
            !digestPattern.test(request.bindingDigest)
          ) {
            return { kind: 'rejected' as const, reason: 'malformed' };
          }
          const clock = yield* readClock();
          if (clock.kind !== 'trusted') {
            discardEphemeral();
            return { kind: 'rejected' as const, reason: 'clock-uncertain' };
          }
          purge(clock.now);
          if (
            countChallenges(request.humanId, 'decision') >= maximumOutstandingChallengesPerHuman
          ) {
            return { kind: 'rejected' as const, reason: 'challenge-limit' };
          }
          if (state.challenges.size >= maximumOutstandingChallenges) {
            return { kind: 'rejected' as const, reason: 'challenge-capacity' };
          }
          const human = yield* readHumanEffect(request.humanId);
          if (human === 'inactive-human') {
            return { kind: 'rejected' as const, reason: 'inactive-human' };
          }
          const expiresAt = clock.now + challengeLifetimeMilliseconds;
          if (!Number.isSafeInteger(expiresAt))
            return { kind: 'rejected' as const, reason: 'clock-uncertain' };
          const materialVersions = {
            credentialVersion: human.credentialVersion,
            revocationVersion: human.revocationVersion,
          };
          const normalizedVersions = normalizedMaterial(materialVersions);
          if (normalizedVersions === undefined) {
            return { kind: 'rejected' as const, reason: 'material' };
          }
          const challenge: DecisionChallenge = {
            kind: 'decision',
            id: randomId('hch'),
            challenge: randomBytes(32),
            humanId: request.humanId,
            sessionId: undefined,
            clientPublicKey,
            epoch: state.admission.epoch,
            instanceId: state.admission.instanceId,
            expiresAt,
            operation: request.operation,
            materialVersions: normalizedVersions,
            authorityEpoch: human.authorityEpoch,
            revocationVersion: human.revocationVersion,
            credentialVersion: human.credentialVersion,
            bindingDigest: request.bindingDigest,
            state: 'open',
          };
          state.challenges.set(challenge.id, challenge);
          return {
            kind: 'challenge' as const,
            challengeId: challengeId(challenge.id),
            challenge: new Uint8Array(challenge.challenge),
            expiresAt: isoTime(expiresAt),
            credentialVersion: human.credentialVersion,
            revocationVersion: human.revocationVersion,
          };
        }),
      ),
    consumeDecisionChallenge,
    spendDecisionChallenge,
    readTransactionClock,
    changeSessionLifetime: (request) =>
      open(() =>
        Effect.gen(function* (): Effect.gen.Return<
          LifetimeChange,
          ResourceUnavailable | StorageTransactionError
        > {
          if (!lifetimeMinutes(request.lifetimeMinutes)) {
            return { kind: 'rejected' as const, reason: 'lifetime-bounds' };
          }
          return yield* resource.write((context) =>
            Effect.sync(() => {
              confirmGrantInTransaction(context, { access: input.access, grant: request.grant });
              const consumed = consumeDecisionChallenge(context, {
                challengeId: request.challengeId,
                signature: request.signature,
                operation: SESSION_LIFETIME_OPERATION,
                materialVersions: {
                  lifetimeMinutes: request.lifetimeMinutes,
                  version: request.expectedVersion,
                },
                humanId: request.humanId,
                sessionId: request.sessionId,
                callerClock: 'transaction-only',
              });
              if (consumed.kind === 'rejected') return lifetimeRejection(consumed.reason);
              const clock = readTransactionClock(context);
              if (clock.kind !== 'trusted') {
                return lifetimeChange({ kind: 'rejected', reason: 'clock-uncertain' });
              }
              const current = readLifetime(context);
              if (current.version !== request.expectedVersion) {
                return lifetimeChange({ kind: 'rejected', reason: 'stale-version' });
              }
              const written = writeSessionLifetime(context, {
                access: input.access,
                lifetimeMinutes: request.lifetimeMinutes,
                expectedVersion: request.expectedVersion,
              });
              if (written === 'stale-version') {
                return lifetimeChange({ kind: 'rejected', reason: 'stale-version' });
              }
              const version = request.expectedVersion + 1;
              input.appendAudit(context, {
                id: `identity-session-lifetime-changed-${version}`,
                recordedAt: isoTime(clock.now),
                scope: DEFAULT_WORKSPACE_ID,
                eventType: SESSION_LIFETIME_CHANGED_EVENT_TYPE,
                actorId: request.humanId,
                evidence: {
                  previousLifetimeMinutes: current.minutes,
                  lifetimeMinutes: request.lifetimeMinutes,
                  version,
                },
              });
              return lifetimeChange({
                kind: 'changed',
                lifetimeMinutes: request.lifetimeMinutes,
                version,
              });
            }),
          );
        }),
      ),
    readSessionLifetime: () =>
      open(() =>
        input.resource.read((context) =>
          Effect.sync(() => {
            const lifetime = readLifetime(context);
            return {
              kind: 'lifetime' as const,
              minutes: lifetime.minutes,
              version: lifetime.version,
            };
          }),
        ),
      ),
    readSession: (sessionId) =>
      open(() =>
        Effect.sync(() => {
          const session = state.sessions.get(sessionId);
          return session === undefined
            ? { kind: 'missing' as const }
            : { kind: 'session' as const, session: sessionView(session, permittedScopes) };
        }),
      ),
    readEphemeralState: () =>
      open(() =>
        Effect.sync(() => ({
          kind: 'ephemeral' as const,
          sessionCount: state.sessions.size,
          challengeCount: [...state.challenges.values()].filter(
            (challenge) => challenge.state !== 'consumed',
          ).length,
        })),
      ),
    replaceAdmissionEpoch: (next) =>
      Effect.sync(() => {
        if (state.released) return;
        const admission = binding(next);
        if (
          admission.epoch === state.admission.epoch &&
          admission.instanceId === state.admission.instanceId
        ) {
          return;
        }
        discardEphemeral();
        state.admission = admission;
      }),
    applyLifecycleObservation: (observation) =>
      Effect.sync(() => {
        if (state.released) return;
        if (observation.hostResumed || !observation.sessionsAndChallengesValid) discardEphemeral();
      }),
    invalidateHuman: (id) =>
      Effect.sync(() => {
        if (!state.released) dropHuman(humanId(id));
      }),
    observeSessionRelease: (listener) => {
      releaseListeners.add(listener);
    },
    invalidateAuthenticator: (request) =>
      Effect.sync(() => {
        if (state.released) return;
        if (!Number.isSafeInteger(request.revocationVersion) || request.revocationVersion < 0) {
          throw new TypeError(
            'authenticator revocation version must be a nonnegative safe integer',
          );
        }
        for (const session of [...state.sessions.values()]) {
          if (
            session.humanId === request.humanId &&
            session.revocationVersion < request.revocationVersion
          ) {
            state.sessions.delete(session.id);
            notifyReleased(session, 'invalidated');
          }
        }
        for (const challenge of [...state.challenges.values()]) {
          if (
            challenge.humanId === request.humanId &&
            challenge.state === 'open' &&
            (challenge.kind === 'authentication' ||
              challenge.revocationVersion < request.revocationVersion)
          ) {
            state.challenges.delete(challenge.id);
          }
        }
      }),
  };
  return {
    service,
    release: () => {
      state.released = true;
      discardEphemeral();
    },
  };
};

export const acquireHumanSessions = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly verifyPassphrase: (request: {
    readonly humanId: HumanId;
    readonly secret: unknown;
  }) => Effect.Effect<VerificationResult, StorageTransactionError>;
  readonly clock: TrustedClockResource;
  readonly admissionEpoch: { readonly epoch: number; readonly instanceId: string };
  readonly permittedScopes: readonly string[];
  readonly appendAudit: (context: TransactionContext, record: SessionLifetimeAuditRecord) => void;
}): Effect.Effect<HumanSessionService, never, Scope.Scope> =>
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => createHumanSessions(input)),
      (acquired) => Effect.sync(() => acquired.release()),
    ),
    (acquired) => acquired.service,
  );
