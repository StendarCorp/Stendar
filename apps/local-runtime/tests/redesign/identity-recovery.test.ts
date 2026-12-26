import {
  ownerGrant,
  recordFixtureOwnerOn,
} from '../../../../control/tests/support/owner-decision.js';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { AUTHORITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import { GOVERNANCE_PERSISTENCE_DEFINITIONS } from '@stendar/control/governance/assembly';
import { encodePassphrase, humanId, type HumanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
  createIdentityOwner,
} from '@stendar/control/identity/assembly';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  CHALLENGE_BEGIN_METHOD,
  acquireHumanSessions,
  authenticationChallengeSigningBytes,
  decisionChallengeSigningBytes,
  maximumOutstandingChallengesPerHuman,
  sessionProofSigningBytes,
  type HumanSession,
  type HumanSessionService,
  type SessionProof,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  RECOVERY_CODE_SET_INVALIDATE_OPERATION,
  RECOVERY_CODE_SET_REPLACE_OPERATION,
  authenticatorRecoveryCommitment,
  authenticatorRecoverySigningBytes,
  authenticatorRecoveryCompletionSigningBytes,
  canonicalRecoveryCode,
  commitEnrollmentRecoverySet,
  createRecoveryCodeOwner,
  generateRecoveryCodeMaterial,
  recoveryAdmissionLimit,
  recoveryAdmissionWindowMilliseconds,
  recoveryReceiptSigningBytes,
  recoveryCodeSetInvalidationMaterial,
  recoveryCodeSetId,
} from '@stendar/control/identity/recovery/assembly';
import {
  monotonicEpoch,
  StorageTransactionError,
  type PassphraseDerivationResource,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';
import { withClockCheckpoint } from '../../../../tests/fixtures/clock-checkpoint-access.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const replacement = 'replacement-passphrase-1';
const shortReplacement = 'too-short';
const start = Date.UTC(2026, 8, 23);
const runtime = 'runtime-recovery';
const enrolledHuman = humanId('human-1');
const crockfordAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const emptyPayload = new Uint8Array();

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
}): SessionProof => {
  const fields = {
    runtimeInstanceId: input.session.runtimeInstanceId,
    sessionId: input.session.sessionId,
    use: { kind: 'method' as const, methodId: input.methodId },
    payloadDigest: digest(input.payload),
    requestId: input.requestId,
    clientTimestamp: '2026-09-23T00:00:00.000Z',
  };
  return { ...fields, signature: signBytes(sessionProofSigningBytes(fields), input.privateKey) };
};

const waitForOutput = (child: ChildProcess, marker: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    const capture = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.includes(marker)) {
        resolve();
      }
    };
    child.stdout?.on('data', capture);
    child.stderr?.on('data', capture);
    child.once('exit', (code, signal) => {
      reject(new Error(`child exited ${code ?? signal} before ${marker}: ${output}`));
    });
  });

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const withRecovery = async <A>(
  run: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly databasePath: string;
    readonly owner: ReturnType<typeof createRecoveryCodeOwner>;
    readonly identity: ReturnType<typeof createIdentityOwner>;
    readonly access: {
      readonly queryRows: (
        context: Parameters<typeof commitEnrollmentHuman>[0],
        sql: string,
        parameters?: readonly unknown[],
      ) => readonly Readonly<Record<string, unknown>>[];
      readonly execute: (
        context: Parameters<typeof commitEnrollmentHuman>[0],
        sql: string,
        parameters?: readonly unknown[],
      ) => void;
    };
    readonly sessions: HumanSessionService;
    readonly setClock: (
      milliseconds: number,
      status?: 'trusted' | 'clock_uncertain' | 'absent',
    ) => void;
    readonly settleAfterNextCheckpointReading: () => void;
    readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
    readonly query: (
      sql: string,
      parameters?: readonly unknown[],
    ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
    readonly audit: ReturnType<typeof makeAuditPersistence>;
    readonly failAudit: { current: boolean };
  }) => Promise<A>,
  derivationOverride?: {
    readonly derive: (input: {
      readonly normalizedSecret: Uint8Array;
      readonly salt: Uint8Array;
    }) => Effect.Effect<{ readonly kind: 'derived'; readonly verifier: Uint8Array }>;
  },
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-recovery-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let wallClockMilliseconds = start;
  let clockStatus: 'trusted' | 'clock_uncertain' | 'absent' = 'trusted';
  let settling = false;
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch('recovery-test-epoch')),
    monotonicNow: () => Effect.succeed(wallClockMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      Effect.sync(() => {
        const checkpoint =
          clockStatus === 'absent'
            ? null
            : {
                wallClockMilliseconds,
                monotonicMilliseconds: wallClockMilliseconds,
                monotonicEpoch: monotonicEpoch('recovery-test-epoch'),
                status: clockStatus,
                lastTrustedWallClockMilliseconds: wallClockMilliseconds,
              };
        if (settling) clockStatus = 'trusted';
        settling = false;
        return checkpoint;
      }),
  };
  const derivation = derivationOverride ?? {
    derive: ({
      normalizedSecret,
      salt,
    }: {
      readonly normalizedSecret: Uint8Array;
      readonly salt: Uint8Array;
    }) =>
      Effect.succeed({
        kind: 'derived' as const,
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      }),
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const admission = yield* acquireAuthenticationAdmissionController();
        const access = withClockCheckpoint(clock, {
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
        });
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
              ...RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
              ...AUDIT_PERSISTENCE_DEFINITIONS,
              ...AUTHORITY_PERSISTENCE_DEFINITIONS,
              ...GOVERNANCE_PERSISTENCE_DEFINITIONS,
            ]) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            commitEnrollmentHuman(context, {
              access,
              human: {
                id: enrolledHuman,
                displayName: 'Avery',
                createdAt: '2026-09-23T00:00:00.000Z',
              },
            });
            recordFixtureOwnerOn(resource, context, enrolledHuman);
            resource
              .writeTransaction(context)
              .execute(
                'INSERT INTO stendar_authority_grants (id, human_id, permission, scope, created_by_kind, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
                [
                  'grant-1',
                  enrolledHuman,
                  'approval_routing:manage',
                  'global',
                  'initial_enrollment',
                ],
              );
          }),
        );
        const identity = createIdentityOwner({ resource, access, derivation, clock, admission });
        yield* commitEnrolledPassphrase({
          resource,
          access,
          derivation,
          humanId: enrolledHuman,
          secret,
        });
        const sessions = yield* acquireHumanSessions({
          resource,
          access,
          verifyPassphrase: identity.verifyPassphrase,
          clock,
          admissionEpoch: { epoch: 1, instanceId: runtime },
          permittedScopes: ['audit:read', 'audit:verify'],
          appendAudit: () => {
            throw new Error('this harness never changes the session lifetime');
          },
        });
        const audit = makeAuditPersistence({ resource, access });
        const failAudit = { current: false };
        const owner = createRecoveryCodeOwner({
          sessions,
          access,
          derivation,
          admission,
          clock,
          appendAudit: (context, record) => {
            appendAuditRecord(context, {
              persistence: {
                ...audit,
                append: (auditContext, auditRecord, kind) => {
                  if (failAudit.current) throw new Error('audit append failed');
                  return audit.append(auditContext, auditRecord, kind);
                },
              },
              record,
            });
          },
        });
        return yield* Effect.promise(() =>
          run({
            resource,
            databasePath,
            owner,
            identity,
            access,
            sessions,
            settleAfterNextCheckpointReading: () => {
              clockStatus = 'clock_uncertain';
              settling = true;
            },
            setClock: (milliseconds, status = 'trusted') => {
              wallClockMilliseconds = milliseconds;
              clockStatus = status;
            },
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => {
                    resource.writeTransaction(context).execute(sql, parameters);
                  }),
                ),
              ),
            query: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() => resource.readTransaction(context).queryRows(sql, parameters)),
                ),
              ),
            audit,
            failAudit,
          }),
        );
      }),
    ),
  );
};

