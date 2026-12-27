import { ownerGrant, recordFixtureOwnerOn } from './support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import { encodePassphrase, humanId, type HumanId } from '@stendar/control/identity';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  SESSION_END_METHOD,
  SESSION_LIFETIME_OPERATION,
  SESSION_USE_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  challengeLifetimeMilliseconds,
  decisionChallengeSigningBytes,
  defaultSessionLifetimeMinutes,
  maximumOutstandingChallenges,
  maximumOutstandingChallengesPerHuman,
  maximumSessionProofPayloadBytes,
  maximumSessionRequestIds,
  maximumSessionsPerHuman,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { observeTrustedTime } from '@stendar/control/lifecycle';
import {
  monotonicEpoch,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { commitEnrolledPassphrase } from './support/enrolled-passphrase.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-1';
const emptyPayload = new Uint8Array();
const flipFirstByte = (bytes: Uint8Array): void => {
  bytes.set(
    bytes.subarray(0, 1).map((byte) => byte ^ 0xff),
    0,
  );
};

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const signBytes = (message: Uint8Array, privateKey: KeyObject): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), privateKey));

const digest = (payload: Uint8Array): string => createHash('sha256').update(payload).digest('hex');

const proofFor = (input: {
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly methodId: string;
  readonly payload: Uint8Array;
  readonly requestId: string;
  readonly runtimeInstanceId?: string;
  readonly sessionId?: string;
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.runtimeInstanceId ?? input.session.runtimeInstanceId,
    sessionId: input.sessionId ?? input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId },
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

const withSessions = async <A>(
  run: (input: {
    readonly resource: SqliteTestDatabase;
    readonly owner: ReturnType<typeof createIdentityOwner>;
    readonly sessions: HumanSessionService;
    readonly acquireSessions: () => Effect.Effect<
      HumanSessionService,
      never,
      import('effect').Scope.Scope
    >;
    readonly setClock: (milliseconds: number, status?: 'trusted' | 'clock_uncertain') => void;
    readonly verifyCalls: () => number;
    readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
    readonly enroll: (human: HumanId) => Promise<void>;
    readonly audit: ReturnType<typeof makeAuditPersistence>;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-sessions-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let verifyCalls = 0;
  let wallClockMilliseconds = start;
  let clockStatus: 'trusted' | 'clock_uncertain' = 'trusted';
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('session-test-epoch')),
    monotonicNow: () => Effect.succeed(wallClockMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.succeed({
        wallClockMilliseconds,
        monotonicMilliseconds: wallClockMilliseconds,
        monotonicEpoch: monotonicEpoch('session-test-epoch'),
        status: clockStatus,
        lastTrustedWallClockMilliseconds: wallClockMilliseconds,
      }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) =>
      Effect.succeed({
        kind: 'derived' as const,
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const admission = yield* acquireAuthenticationAdmissionController();
        const access = {
          queryRows: (
            context: Parameters<typeof commitEnrollmentHuman>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.readTransaction(context).queryRows(sql, parameters),
          execute: (
            context: Parameters<typeof commitEnrollmentHuman>[0],
            sql: string,
            parameters?: readonly unknown[],
          ) => resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            commitEnrollmentHuman(context, {
              access,
              human: {
                id: humanId('human-1'),
                displayName: 'Avery',
                createdAt: '2026-09-23T00:00:00.000Z',
              },
            });
            recordFixtureOwnerOn(resource, context, 'human-1');
          }),
        );
        const owner = createIdentityOwner({ resource, access, derivation, clock, admission });
        yield* commitEnrolledPassphrase({
          resource,
          access,
          derivation,
          humanId: humanId('human-1'),
          secret,
        });
        const verifyPassphrase: typeof owner.verifyPassphrase = (request) => {
          verifyCalls += 1;
          return owner.verifyPassphrase(request);
        };
        const audit = makeAuditPersistence({ resource, access });
        const sessionInput: Parameters<typeof acquireHumanSessions>[0] = {
          resource,
          access,
          verifyPassphrase,
          clock,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          permittedScopes: ['audit:read', 'audit:verify'],
          appendAudit: (context, record) => {
            appendAuditRecord(context, { persistence: audit, record });
          },
        };
        const sessions = yield* acquireHumanSessions(sessionInput);
        return yield* Effect.promise(() =>
          run({
            resource,
            owner,
            sessions,
            audit,
            acquireSessions: () => acquireHumanSessions(sessionInput),
            setClock: (milliseconds, status = 'trusted') => {
              wallClockMilliseconds = milliseconds;
              clockStatus = status;
            },
            verifyCalls: () => verifyCalls,
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
            enroll: (human) =>
              Effect.runPromise(
                commitEnrolledPassphrase({ resource, access, derivation, humanId: human, secret }),
              ),
          }),
        );
      }),
    ),
  );
};

const replaceCredential = (
  execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>,
  input: {
    readonly credentialVersion: number;
    readonly revocationVersion: number;
    readonly secret: string;
  },
) => {
  const encoded = encodePassphrase(input.secret);
  if (encoded.kind !== 'encoded') throw new Error('expected an encoded replacement passphrase');
  const salt = Buffer.alloc(16, 7);
  return execute(
    'UPDATE stendar_identity_passphrase_authenticators SET salt = ?, verifier = ?, credential_version = credential_version + 1 WHERE human_id = ? AND credential_version = ? AND revocation_version = ?',
    [
      salt,
      createHash('sha256').update(encoded.bytes).update(salt).digest(),
      humanId('human-1'),
      input.credentialVersion,
      input.revocationVersion,
    ],
  );
};

const authenticate = async (
  sessions: HumanSessionService,
  input?: {
    readonly epoch?: number;
    readonly instanceId?: string;
    readonly human?: HumanId;
    readonly passphrase?: string;
  },
) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const clientPublicKey = rawPublicKey(publicKey);
  const begun = await Effect.runPromise(
    sessions.beginAuthentication({
      humanId: input?.human ?? humanId('human-1'),
      clientPublicKey,
    }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
  const completed = await Effect.runPromise(
    sessions.completeAuthentication({
      challengeId: begun.challengeId,
      passphrase: input?.passphrase ?? secret,
      signature: signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: input?.human ?? 'human-1',
          admissionEpoch: input?.epoch ?? 1,
          runtimeInstanceId: input?.instanceId ?? runtime,
        }),
        privateKey,
      ),
    }),
  );
  if (completed.kind !== 'authenticated')
    throw new Error(`expected session ${JSON.stringify(completed)}`);
  return { privateKey, clientPublicKey, begun, session: completed.session };
};