const authenticate = async (sessions: HumanSessionService) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const clientPublicKey = rawPublicKey(publicKey);
  const begun = await Effect.runPromise(
    sessions.beginAuthentication({ humanId: enrolledHuman, clientPublicKey }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected authentication challenge ${JSON.stringify(begun)}`);
  const completed = await Effect.runPromise(
    sessions.completeAuthentication({
      challengeId: begun.challengeId,
      passphrase: secret,
      signature: signBytes(
        authenticationChallengeSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          humanId: enrolledHuman,
          admissionEpoch: 1,
          runtimeInstanceId: runtime,
        }),
        privateKey,
      ),
    }),
  );
  if (completed.kind !== 'authenticated')
    throw new Error(`expected session ${JSON.stringify(completed)}`);
  return { privateKey, clientPublicKey, session: completed.session };
};

const decisionChallenge = async (input: {
  readonly sessions: HumanSessionService;
  readonly privateKey: KeyObject;
  readonly session: HumanSession;
  readonly requestId: string;
  readonly operation: string;
  readonly materialVersions: Readonly<Record<string, number>>;
}) => {
  const payload = canonicalJsonBytes({
    materialVersions: input.materialVersions,
    operation: input.operation,
  });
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
      operation: input.operation,
      materialVersions: input.materialVersions,
    }),
  );
  if (begun.kind !== 'challenge')
    throw new Error(`expected decision challenge ${JSON.stringify(begun)}`);
  return {
    begun,
    signature: signBytes(
      decisionChallengeSigningBytes({
        challengeId: begun.challengeId,
        challenge: begun.challenge,
        operation: input.operation,
        materialVersions: input.materialVersions,
        humanId: input.session.humanId,
        admissionEpoch: input.session.admissionEpoch,
        runtimeInstanceId: input.session.runtimeInstanceId,
      }),
      input.privateKey,
    ),
  };
};

const replaceSet = async (
  input: {
    readonly owner: ReturnType<typeof createRecoveryCodeOwner>;
    readonly sessions: HumanSessionService;
  },
  expectedVersion: number,
  requestId: string,
) => {
  const authenticated = await authenticate(input.sessions);
  const challenge = await decisionChallenge({
    sessions: input.sessions,
    privateKey: authenticated.privateKey,
    session: authenticated.session,
    requestId,
    operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
    materialVersions: { expectedVersion },
  });
  const replaced = await Effect.runPromise(
    input.owner.replaceRecoveryCodeSet({
      grant: ownerGrant('human-1', 'fixture.grant'),
      humanId: enrolledHuman,
      sessionId: authenticated.session.sessionId,
      expectedVersion,
      challengeId: challenge.begun.challengeId,
      signature: challenge.signature,
    }),
  );
  if (replaced.kind !== 'replaced') throw new Error(`expected replacement ${replaced.kind}`);
  return { replaced, authenticated };
};

const recoveryRequest = async (
  owner: ReturnType<typeof createRecoveryCodeOwner>,
  code: string,
  attemptId: string,
  versions: { readonly credentialVersion: number; readonly revocationVersion: number },
  options: {
    readonly revokedAuthenticatorIds?: readonly string[];
    readonly human?: HumanId;
    readonly passphrase?: string;
  } = {},
) => {
  const { revokedAuthenticatorIds, human = enrolledHuman, passphrase = replacement } = options;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const clientPublicKey = rawPublicKey(publicKey);
  const namedAuthenticatorId = human;
  const canonicalRevocation = revokedAuthenticatorIds ?? [namedAuthenticatorId];
  const encoded = encodePassphrase(passphrase);
  if (encoded.kind !== 'encoded') throw new Error('expected an encoded replacement passphrase');
  const compact = canonicalRecoveryCode(code);
  const begun = await Effect.runPromise(
    owner.beginAuthenticatorRecovery({
      humanId: human,
      replacementPassphrase: passphrase,
      namedAuthenticatorId,
      revokedAuthenticatorIds,
      attemptId,
      clientPublicKey,
    }),
  );
  if (begun.kind !== 'challenge') {
    throw new Error(
      begun.kind === 'rejected'
        ? `expected recovery challenge rejected ${begun.reason}`
        : `expected recovery challenge ${begun.kind}`,
    );
  }
  return {
    privateKey,
    clientPublicKey,
    challenge: begun.challenge,
    request: {
      humanId: human,
      code,
      replacementPassphrase: passphrase,
      namedAuthenticatorId,
      revokedAuthenticatorIds,
      expectedCredentialVersion: versions.credentialVersion,
      expectedRevocationVersion: versions.revocationVersion,
      challenge: begun.challenge,
      challengeId: begun.challengeId,
      attemptId,
      clientPublicKey,
      signature: signBytes(
        authenticatorRecoverySigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          attemptId,
          humanId: human,
          namedAuthenticatorId,
          expectedCredentialVersion: versions.credentialVersion,
          expectedRevocationVersion: versions.revocationVersion,
          revokedAuthenticatorIds: canonicalRevocation,
          recoveryCodeDigest: authenticatorRecoveryCommitment(compact ?? code),
          replacementPassphraseDigest: authenticatorRecoveryCommitment(encoded.bytes),
        }),
        privateKey,
      ),
      codeSignature: signBytes(
        authenticatorRecoveryCompletionSigningBytes({
          challengeId: begun.challengeId,
          challenge: begun.challenge,
          attemptId,
          humanId: human,
          namedAuthenticatorId,
          expectedCredentialVersion: versions.credentialVersion,
          expectedRevocationVersion: versions.revocationVersion,
          revokedAuthenticatorIds: canonicalRevocation,
          recoveryCodeDigest: authenticatorRecoveryCommitment(compact ?? code),
          replacementPassphraseDigest: authenticatorRecoveryCommitment(encoded.bytes),
        }),
        privateKey,
      ),
    },
  };
};

const malformedRecoveryRequest = (
  code: unknown,
  attemptId: string,
  revokedAuthenticatorIds?: readonly string[],
) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    humanId: enrolledHuman,
    code,
    replacementPassphrase: replacement,
    namedAuthenticatorId: enrolledHuman,
    revokedAuthenticatorIds,
    expectedCredentialVersion: 1,
    expectedRevocationVersion: 0,
    challenge: new Uint8Array(32),
    challengeId: 'hch_0123456789abcdef0123456789abcdef',
    attemptId,
    clientPublicKey: rawPublicKey(publicKey),
    signature: signBytes(new Uint8Array([1]), privateKey),
    codeSignature: signBytes(new Uint8Array([2]), privateKey),
  };
};

const compactCodes = (codes: readonly { reveal(): string }[]): string[] =>
  codes.map((code) => {
    const grouped = code.reveal();
    const compact = canonicalRecoveryCode(grouped);
    if (compact === undefined || grouped !== compact.replace(/(.{4})(?=.)/gu, '$1-')) {
      throw new Error('recovery code was not grouped Crockford text');
    }
    return compact;
  });

const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array)
    return Buffer.from(value).toString('utf8');
  return '';
};

const hashVerifier = (normalizedSecret: Uint8Array, salt: Uint8Array) => ({
  kind: 'derived' as const,
  verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
});

type DerivationInput = Pick<
  Parameters<PassphraseDerivationResource['derive']>[0],
  'normalizedSecret' | 'salt'
>;

const hashDerivation = {
  derive: ({ normalizedSecret, salt }: DerivationInput) =>
    Effect.succeed(hashVerifier(normalizedSecret, salt)),
};

const waitingVerificationHumans = Array.from({ length: 8 }, (_, index) =>
  humanId(`human-${index + 2}`),
);

const verificationGatedDerivation = () => {
  const verificationSecret = encodePassphrase(secret);
  if (verificationSecret.kind !== 'encoded') throw new Error('expected an encoded passphrase');
  let gate:
    | { readonly started: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
    | undefined;
  let calls = 0;
  return {
    calls: () => calls,
    close: () => {
      const closed = { started: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() };
      gate = closed;
      return closed;
    },
    open: () => {
      gate = undefined;
    },
    derivation: {
      derive: ({ normalizedSecret, salt }: DerivationInput) =>
        Effect.gen(function* () {
          calls += 1;
          const current = gate;
          if (
            current !== undefined &&
            Buffer.from(normalizedSecret).equals(Buffer.from(verificationSecret.bytes))
          ) {
            yield* Deferred.succeed(current.started, undefined);
            yield* Deferred.await(current.release);
          }
          return hashVerifier(normalizedSecret, salt);
        }),
    },
  };
};

const enrollAdditionalHumans = async (
  input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: Parameters<typeof commitEnrolledPassphrase>[0]['access'];
    readonly derivation: PassphraseDerivationResource;
  },
  humans: readonly HumanId[],
) => {
  await Effect.runPromise(
    input.resource.write((context) =>
      Effect.sync(() => {
        for (const id of humans) {
          input.resource
            .writeTransaction(context)
            .execute(
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES (?, ?, 'active', 1, ?)",
              [id, id, '2026-09-23T00:00:00.000Z'],
            );
        }
      }),
    ),
  );
  for (const id of humans) {
    await Effect.runPromise(
      commitEnrolledPassphrase({
        resource: input.resource,
        access: input.access,
        derivation: input.derivation,
        humanId: id,
        secret,
      }),
    );
  }
};

const whileDerivationAdmissionIsFull = async (
  identity: ReturnType<typeof createIdentityOwner>,
  kdf: ReturnType<typeof verificationGatedDerivation>,
  run: () => Promise<void>,
) => {
  const closed = kdf.close();
  const verifications = [enrolledHuman, ...waitingVerificationHumans].map((id) =>
    Effect.runPromise(identity.verifyPassphrase({ humanId: id, secret })),
  );
  try {
    await Effect.runPromise(Deferred.await(closed.started));
    await run();
  } finally {
    kdf.open();
    await Effect.runPromise(Deferred.succeed(closed.release, undefined));
    await Promise.all(verifications);
  }
};

describe('recovery-code sets', () => {
  it('returns eight distinct grouped Crockford codes and stores only salted SHA-256 verifiers', async () => {
    await withRecovery(async ({ owner, sessions, query }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'create-set');
      const codes = compactCodes(replaced.codes);
      expect(new Set(codes).size).toBe(8);
      expect(
        codes.every((code) =>
          [...code].every((character) => crockfordAlphabet.includes(character)),
        ),
      ).toBe(true);
      expect(() => replaced.codes[0]?.reveal()).toThrow('recovery code was already revealed');
      const rows = await query(
        'SELECT ordinal, salt, verifier FROM stendar_identity_recovery_codes WHERE set_id = ? ORDER BY ordinal',
        [replaced.set.setId],
      );
      expect(rows).toHaveLength(8);
      for (const [index, row] of rows.entries()) {
        const salt = row.salt;
        const verifier = row.verifier;
        if (!Buffer.isBuffer(salt) || !Buffer.isBuffer(verifier))
          throw new Error('expected verifier blobs');
        expect(Buffer.from(verifier)).toEqual(
          createHash('sha256')
            .update(new Uint8Array(salt))
            .update(codes[index] ?? '', 'utf8')
            .digest(),
        );
      }
      const stored = [
        ...(await query(
          'SELECT id, human_id, created_at FROM stendar_identity_recovery_code_sets',
        )),
        ...(await query(
          'SELECT revoked_authenticator_ids_json, recorded_at FROM stendar_identity_recovery_receipts',
        )),
        ...(await query('SELECT evidence_json FROM stendar_audit_records')),
      ];
      const storedText = stored.flatMap((row) => Object.values(row).map(textOf)).join('\n');
      for (const code of codes) expect(storedText.includes(code)).toBe(false);
    });
  });

  it('redeems one code from an enrollment-committed recovery-code set', async () => {
    await withRecovery(async ({ owner, identity, access, resource }) => {
      const material = generateRecoveryCodeMaterial();
      const setId = recoveryCodeSetId(`rcs_${'ab'.repeat(16)}`);
      expect(new Set(material.codes).size).toBe(8);
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            commitEnrollmentRecoverySet(context, {
              access,
              choice: 'create',
              humanId: enrolledHuman,
              setId,
              createdAt: '2026-09-23T00:00:00.000Z',
              records: material.records,
            });
          }),
        ),
      );
      const first = material.codes[0];
      if (first === undefined) throw new Error('expected an enrollment recovery code');
      const recovered = await Effect.runPromise(
        owner.recoverAuthenticator(
          (
            await recoveryRequest(owner, first, 'enrollment-redeem', {
              credentialVersion: 1,
              revocationVersion: 0,
            })
          ).request,
        ),
      );
      if (recovered.kind === 'rejected') throw new Error(recovered.reason);
      expect(recovered).toMatchObject({
        kind: 'recovered',
        humanId: enrolledHuman,
        setId,
        setVersion: 1,
        remainingCodeCount: 7,
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 7,
      });
      expect(
        await Effect.runPromise(identity.verifyPassphrase({ humanId: enrolledHuman, secret })),
      ).toMatchObject({ kind: 'wrong-secret' });
      expect(
        await Effect.runPromise(
          identity.verifyPassphrase({ humanId: enrolledHuman, secret: replacement }),
        ),
      ).toMatchObject({ kind: 'verified', humanId: enrolledHuman });
    });
  });

  it('replaces the named authenticator with one code, leaves the other codes valid, invalidates sessions, and leaves grants unchanged', async () => {
    await withRecovery(async ({ owner, identity, sessions, query }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'redeem-create');
      const [first, second] = compactCodes(replaced.codes);
      if (first === undefined || second === undefined) throw new Error('expected two codes');
      const { privateKey, session } = await authenticate(sessions);
      const outstanding = await Effect.runPromise(
        sessions.beginAuthentication({
          humanId: enrolledHuman,
          clientPublicKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey),
        }),
      );
      if (outstanding.kind !== 'challenge') throw new Error('expected outstanding challenge');
      const grantsBefore = await query(
        'SELECT id, human_id, permission, scope, created_by_kind, revoked_at FROM stendar_authority_grants',
      );
      const { clientPublicKey, request } = await recoveryRequest(
        owner,
        first.replace(/(.{4})(?=.)/gu, '$1-'),
        'attempt-1',
        {
          credentialVersion: 1,
          revocationVersion: 0,
        },
      );
      const recovered = await Effect.runPromise(owner.recoverAuthenticator(request));
      expect(recovered).toMatchObject({
        kind: 'recovered',
        humanId: enrolledHuman,
        setId: replaced.set.setId,
        setVersion: 1,
        remainingCodeCount: 7,
        namedAuthenticatorId: enrolledHuman,
        revokedAuthenticatorIds: [enrolledHuman],
        credentialVersion: 2,
        revocationVersion: 1,
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 7,
      });
      expect(
        await Effect.runPromise(
          sessions.verifySessionProof({
            proof: proofFor({
              privateKey,
              session,
              methodId: 'identity.session.use',
              payload: emptyPayload,
              requestId: 'after-recovery',
            }),
            payload: emptyPayload,
          }),
        ),
      ).toMatchObject({ kind: 'rejected' });
      expect(
        await Effect.runPromise(
          sessions.completeAuthentication({
            challengeId: outstanding.challengeId,
            passphrase: secret,
            signature: new Uint8Array(64),
          }),
        ),
      ).toMatchObject({ kind: 'rejected' });
      expect(
        await query(
          'SELECT id, human_id, permission, scope, created_by_kind, revoked_at FROM stendar_authority_grants',
        ),
      ).toEqual(grantsBefore);
      expect(
        await Effect.runPromise(identity.verifyPassphrase({ humanId: enrolledHuman, secret })),
      ).toMatchObject({
        kind: 'wrong-secret',
      });
      expect(
        await Effect.runPromise(
          identity.verifyPassphrase({ humanId: enrolledHuman, secret: replacement }),
        ),
      ).toMatchObject({ kind: 'verified', humanId: enrolledHuman });
      const replay = await recoveryRequest(owner, first, 'attempt-replay', {
        credentialVersion: 2,
        revocationVersion: 1,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(replay.request))).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 7,
      });
      const secondRequest = await recoveryRequest(owner, second.toLowerCase(), 'attempt-second', {
        credentialVersion: 2,
        revocationVersion: 1,
      });
      expect(
        await Effect.runPromise(owner.recoverAuthenticator(secondRequest.request)),
      ).toMatchObject({
        kind: 'recovered',
        remainingCodeCount: 6,
      });
      expect(clientPublicKey.byteLength).toBe(32);
    });
  });

  it('lets exactly one of two concurrent redemptions of one code succeed', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'race-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const first = await recoveryRequest(owner, code, 'race-a', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const second = await recoveryRequest(owner, code, 'race-b', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const results = await Promise.all([
        Effect.runPromise(owner.recoverAuthenticator(first.request)),
        Effect.runPromise(owner.recoverAuthenticator(second.request)),
      ]);
      expect(results.filter((result) => result.kind === 'recovered')).toHaveLength(1);
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 7,
      });
    });
  });

  it('rejects completion as revoked after the authenticator versions change under the challenge, without consuming the code or minting a session', async () => {
    await withRecovery(async ({ owner, sessions, execute }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'stale-recovery-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const prepared = await recoveryRequest(owner, code, 'stale-recovery', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const before = await Effect.runPromise(sessions.readEphemeralState());
      await execute(
        'UPDATE stendar_identity_passphrase_authenticators SET credential_version = 2, revocation_version = 1 WHERE human_id = ?',
        [enrolledHuman],
      );
      expect(await Effect.runPromise(owner.recoverAuthenticator(prepared.request))).toEqual({
        kind: 'rejected',
        reason: 'revoked',
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      const after = await Effect.runPromise(sessions.readEphemeralState());
      expect(before).toMatchObject({ kind: 'ephemeral' });
      expect(after).toMatchObject({ kind: 'ephemeral', sessionCount: 0, challengeCount: 0 });
    });
  });

  it('rejects a completion whose proposal differs from the begun challenge without consuming the code', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'binding-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const prepared = await recoveryRequest(owner, code, 'binding-attempt', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const encoded = encodePassphrase('different-passphrase-1');
      if (encoded.kind !== 'encoded') throw new Error('expected encoded passphrase');
      const signature = signBytes(
        authenticatorRecoverySigningBytes({
          challengeId: prepared.request.challengeId,
          challenge: prepared.challenge,
          attemptId: 'binding-attempt',
          humanId: enrolledHuman,
          namedAuthenticatorId: enrolledHuman,
          expectedCredentialVersion: 1,
          expectedRevocationVersion: 0,
          revokedAuthenticatorIds: [enrolledHuman],
          recoveryCodeDigest: authenticatorRecoveryCommitment(code),
          replacementPassphraseDigest: authenticatorRecoveryCommitment(encoded.bytes),
        }),
        prepared.privateKey,
      );
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator({
            ...prepared.request,
            replacementPassphrase: 'different-passphrase-1',
            signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'invalid-signature' });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('invalidates the previous set atomically and rejects a stale invalidation version', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const created = await replaceSet({ owner, sessions }, 0, 'replace-create');
      const [oldCode] = compactCodes(created.replaced.codes);
      if (oldCode === undefined) throw new Error('expected the original code');
      const authenticated = await authenticate(sessions);
      const missing = await Effect.runPromise(
        owner.replaceRecoveryCodeSet({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: enrolledHuman,
          sessionId: authenticated.session.sessionId,
          expectedVersion: 1,
          challengeId: 'hch_00000000000000000000000000000000',
          signature: new Uint8Array(64),
        }),
      );
      expect(missing).toEqual({ kind: 'rejected', reason: 'missing' });
      const challenge = await decisionChallenge({
        sessions,
        privateKey: authenticated.privateKey,
        session: authenticated.session,
        requestId: 'replace-set',
        operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
        materialVersions: { expectedVersion: 1 },
      });
      const replaced = await Effect.runPromise(
        owner.replaceRecoveryCodeSet({
          grant: ownerGrant('human-1', 'fixture.grant'),
          humanId: enrolledHuman,
          sessionId: authenticated.session.sessionId,
          expectedVersion: 1,
          challengeId: challenge.begun.challengeId,
          signature: challenge.signature,
        }),
      );
      if (replaced.kind !== 'replaced') throw new Error('expected replacement');
      const staleAuthenticator = await authenticate(sessions);
      const staleChallenge = await decisionChallenge({
        sessions,
        privateKey: staleAuthenticator.privateKey,
        session: staleAuthenticator.session,
        requestId: 'stale-invalidate',
        operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
        materialVersions: recoveryCodeSetInvalidationMaterial({
          setId: created.replaced.set.setId,
          version: 1,
        }),
      });
      expect(
        await Effect.runPromise(
          owner.invalidateRecoveryCodeSet({
            humanId: enrolledHuman,
            sessionId: staleAuthenticator.session.sessionId,
            setId: created.replaced.set.setId,
            version: 1,
            challengeId: staleChallenge.begun.challengeId,
            signature: staleChallenge.signature,
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'stale-version' });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator(
            (
              await recoveryRequest(owner, oldCode, 'old-code', {
                credentialVersion: 1,
                revocationVersion: 0,
              })
            ).request,
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'wrong-code' });
      const currentAuthenticator = await authenticate(sessions);
      const currentChallenge = await decisionChallenge({
        sessions,
        privateKey: currentAuthenticator.privateKey,
        session: currentAuthenticator.session,
        requestId: 'current-invalidate',
        operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
        materialVersions: recoveryCodeSetInvalidationMaterial({
          setId: replaced.set.setId,
          version: replaced.set.version,
        }),
      });
      expect(
        await Effect.runPromise(
          owner.invalidateRecoveryCodeSet({
            humanId: enrolledHuman,
            sessionId: currentAuthenticator.session.sessionId,
            setId: replaced.set.setId,
            version: replaced.set.version,
            challengeId: currentChallenge.begun.challengeId,
            signature: currentChallenge.signature,
          }),
        ),
      ).toEqual({ kind: 'invalidated', setId: replaced.set.setId, version: replaced.set.version });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 0,
      });
    });
  });

  it('spends a replacement challenge whose request names another version than the one it signed', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'material-replace-create');
      const authenticated = await authenticate(sessions);
      const before = await Effect.runPromise(sessions.readEphemeralState());
      const challenge = await decisionChallenge({
        sessions,
        privateKey: authenticated.privateKey,
        session: authenticated.session,
        requestId: 'material-replace',
        operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
        materialVersions: { expectedVersion: 1 },
      });
      const present = (expectedVersion: number) =>
        Effect.runPromise(
          owner.replaceRecoveryCodeSet({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: enrolledHuman,
            sessionId: authenticated.session.sessionId,
            expectedVersion,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        );
      expect(await present(2)).toEqual({ kind: 'rejected', reason: 'material' });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual(before);
      expect(await present(1)).toEqual({ kind: 'rejected', reason: 'consumed' });
    });
  });

  it('spends an invalidation challenge whose request names another set version than the one it signed', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const created = await replaceSet({ owner, sessions }, 0, 'material-invalidate-create');
      const authenticated = await authenticate(sessions);
      const before = await Effect.runPromise(sessions.readEphemeralState());
      const challenge = await decisionChallenge({
        sessions,
        privateKey: authenticated.privateKey,
        session: authenticated.session,
        requestId: 'material-invalidate',
        operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
        materialVersions: recoveryCodeSetInvalidationMaterial({
          setId: created.replaced.set.setId,
          version: 1,
        }),
      });
      const present = (version: number) =>
        Effect.runPromise(
          owner.invalidateRecoveryCodeSet({
            humanId: enrolledHuman,
            sessionId: authenticated.session.sessionId,
            setId: created.replaced.set.setId,
            version,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        );
      expect(await present(2)).toEqual({ kind: 'rejected', reason: 'material' });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual(before);
      expect(await present(1)).toEqual({ kind: 'rejected', reason: 'consumed' });
    });
  });

  it('refuses a recovery completion that signs other authenticator versions than the recovery began with as an unproven request that holds the challenge', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'material-recovery-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const before = await Effect.runPromise(sessions.readEphemeralState());
      if (before.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      const prepared = await recoveryRequest(owner, code, 'material-recovery', {
        credentialVersion: 2,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(prepared.request))).toEqual({
        kind: 'rejected',
        reason: 'client-key',
      });
      expect(await Effect.runPromise(sessions.readEphemeralState())).toEqual({
        ...before,
        challengeCount: before.challengeCount + 1,
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('wrong-code completion consumes the bound recovery challenge', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'consume-create');
      const before = await Effect.runPromise(sessions.readEphemeralState());
      if (before.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      const attempt = await recoveryRequest(owner, '0'.repeat(20), 'consume-wrong', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const afterBegin = await Effect.runPromise(sessions.readEphemeralState());
      if (afterBegin.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      expect(afterBegin.challengeCount).toBe(before.challengeCount + 1);
      expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
      const after = await Effect.runPromise(sessions.readEphemeralState());
      if (after.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      expect(after.challengeCount).toBe(before.challengeCount);
    });
  });

  it('lets another recovery begin after the per-human bound-challenge cap of wrong-code completions', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'cap-create');
      for (let index = 0; index < maximumOutstandingChallengesPerHuman; index += 1) {
        const attempt = await recoveryRequest(owner, '0'.repeat(20), `cap-wrong-${index}`, {
          credentialVersion: 1,
          revocationVersion: 0,
        });
        expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
          kind: 'rejected',
          reason: 'wrong-code',
        });
      }
      const next = await recoveryRequest(owner, '0'.repeat(20), 'cap-next', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(next.request))).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
    });
  });

  it('admission-limited completion consumes the bound recovery challenge', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'limited-consume-create');
      for (let index = 0; index < recoveryAdmissionLimit; index += 1) {
        const attempt = await recoveryRequest(owner, '0'.repeat(20), `limited-fill-${index}`, {
          credentialVersion: 1,
          revocationVersion: 0,
        });
        expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
          kind: 'rejected',
          reason: 'wrong-code',
        });
      }
      const before = await Effect.runPromise(sessions.readEphemeralState());
      if (before.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      const limited = await recoveryRequest(owner, '0'.repeat(20), 'limited-consume', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const afterBegin = await Effect.runPromise(sessions.readEphemeralState());
      if (afterBegin.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      expect(afterBegin.challengeCount).toBe(before.challengeCount + 1);
      expect(await Effect.runPromise(owner.recoverAuthenticator(limited.request))).toEqual({
        kind: 'admission-limited',
      });
      const after = await Effect.runPromise(sessions.readEphemeralState());
      if (after.kind !== 'ephemeral') throw new Error('expected ephemeral session state');
      expect(after.challengeCount).toBe(before.challengeCount);
      expect(await Effect.runPromise(owner.recoverAuthenticator(limited.request))).toEqual({
        kind: 'rejected',
        reason: 'consumed',
      });
      const next = await recoveryRequest(owner, '0'.repeat(20), 'limited-next', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(next.request))).toEqual({
        kind: 'admission-limited',
      });
    });
  });

  it.each(['clock_uncertain', 'absent'] as const)(
    'refuses a recovery code while the stored clock status is %s, and accepts it afterwards',
    async (status) => {
      await withRecovery(async ({ owner, sessions, setClock }) => {
        const { replaced } = await replaceSet({ owner, sessions }, 0, 'clock-create');
        const [code] = compactCodes(replaced.codes);
        if (code === undefined) throw new Error('expected a code');
        const versions = { credentialVersion: 1, revocationVersion: 0 };
        const refused = await recoveryRequest(owner, code, 'clock-refused', versions);
        setClock(start, status);
        expect(await Effect.runPromise(owner.recoverAuthenticator(refused.request))).toEqual({
          kind: 'rejected',
          reason: 'clock-uncertain',
        });
        setClock(start);
        const accepted = await recoveryRequest(owner, code, 'clock-accepted', versions);
        expect(await Effect.runPromise(owner.recoverAuthenticator(accepted.request))).toMatchObject(
          { kind: 'recovered', remainingCodeCount: 7 },
        );
      });
    },
  );

  it('judges the clock by one checkpoint when the clock settles during a recovery', async () => {
    await withRecovery(async ({ owner, sessions, settleAfterNextCheckpointReading }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'settling-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const versions = { credentialVersion: 1, revocationVersion: 0 };
      const refused = await recoveryRequest(owner, code, 'settling-refused', versions);
      settleAfterNextCheckpointReading();
      expect(await Effect.runPromise(owner.recoverAuthenticator(refused.request))).toEqual({
        kind: 'rejected',
        reason: 'clock-uncertain',
      });
      const accepted = await recoveryRequest(owner, code, 'settling-accepted', versions);
      expect(await Effect.runPromise(owner.recoverAuthenticator(accepted.request))).toMatchObject({
        kind: 'recovered',
        remainingCodeCount: 7,
      });
    });
  });

  it('stamps the receipt and the audit record with the time at which a recovery settled, after the new passphrase was derived', async () => {
    let whileDeriving = (): void => undefined;
    await withRecovery(
      async ({ owner, sessions, setClock, query }) => {
        const { replaced } = await replaceSet({ owner, sessions }, 0, 'settled-create');
        const [code] = compactCodes(replaced.codes);
        if (code === undefined) throw new Error('expected a code');
        const versions = { credentialVersion: 1, revocationVersion: 0 };
        const { request } = await recoveryRequest(owner, code, 'settled-later', versions);
        whileDeriving = () => {
          setClock(start + 7_000);
        };

        const recovered = await Effect.runPromise(owner.recoverAuthenticator(request));

        const settledAt = new Date(start + 7_000).toISOString();
        expect(recovered).toMatchObject({ kind: 'recovered', recordedAt: settledAt });
        expect(
          await query('SELECT recorded_at FROM stendar_audit_records WHERE event_type = ?', [
            'identity.authenticator.recovered',
          ]),
        ).toEqual([{ recorded_at: settledAt }]);
        expect(await query('SELECT recorded_at FROM stendar_identity_recovery_receipts')).toEqual([
          { recorded_at: settledAt },
        ]);
      },
      {
        derive: ({ normalizedSecret, salt }) =>
          Effect.sync(() => {
            whileDeriving();
            return hashVerifier(normalizedSecret, salt);
          }),
      },
    );
  });

  it('limits the eleventh redemption attempt in a rolling hour', async () => {
    await withRecovery(async ({ owner, sessions, setClock }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'limit-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      for (let index = 0; index < recoveryAdmissionLimit; index += 1) {
        const attempt = await recoveryRequest(owner, '0'.repeat(20), `wrong-${index}`, {
          credentialVersion: 1,
          revocationVersion: 0,
        });
        expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
          kind: 'rejected',
          reason: 'wrong-code',
        });
      }
      const limited = await recoveryRequest(owner, code, 'limited-valid', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(limited.request))).toEqual({
        kind: 'admission-limited',
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      setClock(start - 30 * 60_000);
      const rolledBack = await recoveryRequest(owner, code, 'rolled-back', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(rolledBack.request))).toEqual({
        kind: 'admission-limited',
      });
      setClock(start + recoveryAdmissionWindowMilliseconds + 1);
      const opened = await recoveryRequest(owner, code, 'window-open', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(opened.request))).toMatchObject({
        kind: 'recovered',
        remainingCodeCount: 7,
      });
    });
  });

  it('keeps recovery admission independent of passphrase cooldown', async () => {
    await withRecovery(async ({ owner, identity, sessions, execute, query }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'cooldown-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const notBefore = start + 60_000;
      await execute(
        'UPDATE stendar_identity_authentication_throttle SET failed_attempt_count = 5, not_before_milliseconds = ?, admission_version = 3, admitted_version = NULL, admitted_epoch = NULL WHERE human_id = ?',
        [notBefore, enrolledHuman],
      );
      expect(
        await Effect.runPromise(identity.verifyPassphrase({ humanId: enrolledHuman, secret })),
      ).toEqual({
        kind: 'cooldown',
        notBefore,
      });
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator(
            (
              await recoveryRequest(owner, code, 'during-cooldown', {
                credentialVersion: 1,
                revocationVersion: 0,
              })
            ).request,
          ),
        ),
      ).toMatchObject({ kind: 'recovered', remainingCodeCount: 7 });
      expect(
        await query(
          'SELECT failed_attempt_count, not_before_milliseconds FROM stendar_identity_authentication_throttle',
        ),
      ).toEqual([{ failed_attempt_count: 5, not_before_milliseconds: notBefore }]);
    });
  });

  it('returns the committed non-secret recovery result from a client-bound receipt without consuming another code', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'receipt-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const { privateKey, clientPublicKey, challenge, request } = await recoveryRequest(
        owner,
        code,
        'receipt-attempt',
        {
          credentialVersion: 1,
          revocationVersion: 0,
        },
      );
      const recovered = await Effect.runPromise(owner.recoverAuthenticator(request));
      if (recovered.kind !== 'recovered') throw new Error('expected recovery');
      const readReceipt = () =>
        Effect.runPromise(
          owner.readRecoveryReceipt({
            humanId: enrolledHuman,
            attemptId: 'receipt-attempt',
            clientPublicKey,
            signature: signBytes(
              recoveryReceiptSigningBytes({ attemptId: 'receipt-attempt', humanId: enrolledHuman }),
              privateKey,
            ),
          }),
        );
      const receipt = await readReceipt();
      expect(receipt).toEqual({ ...recovered, kind: 'receipt' });
      expect(await Effect.runPromise(owner.recoverAuthenticator(request))).toEqual(recovered);
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator({
            ...request,
            replacementPassphrase: 'different-passphrase-1',
            signature: signBytes(
              authenticatorRecoverySigningBytes({
                challengeId: request.challengeId,
                challenge,
                attemptId: 'receipt-attempt',
                humanId: enrolledHuman,
                namedAuthenticatorId: enrolledHuman,
                expectedCredentialVersion: 1,
                expectedRevocationVersion: 0,
                revokedAuthenticatorIds: [enrolledHuman],
                recoveryCodeDigest: authenticatorRecoveryCommitment(code),
                replacementPassphraseDigest: authenticatorRecoveryCommitment(
                  new TextEncoder().encode('different-passphrase-1'),
                ),
              }),
              privateKey,
            ),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'invalid-signature' });
      expect(JSON.stringify(receipt).includes(code)).toBe(false);
      expect(await readReceipt()).toEqual(receipt);
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 7,
      });
      const stranger = generateKeyPairSync('ed25519');
      expect(
        await Effect.runPromise(
          owner.readRecoveryReceipt({
            humanId: enrolledHuman,
            attemptId: 'receipt-attempt',
            clientPublicKey: rawPublicKey(stranger.publicKey),
            signature: signBytes(
              recoveryReceiptSigningBytes({ attemptId: 'receipt-attempt', humanId: enrolledHuman }),
              stranger.privateKey,
            ),
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'client-key' });
    });
  });

  it('recovers to a nonempty replacement passphrase however short it is', async () => {
    await withRecovery(async ({ owner, sessions, identity }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'short-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const { request } = await recoveryRequest(
        owner,
        code,
        'short-attempt',
        { credentialVersion: 1, revocationVersion: 0 },
        { passphrase: shortReplacement },
      );

      expect(await Effect.runPromise(owner.recoverAuthenticator(request))).toMatchObject({
        kind: 'recovered',
      });
      expect(
        await Effect.runPromise(
          identity.verifyPassphrase({ humanId: enrolledHuman, secret: shortReplacement }),
        ),
      ).toMatchObject({ kind: 'verified', humanId: enrolledHuman });
    });
  });

  it('rolls back the recovery, keeping the code and the old passphrase, when its audit append fails', async () => {
    await withRecovery(async ({ owner, sessions, identity, audit, failAudit }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'rollback-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const { request } = await recoveryRequest(owner, code, 'rollback-attempt', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      const before = await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 50 }));
      failAudit.current = true;

      await expect(Effect.runPromise(owner.recoverAuthenticator(request))).rejects.toMatchObject({
        _tag: 'StorageTransactionError',
      });
      expect(await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 50 }))).toEqual(
        before,
      );
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      expect(
        await Effect.runPromise(identity.verifyPassphrase({ humanId: enrolledHuman, secret })),
      ).toMatchObject({ kind: 'verified', humanId: enrolledHuman });
    });
  });

  it('rejects a revocation set naming another authenticator without consuming a code', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'revocation-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator(
            malformedRecoveryRequest(code, 'other-authenticator', [enrolledHuman, 'human-2']),
          ),
        ),
      ).toEqual({ kind: 'rejected', reason: 'revocation-set' });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('rejects a recovery whose passphrase does not match the signed commitment', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'commitment-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      const { request } = await recoveryRequest(owner, code, 'swapped-passphrase', {
        credentialVersion: 1,
        revocationVersion: 0,
      });
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator({
            ...request,
            replacementPassphrase: 'different-passphrase-1',
          }),
        ),
      ).toEqual({ kind: 'rejected', reason: 'invalid-signature' });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('rejects a non-Crockford recovery code without consuming a code', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'malformed-create');
      expect(
        await Effect.runPromise(
          owner.recoverAuthenticator(malformedRecoveryRequest('I'.repeat(20), 'malformed-code')),
        ),
      ).toEqual({ kind: 'rejected', reason: 'malformed' });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('rolls back a replacement when audit append fails', async () => {
    await withRecovery(async ({ owner, sessions, failAudit }) => {
      const created = await replaceSet({ owner, sessions }, 0, 'audit-create');
      failAudit.current = true;
      const authenticated = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey: authenticated.privateKey,
        session: authenticated.session,
        requestId: 'audit-replace',
        operation: RECOVERY_CODE_SET_REPLACE_OPERATION,
        materialVersions: { expectedVersion: 1 },
      });
      await expect(
        Effect.runPromise(
          owner.replaceRecoveryCodeSet({
            grant: ownerGrant('human-1', 'fixture.grant'),
            humanId: enrolledHuman,
            sessionId: authenticated.session.sessionId,
            expectedVersion: 1,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).rejects.toMatchObject({
        _tag: 'StorageTransactionError',
        cause: { message: 'audit append failed' },
      });
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      expect(created.replaced.set.version).toBe(1);
    });
  });

  it('keeps a committed recovery-code set after the database is released and reopened', async () => {
    const databasePath = await withRecovery(async ({ databasePath: path, owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'release-create');
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
      return path;
    });
    const remaining = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
          if (resource.kind !== 'healthy') throw new Error('expected healthy database');
          const count = yield* resource.read((context) =>
            Effect.sync(
              () =>
                resource
                  .readTransaction(context)
                  .queryRows(
                    'SELECT COUNT(*) AS count FROM stendar_identity_recovery_codes AS codes JOIN stendar_identity_recovery_code_sets AS sets ON sets.id = codes.set_id WHERE sets.invalidated = 0 AND codes.consumed = 0',
                  )[0]?.count,
            ),
          );
          const sets = yield* resource.read((context) =>
            Effect.sync(() =>
              resource
                .readTransaction(context)
                .queryRows('SELECT version, invalidated FROM stendar_identity_recovery_code_sets'),
            ),
          );
          return { count, sets };
        }),
      ),
    );
    expect(remaining).toEqual({ count: 8, sets: [{ version: 1, invalidated: 0 }] });
  });

  it('discards an uncommitted recovery-code replacement when the writing process is killed', async () => {
    const databasePath = await withRecovery(async ({ databasePath: path, owner, sessions }) => {
      await replaceSet({ owner, sessions }, 0, 'kill-create');
      return path;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        new URL('./identity-recovery-crash-child.ts', import.meta.url).pathname,
        databasePath,
      ],
      { cwd: new URL('.', import.meta.url).pathname, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    await waitForOutput(child, 'held');
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
    });
    const sets = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 2_000 });
          if (resource.kind !== 'healthy') throw new Error('expected healthy database');
          return yield* resource.read((context) =>
            Effect.sync(() =>
              resource
                .readTransaction(context)
                .queryRows(
                  'SELECT version, invalidated FROM stendar_identity_recovery_code_sets ORDER BY version',
                ),
            ),
          );
        }),
      ),
    );
    expect(sets).toEqual([{ version: 1, invalidated: 0 }]);
  });

  it('issues the next set version after the active set is invalidated', async () => {
    await withRecovery(async ({ owner, sessions }) => {
      const created = await replaceSet({ owner, sessions }, 0, 'reissue-create');
      const authenticated = await authenticate(sessions);
      const challenge = await decisionChallenge({
        sessions,
        privateKey: authenticated.privateKey,
        session: authenticated.session,
        requestId: 'reissue-invalidate',
        operation: RECOVERY_CODE_SET_INVALIDATE_OPERATION,
        materialVersions: recoveryCodeSetInvalidationMaterial({
          setId: created.replaced.set.setId,
          version: created.replaced.set.version,
        }),
      });
      expect(
        await Effect.runPromise(
          owner.invalidateRecoveryCodeSet({
            humanId: enrolledHuman,
            sessionId: authenticated.session.sessionId,
            setId: created.replaced.set.setId,
            version: created.replaced.set.version,
            challengeId: challenge.begun.challengeId,
            signature: challenge.signature,
          }),
        ),
      ).toEqual({ kind: 'invalidated', setId: created.replaced.set.setId, version: 1 });
      const reissued = await replaceSet({ owner, sessions }, 0, 'reissue-next');
      expect(reissued.replaced.set.version).toBe(2);
      expect(await Effect.runPromise(owner.readRemainingRecoveryCodes(enrolledHuman))).toEqual({
        kind: 'remaining',
        count: 8,
      });
    });
  });

  it('never runs more than one recovery derivation at a time across ten concurrent attempts', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const secondHuman = humanId('human-2');
    await withRecovery(
      async ({ owner, sessions, resource, access }) => {
        await replaceSet({ owner, sessions }, 0, 'burst-create');
        await enrollAdditionalHumans({ resource, access, derivation: hashDerivation }, [
          secondHuman,
        ]);
        inFlight = 0;
        maxInFlight = 0;
        const prepared = await Promise.all(
          Array.from({ length: 10 }, (_, index) =>
            recoveryRequest(
              owner,
              '0'.repeat(20),
              `burst-${index}`,
              { credentialVersion: 1, revocationVersion: 0 },
              { human: index % 2 === 0 ? enrolledHuman : secondHuman },
            ),
          ),
        );
        await Promise.all(
          prepared.map((attempt) => Effect.runPromise(owner.recoverAuthenticator(attempt.request))),
        );
        expect(maxInFlight).toBe(1);
      },
      {
        derive: ({ normalizedSecret, salt }) =>
          Effect.promise(async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => {
              setTimeout(resolve, 25);
            });
            inFlight -= 1;
            return hashVerifier(normalizedSecret, salt);
          }),
      },
    );
  });
});

describe('authenticator recovery under runtime-wide KDF admission', () => {
  const versions = { credentialVersion: 1, revocationVersion: 0 };
  const fillRecoveryAttemptsWithWrongCodes = async (
    owner: ReturnType<typeof createRecoveryCodeOwner>,
    prefix: string,
    count: number,
  ) => {
    for (let index = 0; index < count; index += 1) {
      const attempt = await recoveryRequest(
        owner,
        '0'.repeat(20),
        `${prefix}-fill-${index}`,
        versions,
      );
      expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
    }
  };

  it('returns admission-limited without deriving while one verification runs and eight wait, and leaves the attempt uncounted', async () => {
    const kdf = verificationGatedDerivation();
    await withRecovery(async ({ owner, sessions, identity, resource, access }) => {
      await replaceSet({ owner, sessions }, 0, 'kdf-full-create');
      await enrollAdditionalHumans(
        { resource, access, derivation: kdf.derivation },
        waitingVerificationHumans,
      );
      await fillRecoveryAttemptsWithWrongCodes(owner, 'kdf-full', recoveryAdmissionLimit - 1);
      const limited = await recoveryRequest(owner, '0'.repeat(20), 'kdf-full-limited', versions);
      await whileDerivationAdmissionIsFull(identity, kdf, async () => {
        const callsBefore = kdf.calls();
        expect(await Effect.runPromise(owner.recoverAuthenticator(limited.request))).toEqual({
          kind: 'admission-limited',
        });
        expect(kdf.calls()).toBe(callsBefore);
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(limited.request))).toEqual({
        kind: 'rejected',
        reason: 'wrong-code',
      });
      const eleventh = await recoveryRequest(owner, '0'.repeat(20), 'kdf-full-eleventh', versions);
      expect(await Effect.runPromise(owner.recoverAuthenticator(eleventh.request))).toEqual({
        kind: 'admission-limited',
      });
    }, kdf.derivation);
  });

  it('keeps the attempt counted and reports the storage failure when releasing it fails', async () => {
    const kdf = verificationGatedDerivation();
    await withRecovery(async ({ owner, sessions, identity, resource, access, execute }) => {
      await replaceSet({ owner, sessions }, 0, 'kdf-release-create');
      await enrollAdditionalHumans(
        { resource, access, derivation: kdf.derivation },
        waitingVerificationHumans,
      );
      await fillRecoveryAttemptsWithWrongCodes(owner, 'kdf-release', recoveryAdmissionLimit - 1);
      const limited = await recoveryRequest(owner, '0'.repeat(20), 'kdf-release-limited', versions);
      await execute(
        "CREATE TRIGGER fail_recovery_attempt_release BEFORE DELETE ON stendar_identity_recovery_admission BEGIN SELECT RAISE(ABORT, 'recovery attempt release failed'); END",
      );
      await whileDerivationAdmissionIsFull(identity, kdf, async () => {
        const callsBefore = kdf.calls();
        const failure = await Effect.runPromise(
          Effect.flip(owner.recoverAuthenticator(limited.request)),
        );
        expect(failure).toBeInstanceOf(StorageTransactionError);
        expect(kdf.calls()).toBe(callsBefore);
      });
      await execute('DROP TRIGGER fail_recovery_attempt_release');
      const next = await recoveryRequest(owner, '0'.repeat(20), 'kdf-release-next', versions);
      expect(await Effect.runPromise(owner.recoverAuthenticator(next.request))).toEqual({
        kind: 'admission-limited',
      });
    }, kdf.derivation);
  });

  it('returns admission-limited without deriving when a recovered attempt is replayed while admission is full', async () => {
    const kdf = verificationGatedDerivation();
    await withRecovery(async ({ owner, sessions, identity, resource, access }) => {
      const { replaced } = await replaceSet({ owner, sessions }, 0, 'kdf-replay-create');
      const [code] = compactCodes(replaced.codes);
      if (code === undefined) throw new Error('expected a code');
      await enrollAdditionalHumans(
        { resource, access, derivation: kdf.derivation },
        waitingVerificationHumans,
      );
      const attempt = await recoveryRequest(owner, code, 'kdf-replay', versions);
      const recovered = await Effect.runPromise(owner.recoverAuthenticator(attempt.request));
      expect(recovered.kind).toBe('recovered');
      await whileDerivationAdmissionIsFull(identity, kdf, async () => {
        const callsBefore = kdf.calls();
        expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual({
          kind: 'admission-limited',
        });
        expect(kdf.calls()).toBe(callsBefore);
      });
      expect(await Effect.runPromise(owner.recoverAuthenticator(attempt.request))).toEqual(
        recovered,
      );
    }, kdf.derivation);
  });

  it('keeps the KDF slot until a cancelled recovery derivation completes', async () => {
    const recoveryStarted = Deferred.makeUnsafe<void>();
    const releaseRecovery = Deferred.makeUnsafe<void>();
    const replacementBytes = encodePassphrase(replacement);
    if (replacementBytes.kind !== 'encoded') throw new Error('expected an encoded replacement');
    let blockRecovery = false;
    let completedRecoveryDerivations = 0;
    let verificationDerivations = 0;
    await withRecovery(
      async ({ owner, sessions, identity }) => {
        await replaceSet({ owner, sessions }, 0, 'kdf-cancel-create');
        const attempt = await recoveryRequest(owner, '0'.repeat(20), 'kdf-cancel', versions);
        blockRecovery = true;
        verificationDerivations = 0;
        await Effect.runPromise(
          Effect.gen(function* () {
            const recovering = yield* Effect.forkChild(owner.recoverAuthenticator(attempt.request));
            yield* Deferred.await(recoveryStarted);
            yield* Fiber.interrupt(recovering);
            const verifying = yield* Effect.forkChild(
              identity.verifyPassphrase({ humanId: enrolledHuman, secret }),
            );
            yield* Effect.sleep('20 millis');
            expect(verificationDerivations).toBe(0);
            yield* Deferred.succeed(releaseRecovery, undefined);
            expect(yield* Fiber.join(verifying)).toEqual({
              kind: 'verified',
              humanId: enrolledHuman,
            });
            expect(completedRecoveryDerivations).toBe(1);
            expect(verificationDerivations).toBe(1);
          }),
        );
      },
      {
        derive: ({ normalizedSecret, salt }) =>
          Effect.gen(function* () {
            if (Buffer.from(normalizedSecret).equals(Buffer.from(replacementBytes.bytes))) {
              if (blockRecovery) {
                yield* Deferred.succeed(recoveryStarted, undefined);
                yield* Deferred.await(releaseRecovery);
                completedRecoveryDerivations += 1;
              }
            } else {
              verificationDerivations += 1;
            }
            return hashVerifier(normalizedSecret, salt);
          }),
      },
    );
  });
});