const decisionChallenge = async (input: {
  readonly sessions: HumanSessionService;
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly requestId: string;
  readonly materialVersions: Readonly<Record<string, number>>;
  readonly operation?: string;
  readonly issuable?: (challenge: Uint8Array) => boolean;
}) => {
  const operation = input.operation ?? SESSION_LIFETIME_OPERATION;
  const material = Object.keys(input.materialVersions)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((key) => `${JSON.stringify(key)}:${JSON.stringify(input.materialVersions[key])}`)
    .join(',');
  const payload = Buffer.from(
    `{"materialVersions":{${material}},"operation":${JSON.stringify(operation)}}`,
  );
  const proof = proofFor({
    privateKey: input.privateKey,
    session: input.session,
    methodId: CHALLENGE_BEGIN_METHOD,
    payload,
    requestId: input.requestId,
  });
  const begun = await Effect.runPromise(
    input.sessions.beginChallenge({
      proof,
      payload,
      operation,
      materialVersions: input.materialVersions,
      ...(input.issuable === undefined ? {} : { issuable: input.issuable }),
    }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected decision challenge ${JSON.stringify(begun)}`);
  return {
    begun,
    operation,
    signature: signBytes(
      decisionChallengeSigningBytes({
        challengeId: begun.challengeId,
        challenge: begun.challenge,
        operation,
        materialVersions: input.materialVersions,
        humanId: input.session.humanId,
        admissionEpoch: input.session.admissionEpoch,
        runtimeInstanceId: input.session.runtimeInstanceId,
      }),
      input.privateKey,
    ),
  };
};

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('human session proofs', () => {
  it('signs a session proof with its domain prefix and canonical JSON', () => {
    const payloadDigest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const sessionTranscript = {
      runtimeInstanceId: 'runtime-1',
      sessionId: 'hse_0123456789abcdef0123456789abcdef',
      use: { kind: 'method' as const, methodId: 'identity.session.use' },
      payloadDigest,
      requestId: 'req-1',
      clientTimestamp: '2026-09-23T00:00:00.000Z',
    };
    expect(Buffer.from(sessionProofSigningBytes(sessionTranscript)).toString('utf8')).toBe(
      `stendar:human-session-proof:v1\n{"clientTimestamp":"2026-09-23T00:00:00.000Z","contractDigest":null,"payloadDigest":"${payloadDigest}","requestId":"req-1","runtimeInstanceId":"runtime-1","sessionId":"hse_0123456789abcdef0123456789abcdef","subject":"identity.session.use","subjectKind":"method","version":"human-session-proof.v1"}`,
    );
  });

  it('signs an authentication challenge with its domain prefix and canonical JSON', () => {
    expect(
      Buffer.from(
        authenticationChallengeSigningBytes({
          challengeId: 'hch_0123456789abcdef0123456789abcdef',
          challenge: new Uint8Array(32),
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: 'runtime-1',
        }),
      ).toString('utf8'),
    ).toBe(
      'stendar:human-authentication-challenge:v1\n{"admissionEpoch":1,"challengeHex":"0000000000000000000000000000000000000000000000000000000000000000","challengeId":"hch_0123456789abcdef0123456789abcdef","humanId":"human-1","runtimeInstanceId":"runtime-1","version":"human-authentication-challenge.v1"}',
    );
  });

  it('mints one human session bound to the client key, the authenticator with method class secret-knowledge at single-factor strength, and an absolute lifetime', async () => {
    await withSessions(async ({ sessions }) => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      const presented = new Uint8Array(clientPublicKey);
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey: presented }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      flipFirstByte(presented);
      const storedChallenge = new Uint8Array(begun.challenge);
      flipFirstByte(begun.challenge);
      const completed = await Effect.runPromise(
        sessions.completeAuthentication({
          challengeId: begun.challengeId,
          passphrase: secret,
          signature: signBytes(
            authenticationChallengeSigningBytes({
              challengeId: begun.challengeId,
              challenge: storedChallenge,
              humanId: 'human-1',
              admissionEpoch: 1,
              runtimeInstanceId: runtime,
            }),
            privateKey,
          ),
        }),
      );
      expect(completed).toMatchObject({
        kind: 'authenticated',
        session: {
          humanId: 'human-1',
          authenticatorId: 'human-1',
          methodClass: 'secret-knowledge',
          strength: 'single-factor',
          runtimeInstanceId: runtime,
          admissionEpoch: 1,
          audience: 'human',
          scopes: ['audit:read', 'audit:verify'],
          authenticatedAt: '2026-09-23T00:00:00.000Z',
          issuedAt: '2026-09-23T00:00:00.000Z',
          expiresAt: '2026-09-23T00:10:00.000Z',
          authorityEpoch: 1,
          revocationVersion: 0,
          credentialVersion: 1,
        },
      });
      if (completed.kind !== 'authenticated') return;
      expect(completed.session.clientPublicKey).toEqual(clientPublicKey);
    });
  });

  it('accepts a signature over the exact session transcript', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'use-1',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({
        kind: 'verified',
        session: { sessionId: session.sessionId },
      });
    });
  });

  it('rejects a proof whose payload bytes do not match the signed digest', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const payload = new Uint8Array([1, 2, 3]);
      const proof = proofFor({
        privateKey,
        session,
        methodId: SESSION_USE_METHOD,
        payload,
        requestId: 'use-payload',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({ proof, payload: new Uint8Array([9]) }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'payload-digest' });
      expect(
        await Effect.runPromise(sessions.verifySessionProof({ proof, payload })),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('rejects a second use of the same request id', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const first = new Uint8Array([1]);
      const second = new Uint8Array([4]);
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: first,
              requestId: 'use-once',
            }),
            payload: first,
          }),
        ),
      ).toMatchObject({ kind: 'verified' });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: second,
              requestId: 'use-once',
            }),
            payload: second,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'request-replay' });
    });
  });

  it('rejects a proof bound to another runtime instance', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'use-runtime',
              runtimeInstanceId: 'runtime-2',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'runtime-instance' });
    });
  });

  it('rejects a proof signed by a different client key', async () => {
    await withSessions(async ({ sessions }) => {
      const { session } = await authenticate(sessions);
      const other = generateKeyPairSync('ed25519');
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: other.privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'use-key',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'client-key' });
    });
  });

  it('rejects a proof for an unknown session id', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'use-session',
              sessionId: 'hse_0123456789abcdef0123456789abcdef',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'session' });
    });
  });

  it('accepts one concurrent request id and rejects the other', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const firstPayload = new Uint8Array([1]);
      const secondPayload = new Uint8Array([2]);
      const exits = await Effect.runPromise(
        Effect.all(
          [
            Effect.exit(
              sessions.verifySessionProof({
                proof: proofFor({
                  privateKey,
                  session,
                  methodId: SESSION_USE_METHOD,
                  payload: firstPayload,
                  requestId: 'same-request',
                }),
                payload: firstPayload,
              }),
            ),
            Effect.exit(
              sessions.verifySessionProof({
                proof: proofFor({
                  privateKey,
                  session,
                  methodId: SESSION_USE_METHOD,
                  payload: secondPayload,
                  requestId: 'same-request',
                }),
                payload: secondPayload,
              }),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      const verified = exits.filter(
        (exit) => exit._tag === 'Success' && exit.value.kind === 'verified',
      );
      const replayed = exits.filter(
        (exit) =>
          exit._tag === 'Success' &&
          exit.value.kind === 'rejected' &&
          exit.value.reason === 'request-replay',
      );
      expect(verified).toHaveLength(1);
      expect(replayed).toHaveLength(1);
    });
  });

  it('rejects a malformed proof without consuming the request id', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const proof = proofFor({
        privateKey,
        session,
        methodId: SESSION_USE_METHOD,
        payload: emptyPayload,
        requestId: 'req-malformed',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: { ...proof, clientTimestamp: 'yesterday' },
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'malformed' });
      expect(
        await Effect.runPromise(sessions.verifySessionProof({ proof, payload: emptyPayload })),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('rejects a short signature without consuming the request id', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const proof = proofFor({
        privateKey,
        session,
        methodId: SESSION_USE_METHOD,
        payload: emptyPayload,
        requestId: 'req-signature',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: { ...proof, signature: new Uint8Array(10) },
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'invalid-signature' });
      expect(
        await Effect.runPromise(sessions.verifySessionProof({ proof, payload: emptyPayload })),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('rejects an oversized proof payload without consuming the request id', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const proof = proofFor({
        privateKey,
        session,
        methodId: SESSION_USE_METHOD,
        payload: emptyPayload,
        requestId: 'req-bounds',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof,
            payload: new Uint8Array(maximumSessionProofPayloadBytes + 1),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'payload-bounds' });
      expect(
        await Effect.runPromise(sessions.verifySessionProof({ proof, payload: emptyPayload })),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('stops accepting request ids at the per-session cap', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      for (let index = 0; index < maximumSessionRequestIds; index += 1) {
        expect(
          (
            await Effect.runPromise(
              sessions.verifySessionProof({
                proof: proofFor({
                  privateKey,
                  session,
                  methodId: SESSION_USE_METHOD,
                  payload: emptyPayload,
                  requestId: `req-${index}`,
                }),
                payload: emptyPayload,
              }),
            )
          ).kind,
        ).toBe('verified');
      }
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'req-overflow',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'request-limit' });
    });
  });
});

describe('session lifetime', () => {
  it('expires a session at the configured instant and ignores later use and clock rollback', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { privateKey, session } = await authenticate(sessions);
      const verifyAt = async (milliseconds: number, requestId: string) => {
        setClock(milliseconds);
        return Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId,
            }),
            payload: emptyPayload,
          }),
        );
      };
      expect(await verifyAt(start + 5 * 60_000, 'during')).toMatchObject({
        kind: 'verified',
        session: { expiresAt: '2026-09-23T00:10:00.000Z' },
      });
      expect(await verifyAt(start + 10 * 60_000 - 1, 'boundary')).toMatchObject({
        kind: 'verified',
      });
      expect(await verifyAt(start + 10 * 60_000, 'expiry')).toEqual({
        kind: 'rejected',
        reason: 'expired',
      });
      expect(await verifyAt(start, 'rollback')).toEqual({ kind: 'rejected', reason: 'expired' });
    });
  });

  it('spends a lifetime challenge whose request names another lifetime than the one it signed', async () => {
    await withSessions(async ({ sessions }) => {
      const first = await authenticate(sessions);
      const before = await Effect.runPromise(sessions.readEphemeralState());
      const challenge = await decisionChallenge({
        sessions,
        privateKey: first.privateKey,
        session: first.session,
        requestId: 'begin-lifetime-material',
        materialVersions: { lifetimeMinutes: 20, version: 0 },
      });
      const present = (lifetimeMinutes: number) =>
        Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: first.session.sessionId,
            lifetimeMinutes,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        );
      expect(await present(30)).toEqual({ kind: 'rejected', reason: 'material' });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual(before);
      expect(await present(20)).toEqual({ kind: 'rejected', reason: 'consumed' });
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toMatchObject({
        version: 0,
      });
    });
  });

  it('keeps the issued lifetime when the setting later changes', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const first = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey: first.privateKey,
        session: first.session,
        requestId: 'begin-lifetime',
        materialVersions: { lifetimeMinutes: 20, version: 0 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: first.session.sessionId,
            lifetimeMinutes: 20,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: 20, version: 1 });
      const second = await authenticate(sessions);
      expect(first.session.expiresAt).toBe('2026-09-23T00:10:00.000Z');
      expect(second.session.expiresAt).toBe('2026-09-23T00:20:00.000Z');
      setClock(start + 10 * 60_000);
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: first.privateKey,
              session: first.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'old-expiry',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expired' });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: second.privateKey,
              session: second.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'new-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'verified' });
    });
  });

  it('rejects a session lifetime outside 1 to 60 minutes', async () => {
    await withSessions(async ({ sessions }) => {
      for (const lifetimeMinutes of [0, 61, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(
          await Effect.runPromise(
            sessions.changeSessionLifetime({
              grant: ownerGrant('human-1', 'fixture.grant'),
              humanId: humanId('human-1'),
              sessionId: 'hse_0123456789abcdef0123456789abcdef',
              lifetimeMinutes,
              expectedVersion: 0,
              challengeId: 'hch_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              signature: new Uint8Array(64),
            }),
          ),
        ).toEqual({ kind: 'rejected', reason: 'lifetime-bounds' });
      }
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toEqual({
        kind: 'lifetime',
        minutes: defaultSessionLifetimeMinutes,
        version: 0,
      });
    });
  });

  it('rejects a lifetime change that has no fresh challenge', async () => {
    await withSessions(async ({ sessions }) => {
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: 'hse_0123456789abcdef0123456789abcdef',
            lifetimeMinutes: 15,
            expectedVersion: 0,
            challengeId: 'hch_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            signature: new Uint8Array(64),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'missing' });
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toEqual({
        kind: 'lifetime',
        minutes: 10,
        version: 0,
      });
    });
  });

  it('appends exactly one identity.session-lifetime.changed record with the previous and new minutes for each successful change', async () => {
    await withSessions(async ({ sessions, audit }) => {
      const { privateKey, session } = await authenticate(sessions);
      const change = async (
        lifetimeMinutes: number,
        expectedVersion: number,
        requestId: string,
      ) => {
        const challenge = await decisionChallenge({
          sessions,
          privateKey,
          session,
          requestId,
          materialVersions: { lifetimeMinutes, version: expectedVersion },
        });
        return Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes,
            expectedVersion,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        );
      };
      expect(await change(20, 0, 'first-lifetime')).toEqual({
        kind: 'changed',
        lifetimeMinutes: 20,
        version: 1,
      });
      expect(await change(45, 0, 'stale-lifetime')).toEqual({
        kind: 'rejected',
        reason: 'stale-version',
      });
      expect(await change(30, 1, 'second-lifetime')).toEqual({
        kind: 'changed',
        lifetimeMinutes: 30,
        version: 2,
      });
      const chain = await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 10 }));

      expect(
        chain.map((record) => ({
          scope: record.scope,
          eventType: record.eventType,
          actorId: record.actorId,
          evidence: record.evidence,
        })),
      ).toEqual([
        {
          scope: 'default',
          eventType: 'identity.session-lifetime.changed',
          actorId: 'human-1',
          evidence: {
            previousLifetimeMinutes: 10,
            lifetimeMinutes: 20,
            version: 1,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
        {
          scope: 'default',
          eventType: 'identity.session-lifetime.changed',
          actorId: 'human-1',
          evidence: {
            previousLifetimeMinutes: 20,
            lifetimeMinutes: 30,
            version: 2,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('fails a lifetime change and keeps the stored lifetime and version when the audit insert fails', async () => {
    await withSessions(async ({ sessions, audit, execute }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'audit-fault-lifetime',
        materialVersions: { lifetimeMinutes: 25, version: 0 },
      });
      await execute(
        "CREATE TRIGGER fail_audit_insert BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );

      await expect(
        Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 25,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).rejects.toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toEqual({
        kind: 'lifetime',
        minutes: defaultSessionLifetimeMinutes,
        version: 0,
      });
      expect(await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 10 }))).toEqual([]);
    });
  });

  it('accepts the inclusive 1 and 60 minute bounds for newly issued sessions', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const first = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'bound-1',
        materialVersions: { lifetimeMinutes: 1, version: 0 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 1,
            expectedVersion: 0,
            challengeId: first.begun.challengeId,
            signature: first.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: 1, version: 1 });
      expect((await authenticate(sessions)).session.expiresAt).toBe('2026-09-23T00:01:00.000Z');
      const second = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'bound-60',
        materialVersions: { lifetimeMinutes: 60, version: 1 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 60,
            expectedVersion: 1,
            challengeId: second.begun.challengeId,
            signature: second.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: 60, version: 2 });
      expect((await authenticate(sessions)).session.expiresAt).toBe('2026-09-23T01:00:00.000Z');
    });
  });
});

describe('authentication challenges', () => {
  it('rejects completion of an authentication challenge after the authenticator is revoked', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: humanId('human-1'),
          clientPublicKey: rawPublicKey(publicKey),
        }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      await execute(
        "UPDATE stendar_identity_passphrase_authenticators SET revocation_version = 1 WHERE human_id = 'human-1'",
      );
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: begun.challengeId,
                challenge: begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'revoked' });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 0,
        challengeCount: 0,
      });
    });
  });

  it('rejects an authentication signature from a different client key before passphrase verification', async () => {
    await withSessions(async ({ sessions, verifyCalls }) => {
      const { publicKey } = generateKeyPairSync('ed25519');
      const other = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      const wrongKey = await Effect.runPromise(
        sessions.completeAuthentication({
          challengeId: begun.challengeId,
          passphrase: secret,
          signature: signBytes(
            authenticationChallengeSigningBytes({
              challengeId: begun.challengeId,
              challenge: begun.challenge,
              humanId: 'human-1',
              admissionEpoch: 1,
              runtimeInstanceId: runtime,
            }),
            other.privateKey,
          ),
        }),
      );
      expect(wrongKey).toEqual({ kind: 'rejected', reason: 'client-key' });
      expect(verifyCalls()).toBe(0);
    });
  });

  it('rejects an authentication challenge at two minutes and after the clock rolls back', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: humanId('human-1'),
          clientPublicKey: rawPublicKey(publicKey),
        }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      const signature = signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      );
      setClock(start + challengeLifetimeMilliseconds);
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expired' });
      setClock(start);
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expired' });
    });
  });

  it('rejects a second completion of an authentication challenge', async () => {
    await withSessions(async ({ sessions }) => {
      const session = await authenticate(sessions);
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: session.begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: session.begun.challengeId,
                challenge: session.begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              session.privateKey,
            ),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'consumed' });
    });
  });

  it('does not consume an authentication challenge when the passphrase is wrong', async () => {
    await withSessions(async ({ sessions }) => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: humanId('human-1'),
          clientPublicKey: rawPublicKey(publicKey),
        }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      const signature = signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      );
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: 'not-the-secret-value',
            signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'wrong-secret' });
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature,
          }),
        ),
      ).toMatchObject({ kind: 'authenticated' });
    });
  });

  it('separates the per-human challenge limit from the daemon-wide challenge capacity', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { publicKey } = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      for (let index = 0; index < maximumOutstandingChallengesPerHuman; index += 1) {
        expect(
          (
            await Effect.runPromise(
              sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey }),
            )
          ).kind,
        ).toBe('challenge');
      }
      expect(
        await Effect.runPromise(
          sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'challenge-limit' });
      setClock(start + challengeLifetimeMilliseconds);
      expect(
        (
          await Effect.runPromise(
            sessions.beginAuthentication({ humanId: humanId('human-1'), clientPublicKey }),
          )
        ).kind,
      ).toBe('challenge');
      setClock(start);
      for (let index = 0; index < maximumOutstandingChallenges - 1; index += 1) {
        const begun = await Effect.runPromise(
          sessions.beginAuthentication({
            humanId: humanId(`human-${index + 10}`),
            clientPublicKey,
          }),
        );
        expect(begun.kind).toBe('challenge');
      }
      expect(
        await Effect.runPromise(
          sessions.beginAuthentication({
            humanId: humanId('human-overflow'),
            clientPublicKey,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'challenge-capacity' });
    });
  });
});

describe('bound challenges', () => {
  it('caps outstanding bound challenges per human', async () => {
    await withSessions(async ({ sessions }) => {
      const { publicKey } = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      const bindingDigest = 'ab'.repeat(32);
      for (let index = 0; index < maximumOutstandingChallengesPerHuman; index += 1) {
        expect(
          (
            await Effect.runPromise(
              sessions.beginBoundChallenge({
                humanId: humanId('human-1'),
                clientPublicKey,
                operation: 'identity.authenticator.recover',
                bindingDigest,
              }),
            )
          ).kind,
        ).toBe('challenge');
      }
      expect(
        await Effect.runPromise(
          sessions.beginBoundChallenge({
            humanId: humanId('human-1'),
            clientPublicKey,
            operation: 'identity.authenticator.recover',
            bindingDigest,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'challenge-limit' });
    });
  });
});

describe('session invalidation', () => {
  it('drops every session and challenge for a new admission epoch and keeps humans, authenticators, and throttle state', async () => {
    await withSessions(async ({ sessions, owner, setClock }) => {
      const { session, begun } = await authenticate(sessions);
      const wrongPassphrase = () =>
        Effect.runPromise(
          owner.verifyPassphrase({
            humanId: humanId('human-1'),
            secret: 'not-the-secret-value',
          }),
        );
      expect((await wrongPassphrase()).kind).toBe('wrong-secret');
      expect((await wrongPassphrase()).kind).toBe('wrong-secret');
      expect((await wrongPassphrase()).kind).toBe('wrong-secret');
      await Effect.runPromise(
        sessions.replaceAdmissionEpoch({ epoch: 2, instanceId: 'runtime-2' }),
      );
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 0,
        challengeCount: 0,
      });
      expect(await Effect.runPromise(sessions.readSession(session.sessionId))).toEqual({
        kind: 'missing',
      });
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: new Uint8Array(64),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'missing' });
      expect((await wrongPassphrase()).kind).toBe('cooldown');
      expect(await Effect.runPromise(owner.readFirstHuman())).toMatchObject({
        id: 'human-1',
        authorityState: 'active',
      });
      setClock(start + 60_000);
      const renewed = await authenticate(sessions, { epoch: 2, instanceId: 'runtime-2' });
      expect(renewed.session.admissionEpoch).toBe(2);
      expect(renewed.session.runtimeInstanceId).toBe('runtime-2');
    });
  });

  it('drops sessions on a monotonic discontinuity above sixty seconds and keeps them at sixty seconds', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const epoch = monotonicEpoch('epoch-a');
      const initial = observeTrustedTime({
        previous: null,
        wallClockMilliseconds: 0,
        monotonicMilliseconds: 0,
        monotonicEpoch: epoch,
      });
      const atSixty = observeTrustedTime({
        previous: initial.checkpoint,
        wallClockMilliseconds: 60_000,
        monotonicMilliseconds: 60_000,
        monotonicEpoch: epoch,
      });
      await Effect.runPromise(sessions.applyLifecycleObservation(atSixty));
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'still-valid',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'verified' });
      const resumed = observeTrustedTime({
        previous: atSixty.checkpoint,
        wallClockMilliseconds: 120_001,
        monotonicMilliseconds: 120_001,
        monotonicEpoch: epoch,
      });
      await Effect.runPromise(sessions.applyLifecycleObservation(resumed));
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 0,
        challengeCount: 0,
      });
      expect(await Effect.runPromise(sessions.readSession(session.sessionId))).toEqual({
        kind: 'missing',
      });
      const renewed = await authenticate(sessions);
      expect(renewed.session.runtimeInstanceId).toBe(runtime);
      expect(renewed.session.sessionId).not.toBe(session.sessionId);
    });
  });

  it('discards sessions when the trusted clock is uncertain and allows a new session after trust returns', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { session } = await authenticate(sessions);
      setClock(start, 'clock_uncertain');
      expect(
        await Effect.runPromise(
          sessions.beginAuthentication({
            humanId: humanId('human-1'),
            clientPublicKey: new Uint8Array(32),
          }),
        ),
      ).toEqual({
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 60_000 },
      });
      expect(await Effect.runPromise(sessions.readSession(session.sessionId))).toEqual({
        kind: 'missing',
      });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 0,
        challengeCount: 0,
      });
      setClock(start, 'trusted');
      const renewed = await authenticate(sessions);
      expect(renewed.session.sessionId).not.toBe(session.sessionId);
    });
  });

  it('does not consume an authentication challenge or change throttle state while the clock is uncertain', async () => {
    await withSessions(async ({ resource, sessions, setClock }) => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const clientPublicKey = rawPublicKey(publicKey);
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: humanId('human-1'),
          clientPublicKey,
        }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected an authentication challenge');
      const throttleBefore = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            columnsOf(
              resource
                .readTransaction(context)
                .queryRows(
                  'SELECT human_id, failed_attempt_count, not_before_milliseconds, admission_version FROM stendar_identity_authentication_throttle',
                ),
            ),
          ),
        ),
      );
      setClock(start, 'clock_uncertain');
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: signBytes(
              authenticationChallengeSigningBytes({
                challengeId: begun.challengeId,
                challenge: begun.challenge,
                humanId: 'human-1',
                admissionEpoch: 1,
                runtimeInstanceId: runtime,
              }),
              privateKey,
            ),
          }),
        ),
      ).toEqual({
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 60_000 },
      });
      const throttleAfter = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            columnsOf(
              resource
                .readTransaction(context)
                .queryRows(
                  'SELECT human_id, failed_attempt_count, not_before_milliseconds, admission_version FROM stendar_identity_authentication_throttle',
                ),
            ),
          ),
        ),
      );
      expect(throttleAfter).toEqual(throttleBefore);
      setClock(start, 'trusted');
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: new Uint8Array(64),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'missing' });
    });
  });

  it('drops only the deactivated human immediately', async () => {
    await withSessions(async ({ sessions, execute, enroll }) => {
      await execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'active', 1, '2026-09-23T00:00:00.000Z')",
      );
      await enroll(humanId('human-2'));
      const first = await authenticate(sessions);
      const second = await authenticate(sessions, { human: humanId('human-2') });
      await decisionChallenge({
        sessions,
        privateKey: first.privateKey,
        session: first.session,
        requestId: 'human-1-challenge',
        materialVersions: { lifetimeMinutes: 10, version: 0 },
      });
      await Effect.runPromise(sessions.invalidateHuman(humanId('human-1')));
      expect(await Effect.runPromise(sessions.readSession(first.session.sessionId))).toEqual({
        kind: 'missing',
      });
      expect(await Effect.runPromise(sessions.readSession(second.session.sessionId))).toMatchObject(
        {
          kind: 'session',
          session: { humanId: 'human-2' },
        },
      );
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 1,
        challengeCount: 0,
      });
    });
  });

  it('rejects a session use after the human is deactivated', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const active = await authenticate(sessions);
      await execute(
        "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
      );
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: active.privateKey,
              session: active.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'inactive-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'inactive-human' });
    });
  });

  it('rejects a session use after authenticator revocation', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const revoked = await authenticate(sessions);
      await execute(
        "UPDATE stendar_identity_passphrase_authenticators SET revocation_version = 1 WHERE human_id = 'human-1'",
      );
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: revoked.privateKey,
              session: revoked.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'revoked-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'revoked' });
    });
  });

  it('notifies session release listeners when authenticator invalidation drops a live session', async () => {
    await withSessions(async ({ sessions }) => {
      const active = await authenticate(sessions);
      const released: Array<{
        readonly sessionId: string;
        readonly humanId: string;
        readonly reason: string;
      }> = [];
      sessions.observeSessionRelease((session) => {
        released.push(session);
      });
      await Effect.runPromise(
        sessions.invalidateAuthenticator({
          humanId: humanId('human-1'),
          revocationVersion: active.session.revocationVersion + 1,
        }),
      );
      expect(released).toEqual([
        {
          sessionId: active.session.sessionId,
          humanId: 'human-1',
          reason: 'invalidated',
        },
      ]);
    });
  });

  it('rejects a session use after the human authority epoch changes', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const shifted = await authenticate(sessions);
      await execute("UPDATE stendar_identity_humans SET authority_epoch = 2 WHERE id = 'human-1'");
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: shifted.privateKey,
              session: shifted.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'epoch-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'authority-epoch' });
    });
  });

  it('rejects a session use after the passphrase credential is replaced', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const replaced = await authenticate(sessions);
      await replaceCredential(execute, {
        credentialVersion: replaced.session.credentialVersion,
        revocationVersion: replaced.session.revocationVersion,
        secret: 'replacement-secret-value',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: replaced.privateKey,
              session: replaced.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'replaced-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'credential-replaced' });
    });
  });

  it('keeps a later session after an earlier proof fails a replaced credential', async () => {
    await withSessions(async ({ sessions, execute }) => {
      const replaced = await authenticate(sessions);
      await replaceCredential(execute, {
        credentialVersion: replaced.session.credentialVersion,
        revocationVersion: replaced.session.revocationVersion,
        secret: 'replacement-secret-value',
      });
      const current = await authenticate(sessions, { passphrase: 'replacement-secret-value' });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: replaced.privateKey,
              session: replaced.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'replaced-stale-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'credential-replaced' });
      expect(
        await Effect.runPromise(sessions.readSession(current.session.sessionId)),
      ).toMatchObject({
        kind: 'session',
        session: { sessionId: current.session.sessionId },
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: current.privateKey,
              session: current.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'replaced-current-use',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'verified', session: { sessionId: current.session.sessionId } });
    });
  });

  it('discards one session and leaves another session in the same epoch', async () => {
    await withSessions(async ({ sessions, execute, enroll }) => {
      await execute(
        "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'active', 1, '2026-09-23T00:00:00.000Z')",
      );
      await enroll(humanId('human-2'));
      const first = await authenticate(sessions);
      const second = await authenticate(sessions, { human: humanId('human-2') });
      expect(
        await Effect.runPromise(
          sessions.endSession({
            proof: proofFor({
              privateKey: first.privateKey,
              session: first.session,
              methodId: SESSION_END_METHOD,
              payload: emptyPayload,
              requestId: 'end-1',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'ended', sessionId: first.session.sessionId });
      expect(await Effect.runPromise(sessions.readSession(first.session.sessionId))).toEqual({
        kind: 'missing',
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: second.privateKey,
              session: second.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'other-still-valid',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'verified', session: { sessionId: second.session.sessionId } });
    });
  });
});

describe('decision challenges', () => {
  it('rejects a decision challenge when the trusted clock reaches its expiry', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'expire-decision',
        materialVersions: { lifetimeMinutes: 12, version: 0 },
      });
      const change = (lifetimeMinutes: number) =>
        sessions.changeSessionLifetime({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: humanId('human-1'),
          sessionId: session.sessionId,
          lifetimeMinutes,
          expectedVersion: 0,
          challengeId: challenge.begun.challengeId,
          signature: challenge.signature,
        });
      setClock(start + challengeLifetimeMilliseconds);
      expect(await Effect.runPromise(change(12))).toEqual({ kind: 'rejected', reason: 'expired' });
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toEqual({
        kind: 'lifetime',
        minutes: 10,
        version: 0,
      });
    });
  });

  it('keeps an expired decision challenge expired after the trusted clock rolls back', async () => {
    await withSessions(async ({ sessions, setClock }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'expire-decision-rollback',
        materialVersions: { lifetimeMinutes: 12, version: 0 },
      });
      setClock(start + challengeLifetimeMilliseconds);
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 12,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expired' });
      setClock(start);
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 12,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'expired' });
    });
  });

  it('consumes one raced challenge and leaves the challenge usable when the transition fails', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'race-begin',
        materialVersions: { lifetimeMinutes: 12, version: 0 },
      });
      const coordinator = makeCoordinator(sessions.resource);
      const transition = defineCoordinatedTransition({
        id: 'identity.decision-challenge-consume',
        operations: [
          (
            context: Parameters<HumanSessionService['consumeDecisionChallenge']>[0],
            input: Parameters<HumanSessionService['consumeDecisionChallenge']>[1],
          ) => {
            const consumed = sessions.consumeDecisionChallenge(context, input);
            if (consumed.kind === 'rejected') throw new Error(`challenge ${consumed.reason}`);
          },
          (
            _context: Parameters<HumanSessionService['consumeDecisionChallenge']>[0],
            input: { readonly fail: boolean },
          ) => {
            if (input.fail) throw new Error('coordinated transition failed');
          },
        ] as const,
      });
      const consumption = {
        challengeId: challenge.begun.challengeId,
        signature: challenge.signature,
        operation: challenge.operation,
        materialVersions: { lifetimeMinutes: 12, version: 0 },
        humanId: humanId('human-1'),
        sessionId: session.sessionId,
        callerClock: 'transaction-only' as const,
      };
      const failed = await Effect.runPromise(
        Effect.exit(coordinator.execute(transition, [consumption, { fail: true }])),
      );
      expect(failed._tag).toBe('Failure');
      const raced = await Effect.runPromise(
        Effect.all(
          [
            Effect.exit(coordinator.execute(transition, [consumption, { fail: false }])),
            Effect.exit(coordinator.execute(transition, [consumption, { fail: false }])),
          ],
          { concurrency: 2 },
        ),
      );
      expect(raced.filter((exit) => exit._tag === 'Success')).toHaveLength(1);
      expect(raced.filter((exit) => exit._tag === 'Failure')).toHaveLength(1);
      const replay = await Effect.runPromise(
        Effect.exit(coordinator.execute(transition, [consumption, { fail: false }])),
      );
      expect(replay._tag).toBe('Failure');
      expect(await Effect.runPromise(sessions.readSessionLifetime())).toEqual({
        kind: 'lifetime',
        minutes: 10,
        version: 0,
      });
    });
  });

  it('redraws a decision challenge until the issuable check accepts it and binds the challenge to that draw', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const drawn: string[] = [];
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'redraw-begin',
        materialVersions: { lifetimeMinutes: 12, version: 0 },
        issuable: (bytes) => {
          drawn.push(Buffer.from(bytes).toString('hex'));
          return drawn.length === 3;
        },
      });
      expect(drawn).toHaveLength(3);
      expect(new Set(drawn).size).toBe(3);
      expect(Buffer.from(challenge.begun.challenge).toString('hex')).toBe(drawn[2]);
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 12,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: 12, version: 1 });
    });
  });

  it('rejects changed request material and spends the challenge it was signed for', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'material-begin',
        materialVersions: { lifetimeMinutes: 12, version: 0 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 15,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'material' });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 12,
            expectedVersion: 0,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'consumed' });
    });
  });

  it('rejects a lifetime change naming a version the daemon moved past and spends its challenge', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const first = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'stale-first',
        materialVersions: { lifetimeMinutes: 20, version: 0 },
      });
      const stale = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'stale-second',
        materialVersions: { lifetimeMinutes: 25, version: 0 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 20,
            expectedVersion: 0,
            challengeId: first.begun.challengeId,
            signature: first.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: 20, version: 1 });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 25,
            expectedVersion: 0,
            challengeId: stale.begun.challengeId,
            signature: stale.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'stale-version' });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: 25,
            expectedVersion: 0,
            challengeId: stale.begun.challengeId,
            signature: stale.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'consumed' });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toMatchObject({
        challengeCount: 0,
      });
    });
  });

  it('lets one concurrent lifetime change commit and spends the challenge the loser verified', async () => {
    await withSessions(async ({ sessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const first = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'change-a',
        materialVersions: { lifetimeMinutes: 20, version: 0 },
      });
      const second = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'change-b',
        materialVersions: { lifetimeMinutes: 30, version: 0 },
      });
      const results = await Effect.runPromise(
        Effect.all(
          [
            sessions.changeSessionLifetime({
              grant: ownerGrant('human-1', 'fixture.grant'),
              humanId: humanId('human-1'),
              sessionId: session.sessionId,
              lifetimeMinutes: 20,
              expectedVersion: 0,
              challengeId: first.begun.challengeId,
              signature: first.signature,
            }),
            sessions.changeSessionLifetime({
              grant: ownerGrant('human-1', 'fixture.grant'),
              humanId: humanId('human-1'),
              sessionId: session.sessionId,
              lifetimeMinutes: 30,
              expectedVersion: 0,
              challengeId: second.begun.challengeId,
              signature: second.signature,
            }),
          ],
          { concurrency: 2 },
        ),
      );
      expect(results.filter((result) => result.kind === 'changed')).toHaveLength(1);
      expect(
        results.filter((result) => result.kind === 'rejected' && result.reason === 'stale-version'),
      ).toHaveLength(1);
      const stored = await Effect.runPromise(sessions.readSessionLifetime());
      expect(stored).toMatchObject({ version: 1 });
      if (!('minutes' in stored)) return;
      expect([20, 30]).toContain(stored.minutes);
      const loser = stored.minutes === 20 ? second : first;
      const winnerMinutes = stored.minutes === 20 ? 30 : 20;
      const retry = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'change-retry',
        materialVersions: { lifetimeMinutes: winnerMinutes, version: 1 },
      });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: winnerMinutes,
            expectedVersion: 1,
            challengeId: loser.begun.challengeId,
            signature: loser.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'consumed' });
      expect(
        await Effect.runPromise(
          sessions.changeSessionLifetime({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: humanId('human-1'),
            sessionId: session.sessionId,
            lifetimeMinutes: winnerMinutes,
            expectedVersion: 1,
            challengeId: retry.begun.challengeId,
            signature: retry.signature,
          }),
        ),
      ).toEqual({ kind: 'changed', lifetimeMinutes: winnerMinutes, version: 2 });
    });
  });
});

describe('session service lifetime', () => {
  it('acquires a session, keeps it across use, and ends that session without ending the service', async () => {
    await withSessions(async ({ sessions }) => {
      const first = await authenticate(sessions);
      const second = await authenticate(sessions);
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        kind: 'ephemeral',
        sessionCount: 2,
        challengeCount: 0,
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey: first.privateKey,
              session: first.session,
              methodId: SESSION_USE_METHOD,
              payload: emptyPayload,
              requestId: 'steady',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'verified', session: { sessionId: first.session.sessionId } });
      expect(
        await Effect.runPromise(
          sessions.endSession({
            proof: proofFor({
              privateKey: first.privateKey,
              session: first.session,
              methodId: SESSION_END_METHOD,
              payload: emptyPayload,
              requestId: 'release-one',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toEqual({ kind: 'ended', sessionId: first.session.sessionId });
      expect(await Effect.runPromise(sessions.readSession(second.session.sessionId))).toMatchObject(
        {
          kind: 'session',
          session: { sessionId: second.session.sessionId },
        },
      );
    });
  });

  it('clears ephemeral sessions when the scope ends and keeps the durable lifetime', async () => {
    await withSessions(async ({ sessions, acquireSessions }) => {
      const { privateKey, session } = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey,
        session,
        requestId: 'durable-lifetime',
        materialVersions: { lifetimeMinutes: 20, version: 0 },
      });
      await Effect.runPromise(
        sessions.changeSessionLifetime({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: humanId('human-1'),
          sessionId: session.sessionId,
          lifetimeMinutes: 20,
          expectedVersion: 0,
          challengeId: challenge.begun.challengeId,
          signature: challenge.signature,
        }),
      );
      let held: HumanSessionService | undefined;
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            held = yield* acquireSessions();
            yield* held.beginAuthentication({
              humanId: humanId('human-1'),
              clientPublicKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey),
            });
          }),
        ),
      );
      expect(
        await Effect.runPromise(
          held!.beginAuthentication({
            humanId: humanId('human-1'),
            clientPublicKey: new Uint8Array(32),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'released' });
      expect(
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const restarted = yield* acquireSessions();
              return {
                ephemeral: yield* restarted.readEphemeralState(),
                lifetime: yield* restarted.readSessionLifetime(),
              };
            }),
          ),
        ),
      ).toEqual({
        ephemeral: { kind: 'ephemeral', sessionCount: 0, challengeCount: 0 },
        lifetime: { kind: 'lifetime', minutes: 20, version: 1 },
      });
    });
  });

  it('releases ephemeral challenges when the owning scope is interrupted', async () => {
    await withSessions(async ({ acquireSessions }) => {
      const ready = Deferred.makeUnsafe<HumanSessionService>();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              Effect.scoped(
                Effect.gen(function* () {
                  const sessions = yield* acquireSessions();
                  yield* sessions.beginAuthentication({
                    humanId: humanId('human-1'),
                    clientPublicKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey),
                  });
                  yield* Deferred.succeed(ready, sessions);
                  yield* Effect.never;
                }),
              ),
            );
            const sessions = yield* Deferred.await(ready);
            expect(yield* sessions.readEphemeralState()).toEqual({
              kind: 'ephemeral',
              sessionCount: 0,
              challengeCount: 1,
            });
            yield* Fiber.interrupt(fiber);
            expect(
              yield* sessions.beginAuthentication({
                humanId: humanId('human-1'),
                clientPublicKey: new Uint8Array(32),
              }),
            ).toEqual({ kind: 'rejected', reason: 'released' });
          }),
        ),
      );
      expect(
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const restarted = yield* acquireSessions();
              return {
                ephemeral: yield* restarted.readEphemeralState(),
                lifetime: yield* restarted.readSessionLifetime(),
              };
            }),
          ),
        ),
      ).toEqual({
        ephemeral: { kind: 'ephemeral', sessionCount: 0, challengeCount: 0 },
        lifetime: { kind: 'lifetime', minutes: 10, version: 0 },
      });
    });
  });

  it('stops issuing sessions at the per-human cap and continues after one session ends', async () => {
    await withSessions(async ({ sessions }) => {
      const keys = [];
      for (let index = 0; index < maximumSessionsPerHuman; index += 1) {
        keys.push(await authenticate(sessions));
      }
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const begun = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: humanId('human-1'),
          clientPublicKey: rawPublicKey(publicKey),
        }),
      );
      if (begun.kind !== 'challenge') throw new Error('expected challenge');
      const signature = signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: 'human-1',
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      );
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'session-limit' });
      await Effect.runPromise(
        sessions.endSession({
          proof: proofFor({
            privateKey: keys[0]!.privateKey,
            session: keys[0]!.session,
            methodId: SESSION_END_METHOD,
            payload: emptyPayload,
            requestId: 'free-a-slot',
          }),
          payload: emptyPayload,
        }),
      );
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature,
          }),
        ),
      ).toMatchObject({ kind: 'authenticated' });
    });
  });
});
