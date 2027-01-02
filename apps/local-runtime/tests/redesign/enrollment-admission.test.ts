import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { createAuthorityOwner } from '@stendar/control/authority/assembly';
import { AUTHORITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/assembly';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import { completeFirstEnrollment } from '@stendar/control/coordination/enrollment-commit';
import { makeGovernanceAcknowledgmentRecords } from '@stendar/control/governance/assembly';
import { GOVERNANCE_PERSISTENCE_DEFINITIONS } from '@stendar/control/governance/assembly';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import { OWNER_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/owner/assembly';
import {
  ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS,
  enrollmentCompletionPayloadDigest,
  enrollmentCompletionSigningBytes,
  enrollmentReceiptSigningBytes,
  enrollmentCancelSigningBytes,
  enrollmentAttemptId,
  createEnrollmentService,
  ENROLLMENT_PERSISTENCE_DEFINITIONS,
  type EnrollmentRecoveryChoice,
  type EnrollmentRouteChoice,
} from '@stendar/control/identity/enrollment/assembly';
import { encodePassphrase, humanId } from '@stendar/control/identity';
import { commitEnrollmentHuman } from '@stendar/control/identity/assembly';
import { RECOVERY_CODE_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/recovery/assembly';
import { acquireHumanSessions } from '@stendar/control/identity/sessions/assembly';
import {
  acquireAuthenticationAdmissionController,
  type AuthenticationAdmissionController,
} from '@stendar/control/identity/throttle/assembly';
import {
  commitAdmissionEpoch,
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  makeLifecyclePersistence,
  markInstallationIdentityGenerationPublished,
  readTrustedClockCheckpoint,
  stageInstallationIdentityGeneration,
} from '@stendar/control/lifecycle/assembly';
import {
  applyMigrationSequence,
  defineMigrationSequence,
  installationId,
  installationIdentityStagingId,
  type MigrationDefinition,
} from '@stendar/control/lifecycle';
import {
  monotonicEpoch,
  PASSPHRASE_SCRYPT_PROFILE_ID,
  StorageTransactionError,
  type PassphraseDerivationResource,
  type TransactionContext,
  type TrustedClockResource,
  type StoredRow,
  type StoredRows,
} from '@stendar/control/resources';
import { createClientProtocolAuthorizationHeader } from '@stendar/client-protocol';
import { createClientProtocolClient } from '@stendar/client-wire';
import { startTlsLocalIpcTestListener } from '../fixtures/redesign/tls-local-ipc-listener.js';
import { fixturePrincipal } from '../fixtures/redesign/client-protocol-fixture.js';
import {
  admitOnceClockStabilizes,
  serveInheritedEnrollmentAdmission,
  type EnrollmentAdmissionDecision,
} from '../../src/adapters/enrollment-admission.js';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import { matching } from '../../../../tests/matchers.js';
import { columnsOf, valueOf } from '../../../../control/tests/support/stored-columns.js';

const directories: string[] = [];
const secret = 'correct horse battery enrollment';
const shortSecret = 'too-short';

interface ClientKey {
  readonly publicKey: Uint8Array;
  readonly privateKey: KeyObject;
}

const clientKey = (): ClientKey => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { publicKey: new Uint8Array(der.subarray(der.byteLength - 32)), privateKey };
};

const signatureFor = (key: ClientKey, message: Uint8Array): Uint8Array =>
  new Uint8Array(sign(null, Buffer.from(message), key.privateKey));

const completionSignature = (
  key: ClientKey,
  attemptId: string,
  passphrase: string,
  routeChoice: EnrollmentRouteChoice,
  recoveryCodeChoice: EnrollmentRecoveryChoice,
): Uint8Array => {
  const encoded = encodePassphrase(passphrase);
  if (encoded.kind !== 'encoded') throw new Error('test passphrase did not encode');
  return signatureFor(
    key,
    enrollmentCompletionSigningBytes({
      attemptId,
      payloadDigest: enrollmentCompletionPayloadDigest({
        attemptId,
        normalizedPassphrase: encoded.bytes,
        routeChoice,
        recoveryCodeChoice,
      }),
    }),
  );
};

const admissionFrame = (publicKey: Uint8Array, extra?: Record<string, unknown>): string =>
  `${JSON.stringify({
    version: 'enrollment-admission.v1',
    clientPublicKey: Buffer.from(publicKey).toString('base64'),
    ...extra,
  })}\n`;

const persistenceDefinitions = [
  ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
  ...IDENTITY_PERSISTENCE_DEFINITIONS,
  ...ENROLLMENT_PERSISTENCE_DEFINITIONS,
  ...RECOVERY_CODE_PERSISTENCE_DEFINITIONS,
  ...AUTHORITY_PERSISTENCE_DEFINITIONS,
  ...GOVERNANCE_PERSISTENCE_DEFINITIONS,
  ...AUDIT_PERSISTENCE_DEFINITIONS,
  ...OWNER_PERSISTENCE_DEFINITIONS,
];

const withEnrollment = async <A>(
  run: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly service: ReturnType<typeof createEnrollmentService>;
    readonly access: {
      readonly queryRows: (
        context: Parameters<SqliteProductDatabaseResource['readTransaction']>[0],
        sql: string,
        parameters?: readonly unknown[],
      ) => StoredRows;
      readonly execute: (
        context: Parameters<SqliteProductDatabaseResource['writeTransaction']>[0],
        sql: string,
        parameters?: readonly unknown[],
      ) => void;
      readonly queryValue: (
        context: Parameters<SqliteProductDatabaseResource['writeTransaction']>[0],
        sql: string,
        parameters?: readonly unknown[],
      ) => StoredRow;
    };
    readonly derivation: PassphraseDerivationResource;
    readonly admission: AuthenticationAdmissionController;
    readonly derivationCalls: () => number;
    readonly setClock: (
      milliseconds: number,
      status?: 'trusted' | 'clock_uncertain' | 'missing',
    ) => void;
    readonly advance: (milliseconds: number) => void;
    readonly clock: TrustedClockResource;
    readonly directory: string;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-enrollment-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  let calls = 0;
  let wallClockMilliseconds = Date.UTC(2026, 8, 24);
  let monotonicMilliseconds = wallClockMilliseconds;
  let clockStatus: 'trusted' | 'clock_uncertain' | 'missing' = 'trusted';
  const epoch = monotonicEpoch('enrollment-test-epoch');
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(epoch),
    monotonicNow: () => Effect.succeed(monotonicMilliseconds),
    wallClockNow: () => Effect.succeed(wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () =>
      clockStatus === 'missing'
        ? Effect.succeed(null)
        : Effect.succeed({
            wallClockMilliseconds,
            monotonicMilliseconds,
            monotonicEpoch: epoch,
            status: clockStatus,
            lastTrustedWallClockMilliseconds: wallClockMilliseconds,
          }),
  };
  const derivation: PassphraseDerivationResource = {
    derive: ({ normalizedSecret, salt }) => {
      calls += 1;
      return Effect.succeed({
        kind: 'derived' as const,
        verifier: new Uint8Array(
          createHash('sha256').update(normalizedSecret).update(salt).digest(),
        ),
      });
    },
  };
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 5_000 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 5_000 });
        if (opened.kind !== 'healthy') throw new Error('expected healthy database');
        const resource = opened;
        const admission = yield* acquireAuthenticationAdmissionController();
        const access = {
          queryRows: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).execute(sql, parameters),
          queryValue: (context: TransactionContext, sql: string, parameters?: readonly unknown[]) =>
            resource.writeTransaction(context).queryValue(sql, parameters),
        };
        const sequence = defineMigrationSequence(
          persistenceDefinitions.map(
            (definition, index): MigrationDefinition => ({
              kind: 'transactional',
              id: `enrollment-harness-${String(index + 1)}`,
              compatibilityClass: 'backward_compatible',
              semantics: 'enrollment-harness-v1',
              definition: { createStatement: definition.createStatement },
              apply: (context) =>
                Effect.try({
                  try: () => {
                    resource.writeTransaction(context).execute(definition.createStatement);
                  },
                  catch: (cause) =>
                    new StorageTransactionError({ kind: 'operation-failed', cause }),
                }),
            }),
          ),
        );
        yield* applyMigrationSequence({
          resource,
          persistence: makeLifecyclePersistence({
            read: resource.read,
            access: {
              queryValue: (context, sql, parameters) =>
                resource.readTransaction(context).queryValue(sql, parameters),
              queryRows: (context, sql, parameters) =>
                resource.readTransaction(context).queryRows(sql, parameters),
              execute: (context, sql, parameters) =>
                resource.writeTransaction(context).execute(sql, parameters),
            },
          }),
          sequence,
          authorization: {
            rules: [null, ...sequence.heads].map((sourceHead, index) => ({
              sourceHead,
              targetHeads: sequence.heads.slice(index),
              compatibilityClasses: ['backward_compatible'],
              semantics: sequence.units.slice(index).map((unit) => unit.semantics),
            })),
          },
        });
        yield* resource.write((context) =>
          Effect.sync(() => {
            commitAdmissionEpoch(context, {
              access,
              instanceId: 'enrollment-baseline',
              recordedAt: '2026-09-24T00:00:00.000Z',
            });
            stageInstallationIdentityGeneration(context, {
              access,
              generation: {
                generation: 1,
                installationId: installationId('installation-enrollment'),
                stagingId: installationIdentityStagingId('staging-enrollment'),
                certificatePem: 'certificate',
                publicKeyFingerprint: 'fingerprint',
                notBefore: '2026-09-24T00:00:00.000Z',
                notAfter: '2027-09-24T00:00:00.000Z',
                state: 'staged',
              },
            });
            markInstallationIdentityGenerationPublished(context, { access, generation: 1 });
          }),
        );
        const service = createEnrollmentService({
          resource,
          access,
          derivation,
          clock,
          admission,
        });
        return yield* Effect.promise(() =>
          run({
            resource,
            service,
            access,
            derivation,
            admission,
            derivationCalls: () => calls,
            clock,
            directory,
            setClock: (milliseconds, status = 'trusted') => {
              wallClockMilliseconds = milliseconds;
              monotonicMilliseconds = milliseconds;
              clockStatus = status;
            },
            advance: (milliseconds) => {
              wallClockMilliseconds += milliseconds;
              monotonicMilliseconds += milliseconds;
            },
          }),
        );
      }),
    ),
  );
};

const countRows = async (resource: SqliteProductDatabaseResource, sql: string): Promise<number> =>
  Effect.runPromise(
    resource.read((context) =>
      Effect.sync(() =>
        Number(columnsOf(resource.readTransaction(context).queryRows(sql))[0]?.count),
      ),
    ),
  );

type EnrollmentHarness = Parameters<Parameters<typeof withEnrollment>[0]>[0];

const acknowledgmentRecords = (harness: EnrollmentHarness) => {
  const persistence = makeAuditPersistence({ resource: harness.resource, access: harness.access });
  return makeGovernanceAcknowledgmentRecords({
    resource: harness.resource,
    access: harness.access,
    appendAudit: (context, record) => appendAuditRecord(context, { persistence, record }),
  });
};

const complete = (
  input: EnrollmentHarness,
  key: ClientKey,
  attemptId: string,
  routeChoice: EnrollmentRouteChoice,
  recoveryCodeChoice: EnrollmentRecoveryChoice,
  passphrase = secret,
) =>
  Effect.runPromise(
    completeFirstEnrollment({
      resource: input.resource,
      access: input.access,
      derivation: input.derivation,
      clock: input.clock,
      admission: input.admission,
      request: {
        attemptId,
        signature: completionSignature(key, attemptId, passphrase, routeChoice, recoveryCodeChoice),
        secret: passphrase,
        routeChoice,
        recoveryCodeChoice,
      },
    }),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('first enrollment admission and coordinated completion', () => {
  it('stages one attempt from uninitialized and rejects a second unexpired admission', async () => {
    await withEnrollment(async ({ service }) => {
      const key = clientKey();
      expect(await Effect.runPromise(service.readState())).toEqual({ kind: 'uninitialized' });
      const admitted = await Effect.runPromise(service.admit({ clientPublicKey: key.publicKey }));
      expect(admitted.kind).toBe('admitted');
      if (admitted.kind !== 'admitted') return;
      expect(admitted.version).toBe(1);
      expect(admitted.expiresAtMilliseconds - Date.UTC(2026, 8, 24)).toBe(
        ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS,
      );
      expect(await Effect.runPromise(service.readState())).toEqual({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
        version: 1,
        expiresAtMilliseconds: admitted.expiresAtMilliseconds,
      });
      expect(await Effect.runPromise(service.admit({ clientPublicKey: key.publicKey }))).toEqual({
        kind: 'rejected',
        reason: 'attempt-pending',
      });
      expect(await Effect.runPromise(service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
    });
  });

  it('rejects a concurrent second admission while the first attempt is unexpired', async () => {
    await withEnrollment(async ({ service }) => {
      const key = clientKey();
      const [first, second] = await Promise.all([
        Effect.runPromise(service.admit({ clientPublicKey: key.publicKey })),
        Effect.runPromise(service.admit({ clientPublicKey: clientKey().publicKey })),
      ]);
      const admitted = [first, second].filter((result) => result.kind === 'admitted');
      const rejected = [first, second].filter((result) => result.kind === 'rejected');
      expect(admitted).toHaveLength(1);
      expect(rejected).toEqual([{ kind: 'rejected', reason: 'attempt-pending' }]);
    });
  });

  it('keeps one human, workspace, grant, and consumed attempt when two completions race', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const [first, second] = await Promise.all([
        complete(harness, key, admitted.attemptId, 'decline', 'decline'),
        complete(harness, key, admitted.attemptId, 'decline', 'decline'),
      ]);
      const enrolled = [first, second].find((result) => result.kind === 'enrolled');
      const loser = [first, second].find((result) => result.kind === 'already-completed');
      expect(enrolled?.kind).toBe('enrolled');
      expect(loser?.kind).toBe('already-completed');
      if (enrolled?.kind !== 'enrolled' || loser?.kind !== 'already-completed') return;
      expect(loser.receipt).toEqual(enrolled.receipt);
      expect(enrolled.recoveryCodes).toEqual([]);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(1);
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_workspaces',
        ),
      ).toBe(1);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_authority_grants'),
      ).toBe(1);
      expect(
        await countRows(
          harness.resource,
          "SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts WHERE status = 'consumed'",
        ),
      ).toBe(1);
      expect(await Effect.runPromise(harness.service.readState())).toEqual({ kind: 'initialized' });
    });
  });

  it('rejects a completion signature from a different key without granting', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const other = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      expect(await complete(harness, other, admitted.attemptId, 'decline', 'decline')).toEqual({
        kind: 'rejected',
        reason: 'invalid-proof',
      });
      expect(harness.derivationCalls()).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
    });
  });

  it('rejects completion after the ten minute attempt lifetime without granting', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      harness.advance(ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS);
      expect(await complete(harness, key, admitted.attemptId, 'decline', 'decline')).toEqual({
        kind: 'rejected',
        reason: 'expired',
      });
      expect(harness.derivationCalls()).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
    });
  });

  it('stages a replacement after an expired attempt', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      harness.advance(ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS);
      const replacement = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      expect(replacement.kind).toBe('admitted');
      if (replacement.kind !== 'admitted') return;
      expect(replacement.attemptId).not.toBe(admitted.attemptId);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: replacement.attemptId,
      });
    });
  });

  it('rejects completion after the published generation changes and admits a replacement bound to the new generation', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            stageInstallationIdentityGeneration(context, {
              access: harness.access,
              generation: {
                generation: 2,
                installationId: installationId('installation-enrollment'),
                stagingId: installationIdentityStagingId('staging-renewed'),
                certificatePem: 'certificate-renewed',
                publicKeyFingerprint: 'fingerprint-renewed',
                notBefore: '2026-09-24T00:00:00.000Z',
                notAfter: '2027-09-24T00:00:00.000Z',
                state: 'staged',
              },
            });
            markInstallationIdentityGenerationPublished(context, {
              access: harness.access,
              generation: 2,
            });
          }),
        ),
      );
      expect(await complete(harness, key, admitted.attemptId, 'decline', 'decline')).toEqual({
        kind: 'rejected',
        reason: 'binding-changed',
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
      const replacement = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      expect(replacement.kind).toBe('admitted');
      if (replacement.kind !== 'admitted') return;
      expect(
        await Effect.runPromise(
          harness.resource.read((context) =>
            Effect.sync(() =>
              valueOf(
                harness.resource
                  .readTransaction(context)
                  .queryValue(
                    'SELECT installation_generation FROM stendar_identity_enrollment_attempts WHERE id = ?',
                    [replacement.attemptId],
                  ),
              ),
            ),
          ),
        ),
      ).toBe(2);
    });
  });

  it('rejects completion when the attempt expires during passphrase derivation', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const outcome = await Effect.runPromise(
        completeFirstEnrollment({
          resource: harness.resource,
          access: harness.access,
          derivation: {
            derive: (request) => {
              harness.advance(ENROLLMENT_ATTEMPT_LIFETIME_MILLISECONDS);
              return harness.derivation.derive(request);
            },
          },
          clock: harness.clock,
          admission: harness.admission,
          request: {
            attemptId: admitted.attemptId,
            signature: completionSignature(key, admitted.attemptId, secret, 'decline', 'decline'),
            secret,
            routeChoice: 'decline',
            recoveryCodeChoice: 'decline',
          },
        }),
      );
      expect(outcome).toEqual({ kind: 'rejected', reason: 'expired' });
      expect(harness.derivationCalls()).toBe(1);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
    });
  });

  it('completes enrollment when the trusted clock checkpoint uses the product database', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await Effect.runPromise(
        completeFirstEnrollment({
          resource: harness.resource,
          access: harness.access,
          derivation: harness.derivation,
          clock: {
            ...harness.clock,
            readCheckpoint: () =>
              Effect.orDie(
                harness.resource.read((context) =>
                  Effect.sync(() =>
                    readTrustedClockCheckpoint(context, { access: harness.access }),
                  ),
                ),
              ),
          },
          admission: harness.admission,
          request: {
            attemptId: admitted.attemptId,
            signature: completionSignature(key, admitted.attemptId, secret, 'decline', 'decline'),
            secret,
            routeChoice: 'decline',
            recoveryCodeChoice: 'decline',
          },
        }),
      );
      expect(enrolled.kind).toBe('enrolled');
    });
  }, 4_000);

  it('rejects completion after a new admission epoch without granting', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            commitAdmissionEpoch(context, {
              access: harness.access,
              instanceId: 'enrollment-runtime',
              recordedAt: '2026-09-24T00:00:00.000Z',
            });
          }),
        ),
      );
      expect(await complete(harness, key, admitted.attemptId, 'global', 'decline')).toEqual({
        kind: 'rejected',
        reason: 'binding-changed',
      });
      expect(harness.derivationCalls()).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'uninitialized',
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
    });
  });

  it('creates no route when enrollment declines the global route', async () => {
    await withEnrollment(async (harness) => {
      const owner = createAuthorityOwner({ resource: harness.resource, access: harness.access });
      const declinedKey = clientKey();
      const declined = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: declinedKey.publicKey }),
      );
      if (declined.kind !== 'admitted') throw new Error('admission failed');
      const declinedResult = await complete(
        harness,
        declinedKey,
        declined.attemptId,
        'decline',
        'decline',
      );
      expect(declinedResult.kind).toBe('enrolled');
      expect(await Effect.runPromise(owner.listRoutes())).toEqual([]);
    });
  });

  it('creates one global route whose primary is the new human', async () => {
    await withEnrollment(async (harness) => {
      const owner = createAuthorityOwner({ resource: harness.resource, access: harness.access });
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'global', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      expect(await Effect.runPromise(owner.listRoutes())).toEqual([
        matching.objectContaining({
          selectorKey: 'global',
          primaryHumanId: enrolled.receipt.humanId,
          revision: 1,
        }),
      ]);
    });
  });

  it('does not store a fast hash of the enrollment passphrase', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'decline', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      const encoded = encodePassphrase(secret);
      if (encoded.kind !== 'encoded') throw new Error('test passphrase did not encode');
      const passphraseHash = createHash('sha256').update(encoded.bytes).digest('hex');
      const row = await Effect.runPromise(
        harness.resource.read((context) =>
          Effect.sync(
            () =>
              columnsOf(
                harness.access.queryRows(
                  context,
                  'SELECT payload_digest, receipt_json FROM stendar_identity_enrollment_attempts WHERE id = ?',
                  [admitted.attemptId],
                ),
              )[0],
          ),
        ),
      );
      expect(row?.payload_digest).toBeNull();
      expect(JSON.stringify(row)).not.toContain(passphraseHash);
      expect(JSON.stringify(enrolled.receipt)).not.toContain(passphraseHash);
    });
  });

  it('reads a stored receipt that an earlier build wrote with a strength override field', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'decline', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            harness.access.execute(
              context,
              'UPDATE stendar_identity_enrollment_attempts SET receipt_json = ? WHERE id = ?',
              [JSON.stringify({ ...enrolled.receipt, strengthOverride: true }), admitted.attemptId],
            );
          }),
        ),
      );

      expect(
        await Effect.runPromise(
          harness.service.readReceipt({
            attemptId: admitted.attemptId,
            signature: signatureFor(key, enrollmentReceiptSigningBytes(admitted.attemptId)),
          }),
        ),
      ).toEqual({ kind: 'receipt', receipt: enrolled.receipt });
    });
  });

  it('returns the same non-secret receipt without minting a session', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const other = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'global', 'create');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      expect(enrolled.recoveryCodes).toHaveLength(8);
      const receipt = await Effect.runPromise(
        harness.service.readReceipt({
          attemptId: admitted.attemptId,
          signature: signatureFor(key, enrollmentReceiptSigningBytes(admitted.attemptId)),
        }),
      );
      expect(receipt).toEqual({ kind: 'receipt', receipt: enrolled.receipt });
      expect(JSON.stringify(receipt)).not.toContain(enrolled.recoveryCodes[0]);
      expect(
        await Effect.runPromise(
          harness.service.readReceipt({
            attemptId: admitted.attemptId,
            signature: signatureFor(other, enrollmentReceiptSigningBytes(admitted.attemptId)),
          }),
        ),
      ).toEqual({ kind: 'none' });
      expect(
        await Effect.runPromise(
          harness.service.readReceipt({
            attemptId: admitted.attemptId,
            signature: completionSignature(key, admitted.attemptId, secret, 'global', 'create'),
          }),
        ),
      ).toEqual({ kind: 'none' });
      expect(
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const sessions = yield* acquireHumanSessions({
                resource: harness.resource,
                access: harness.access,
                verifyPassphrase: () =>
                  Effect.die(new Error('receipt does not verify a passphrase')),
                clock: harness.clock,
                admissionEpoch: { epoch: 1, instanceId: 'enrollment-test' },
                permittedScopes: ['audit:read', 'audit:verify'],
                appendAudit: () => {
                  throw new Error('this harness never changes the session lifetime');
                },
              });
              return yield* sessions.readEphemeralState();
            }),
          ),
        ),
      ).toEqual({
        kind: 'ephemeral',
        sessionCount: 0,
        challengeCount: 0,
      });
    });
  });

  it('refuses admission when a consumed enrollment attempt exists and no human does', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            harness.access.execute(
              context,
              "INSERT INTO stendar_identity_enrollment_attempts (id, version, status, client_public_key, permitted_operation, expires_at_milliseconds, created_at) VALUES ('enr_consumed', 1, 'consumed', ?, 'enroll_first_human', 1, '2026-09-24T00:00:00.000Z')",
              [Buffer.from(key.publicKey)],
            );
          }),
        ),
      );
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'recovery_required',
      });
      expect(
        await Effect.runPromise(harness.service.admit({ clientPublicKey: key.publicKey })),
      ).toEqual({ kind: 'rejected', reason: 'recovery-required' });
    });
  });

  it('replaces a pending attempt after a new admission epoch', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            commitAdmissionEpoch(context, {
              access: harness.access,
              instanceId: 'enrollment-restart',
              recordedAt: '2026-09-24T00:05:00.000Z',
            });
          }),
        ),
      );
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'uninitialized',
      });
      const replacement = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      expect(replacement.kind).toBe('admitted');
      if (replacement.kind !== 'admitted') return;
      expect(
        await Effect.runPromise(
          harness.resource.read((context) =>
            Effect.sync(() =>
              valueOf(
                harness.resource
                  .readTransaction(context)
                  .queryValue(
                    'SELECT status FROM stendar_identity_enrollment_attempts WHERE id = ?',
                    [admitted.attemptId],
                  ),
              ),
            ),
          ),
        ),
      ).toBe('expired');
      expect(
        await Effect.runPromise(
          harness.resource.read((context) =>
            Effect.sync(() =>
              valueOf(
                harness.resource
                  .readTransaction(context)
                  .queryValue(
                    'SELECT admission_epoch FROM stendar_identity_enrollment_attempts WHERE id = ?',
                    [replacement.attemptId],
                  ),
              ),
            ),
          ),
        ),
      ).toBe(2);
    });
  });

  it('groups enrollment audit records and acknowledgments on the attempt', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'global', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error(JSON.stringify(enrolled));
      const audit = makeAuditPersistence({ resource: harness.resource, access: harness.access });
      const page = await Effect.runPromise(audit.read({ scope: 'default', limit: 20 }));
      const enrollmentRecords = page.records.filter(
        (record) => record.eventType !== 'governance.acknowledgment.recorded',
      );
      expect(enrollmentRecords.map((record) => record.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(enrollmentRecords.map((record) => record.evidence)).toEqual([
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'identity.humans',
        }),
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'identity.authenticators',
        }),
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'identity.owner',
          ownerId: enrolled.receipt.humanId,
          establishedBy: 'enrollment',
          ownerAssociationId: matching.stringMatching(/^oca_[0-9a-f]{32}$/u),
        }),
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'authority.grants',
        }),
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'authority.routes',
        }),
        matching.objectContaining({
          chainPositionGroup: admitted.attemptId,
          fact: 'identity.enrollment-attempts',
        }),
      ]);
      const acknowledgments = await Effect.runPromise(
        acknowledgmentRecords(harness).listAcknowledgments(humanId(enrolled.receipt.humanId)),
      );
      expect(acknowledgments.map((record) => record.kind).sort()).toEqual([
        'recovery_codes_declined',
        'setup_authority_disclosure',
      ]);
    });
  });

  it('points each enrollment acknowledgment at an audit record that names its kind and id', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'global', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error(JSON.stringify(enrolled));
      const audit = makeAuditPersistence({ resource: harness.resource, access: harness.access });
      const chain = await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 20 }));
      const acknowledgments = await Effect.runPromise(
        acknowledgmentRecords(harness).listAcknowledgments(humanId(enrolled.receipt.humanId)),
      );

      expect(acknowledgments).toHaveLength(2);
      expect(new Set(acknowledgments.map((record) => record.auditOrdinal)).size).toBe(2);
      for (const acknowledgment of acknowledgments) {
        const carrier = chain.find((record) => record.ordinal === acknowledgment.auditOrdinal);
        expect(carrier).toMatchObject({
          scope: 'default',
          eventType: 'governance.acknowledgment.recorded',
          actorId: enrolled.receipt.humanId,
          evidence: {
            acknowledgmentId: acknowledgment.id,
            kind: acknowledgment.kind,
            subjectDigest: acknowledgment.subjectDigest,
          },
        });
      }
    });
  });

  it('stores eight recovery codes once and returns plaintext only to the winner', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'decline', 'create');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      expect(new Set(enrolled.recoveryCodes).size).toBe(8);
      for (const code of enrolled.recoveryCodes) {
        expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/u);
      }
      const rows = await Effect.runPromise(
        harness.resource.read((context) =>
          Effect.sync(() =>
            columnsOf(
              harness.access.queryRows(
                context,
                'SELECT salt, verifier FROM stendar_identity_recovery_codes ORDER BY ordinal',
              ),
            ),
          ),
        ),
      );
      expect(rows).toHaveLength(8);
      rows.forEach((row, index) => {
        const code = enrolled.recoveryCodes[index];
        if (!Buffer.isBuffer(row.salt) || !Buffer.isBuffer(row.verifier) || code === undefined) {
          throw new Error('recovery row did not store salt and verifier');
        }
        expect(
          createHash('sha256').update(row.salt).update(code, 'utf8').digest().equals(row.verifier),
        ).toBe(true);
      });
      const replay = await complete(harness, key, admitted.attemptId, 'decline', 'create');
      expect(replay).toEqual({ kind: 'already-completed', receipt: enrolled.receipt });
      expect(JSON.stringify(replay)).not.toContain(enrolled.recoveryCodes[0]);
    });
  });

  it('refuses a cancel signed by another key or over receipt bytes and keeps the attempt pending', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const other = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      for (const signature of [
        signatureFor(other, enrollmentCancelSigningBytes(admitted.attemptId)),
        signatureFor(key, enrollmentReceiptSigningBytes(admitted.attemptId)),
      ]) {
        expect(
          await Effect.runPromise(
            harness.service.cancel({ attemptId: admitted.attemptId, signature }),
          ),
        ).toEqual({ kind: 'none' });
      }
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
        version: 1,
        expiresAtMilliseconds: admitted.expiresAtMilliseconds,
      });
    });
  });

  it('cancels a pending attempt once with its bound key, then grants nothing for it and admits a new attempt', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const other = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const cancel = () =>
        Effect.runPromise(
          harness.service.cancel({
            attemptId: admitted.attemptId,
            signature: signatureFor(key, enrollmentCancelSigningBytes(admitted.attemptId)),
          }),
        );
      expect(await cancel()).toEqual({ kind: 'cancelled', attemptId: admitted.attemptId });
      expect(await cancel()).toEqual({ kind: 'none' });
      expect(await complete(harness, key, admitted.attemptId, 'global', 'create')).toEqual({
        kind: 'rejected',
        reason: 'not-pending',
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'uninitialized',
      });
      const replacement = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: other.publicKey }),
      );
      expect(replacement.kind).toBe('admitted');
      if (replacement.kind !== 'admitted') return;
      expect(replacement.attemptId).not.toBe(admitted.attemptId);
      const enrolled = await complete(harness, other, replacement.attemptId, 'decline', 'decline');
      expect(enrolled.kind).toBe('enrolled');
    });
  });

  it('leaves a committed enrollment and its receipt unchanged when the cancel arrives late', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const enrolled = await complete(harness, key, admitted.attemptId, 'decline', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error('enrollment failed');
      expect(
        await Effect.runPromise(
          harness.service.cancel({
            attemptId: admitted.attemptId,
            signature: signatureFor(key, enrollmentCancelSigningBytes(admitted.attemptId)),
          }),
        ),
      ).toEqual({ kind: 'none' });
      expect(await Effect.runPromise(harness.service.readState())).toEqual({ kind: 'initialized' });
      expect(
        await Effect.runPromise(
          harness.service.readReceipt({
            attemptId: admitted.attemptId,
            signature: signatureFor(key, enrollmentReceiptSigningBytes(admitted.attemptId)),
          }),
        ),
      ).toEqual({ kind: 'receipt', receipt: enrolled.receipt });
    });
  });

  it('cancels nothing for an attempt identifier that was never staged', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const unknown = 'enr_00000000000000000000000000000000';
      expect(
        await Effect.runPromise(
          harness.service.cancel({
            attemptId: enrollmentAttemptId(unknown),
            signature: signatureFor(key, enrollmentCancelSigningBytes(unknown)),
          }),
        ),
      ).toEqual({ kind: 'none' });
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
    });
  });

  it('keeps the attempt pending when the cancel write fails', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            harness.access.execute(
              context,
              "CREATE TRIGGER refuse_enrollment_cancel BEFORE UPDATE OF status ON stendar_identity_enrollment_attempts WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'cancel refused'); END",
              [],
            );
          }),
        ),
      );
      const outcome = await Effect.runPromise(
        Effect.result(
          harness.service.cancel({
            attemptId: admitted.attemptId,
            signature: signatureFor(key, enrollmentCancelSigningBytes(admitted.attemptId)),
          }),
        ),
      );
      expect(outcome._tag).toBe('Failure');
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
        version: 1,
      });
    });
  });

  it('rejects an empty passphrase before derivation', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      expect(
        await Effect.runPromise(
          completeFirstEnrollment({
            resource: harness.resource,
            access: harness.access,
            derivation: harness.derivation,
            clock: harness.clock,
            admission: harness.admission,
            request: {
              attemptId: admitted.attemptId,
              signature: new Uint8Array(64),
              secret: '',
              routeChoice: 'decline',
              recoveryCodeChoice: 'decline',
            },
          }),
        ),
      ).toEqual({ kind: 'invalid-secret', reason: 'empty' });
      expect(harness.derivationCalls()).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
    });
  });

  it('rejects a passphrase containing NUL before derivation', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      expect(
        await Effect.runPromise(
          completeFirstEnrollment({
            resource: harness.resource,
            access: harness.access,
            derivation: harness.derivation,
            clock: harness.clock,
            admission: harness.admission,
            request: {
              attemptId: admitted.attemptId,
              signature: new Uint8Array(64),
              secret: 'ab\u0000cd',
              routeChoice: 'decline',
              recoveryCodeChoice: 'decline',
            },
          }),
        ),
      ).toEqual({ kind: 'invalid-secret', reason: 'nul' });
      expect(harness.derivationCalls()).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
    });
  });

  it('enrolls a nonempty passphrase however short it is', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      expect(
        await complete(harness, key, admitted.attemptId, 'decline', 'decline', shortSecret),
      ).toMatchObject({
        kind: 'enrolled',
        receipt: { profileId: PASSPHRASE_SCRYPT_PROFILE_ID },
      });
      expect(harness.derivationCalls()).toBe(1);
    });
  });

  it('leaves the attempt pending with no human or authenticator when enrollment derivation fails', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      expect(
        await complete(
          {
            ...harness,
            derivation: {
              derive: () =>
                Effect.succeed({
                  kind: 'resource-unavailable' as const,
                  resource: 'passphrase-derivation' as const,
                  cause: new Error('native allocation failed'),
                }),
            },
          },
          key,
          admitted.attemptId,
          'decline',
          'decline',
        ),
      ).toEqual({ kind: 'dependency-failure' });
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_passphrase_authenticators',
        ),
      ).toBe(0);
    });
  });

  it('records no owner for an interrupted enrollment and exactly one owner and association on its retry', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const ownerRows = async () => ({
        owners: await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_owner',
        ),
        associations: await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_owner_associations',
        ),
      });
      expect(
        await complete(
          {
            ...harness,
            derivation: {
              derive: () =>
                Effect.succeed({
                  kind: 'resource-unavailable' as const,
                  resource: 'passphrase-derivation' as const,
                  cause: new Error('native allocation failed'),
                }),
            },
          },
          key,
          admitted.attemptId,
          'decline',
          'decline',
        ),
      ).toEqual({ kind: 'dependency-failure' });
      expect(await ownerRows()).toEqual({ owners: 0, associations: 0 });
      expect(await complete(harness, key, admitted.attemptId, 'decline', 'decline')).toMatchObject({
        kind: 'enrolled',
      });
      expect(await ownerRows()).toEqual({ owners: 1, associations: 1 });
      expect(
        await complete(harness, key, admitted.attemptId, 'decline', 'decline'),
      ).not.toMatchObject({ kind: 'enrolled' });
      expect(await ownerRows()).toEqual({ owners: 1, associations: 1 });
    });
  });

  it('rolls back the owner and its association when the last enrollment write fails, and its retry records one owner whose association and audit record name each other', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const rowsOf = (sql: string) =>
        Effect.runPromise(
          harness.resource.read((context) =>
            Effect.sync(() => columnsOf(harness.resource.readTransaction(context).queryRows(sql))),
          ),
        );
      const ownerState = async () => ({
        owners: await rowsOf('SELECT principal_id, established_by FROM stendar_identity_owner'),
        associations: await rowsOf(
          'SELECT id, principal_id, credential_kind, credential_ref, access, created_by FROM stendar_identity_owner_associations',
        ),
        ownerAudits: (
          await rowsOf(
            "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'identity.owner.established'",
          )
        ).map((row) => JSON.parse(String(row.evidence_json)) as unknown),
        members: await rowsOf('SELECT id FROM stendar_identity_humans'),
      });
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() =>
            harness.access.execute(
              context,
              "CREATE TRIGGER fail_last_enrollment_audit BEFORE INSERT ON stendar_audit_records WHEN NEW.event_type = 'identity.enrollment.consumed' BEGIN SELECT RAISE(ABORT, 'storage failed'); END",
            ),
          ),
        ),
      );
      await expect(
        complete(harness, key, admitted.attemptId, 'global', 'decline'),
      ).rejects.toMatchObject({ _tag: 'StorageTransactionError' });
      expect(await ownerState()).toEqual({
        owners: [],
        associations: [],
        ownerAudits: [],
        members: [],
      });
      expect(
        await countRows(
          harness.resource,
          "SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts WHERE status = 'pending'",
        ),
      ).toBe(1);
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() =>
            harness.access.execute(context, 'DROP TRIGGER fail_last_enrollment_audit'),
          ),
        ),
      );

      const enrolled = await complete(harness, key, admitted.attemptId, 'global', 'decline');
      if (enrolled.kind !== 'enrolled') throw new Error(JSON.stringify(enrolled));
      const owner = enrolled.receipt.humanId;
      const recorded = await ownerState();
      const association = recorded.associations[0];
      expect(recorded).toEqual({
        owners: [{ principal_id: owner, established_by: 'enrollment' }],
        associations: [
          {
            id: matching.stringMatching(/^oca_[0-9a-f]{32}$/u),
            principal_id: owner,
            credential_kind: 'passphrase',
            credential_ref: owner,
            access: 'unrestricted',
            created_by: 'enrollment',
          },
        ],
        ownerAudits: [
          matching.objectContaining({
            ownerId: owner,
            ownerAssociationId: association?.id,
            establishedBy: 'enrollment',
          }),
        ],
        members: [{ id: owner }],
      });
      expect(
        await complete(harness, key, admitted.attemptId, 'global', 'decline'),
      ).not.toMatchObject({ kind: 'enrolled' });
      expect(await ownerState()).toEqual(recorded);
    });
  });

  it('rolls back a partial enrollment write and leaves the attempt pending', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      await Effect.runPromise(
        harness.resource.write((context) =>
          Effect.sync(() => {
            commitEnrollmentHuman(context, {
              access: harness.access,
              human: {
                id: humanId('human-already'),
                displayName: 'Already',
                createdAt: '2026-09-24T00:00:00.000Z',
              },
            });
          }),
        ),
      );
      const outcome = await Effect.runPromise(
        Effect.result(
          completeFirstEnrollment({
            resource: harness.resource,
            access: harness.access,
            derivation: harness.derivation,
            clock: harness.clock,
            admission: harness.admission,
            request: {
              attemptId: admitted.attemptId,
              signature: completionSignature(key, admitted.attemptId, secret, 'global', 'decline'),
              secret,
              routeChoice: 'global',
              recoveryCodeChoice: 'decline',
            },
          }),
        ),
      );
      expect(outcome._tag).toBe('Failure');
      expect(
        await countRows(
          harness.resource,
          "SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts WHERE status = 'pending'",
        ),
      ).toBe(1);
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_passphrase_authenticators',
        ),
      ).toBe(0);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_authority_grants'),
      ).toBe(0);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(1);
    });
  });

  it('rolls back enrollment when the evidence-signing lineage write is invalid', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const outcome = await Effect.runPromise(
        Effect.result(
          completeFirstEnrollment({
            resource: harness.resource,
            access: harness.access,
            derivation: harness.derivation,
            clock: harness.clock,
            admission: harness.admission,
            evidenceSigningLineage: {
              keyId: 'invalid',
              purpose: 'evidence-signing',
              generation: 1,
              createdAt: '2026-09-24T00:00:00.000Z',
              publicKeyPem: 'invalid',
            },
            request: {
              attemptId: admitted.attemptId,
              signature: completionSignature(key, admitted.attemptId, secret, 'global', 'decline'),
              secret,
              routeChoice: 'global',
              recoveryCodeChoice: 'decline',
            },
          }),
        ),
      );
      expect(outcome._tag).toBe('Failure');
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: admitted.attemptId,
      });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_authority_grants'),
      ).toBe(0);
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_audit_evidence_signing_lineage',
        ),
      ).toBe(0);
    });
  });

  it('rejects admission of a client key that is not 32 bytes', async () => {
    await withEnrollment(async (harness) => {
      expect(
        await Effect.runPromise(harness.service.admit({ clientPublicKey: new Uint8Array(31) })),
      ).toEqual({ kind: 'rejected', reason: 'invalid-client-key' });
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts',
        ),
      ).toBe(0);
    });
  });

  it('rejects admission when the trusted clock is uncertain', async () => {
    await withEnrollment(async (harness) => {
      harness.setClock(Date.UTC(2026, 8, 24), 'clock_uncertain');
      expect(
        await Effect.runPromise(harness.service.admit({ clientPublicKey: clientKey().publicKey })),
      ).toEqual({
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'stabilizing', retryAfterMilliseconds: 60_000 },
      });
      expect(
        await countRows(
          harness.resource,
          'SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts',
        ),
      ).toBe(0);
    });
  });

  it.each(['trusted', 'clock_uncertain'] as const)(
    'stages no attempt when a human already exists, and answers initialized with that human ID while the clock is %s',
    async (clockStatus) => {
      await withEnrollment(async (harness) => {
        await Effect.runPromise(
          harness.resource.write((context) =>
            Effect.sync(() => {
              commitEnrollmentHuman(context, {
                access: harness.access,
                human: {
                  id: humanId('human-present'),
                  displayName: 'Present',
                  createdAt: '2026-09-24T00:00:00.000Z',
                },
              });
            }),
          ),
        );
        harness.setClock(Date.UTC(2026, 8, 24), clockStatus);
        expect(await Effect.runPromise(harness.service.readState())).toEqual({
          kind: 'initialized',
        });
        expect(
          await Effect.runPromise(
            harness.service.admit({ clientPublicKey: clientKey().publicKey }),
          ),
        ).toEqual({ kind: 'initialized', humanId: 'human-present' });
        expect(
          await countRows(
            harness.resource,
            'SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts',
          ),
        ).toBe(0);
      });
    },
  );

  it('does not let an ordinary client protocol ceremony stage an attempt', async () => {
    await withEnrollment(async (harness) => {
      const seen: string[] = [];
      const listener = await startTlsLocalIpcTestListener({
        authenticate: (credential) =>
          credential.kind === 'non-human-credential' && credential.secret === 'fixture-token'
            ? NonHumanCredentialPrincipalContextSchema.parse(fixturePrincipal)
            : undefined,
        protocolMajor: 1,
        catalogRevision: 'catalog_2026_09_24',
        requestBytes: 4096,
        responseBytes: 4096,
        maximumWaitMs: 500,
        facilities: ['describe', 'invoke', 'query', 'recover', 'wait', 'ceremony'],
        ceremonyMethods: ['identity.enrollment.begin'],
        ceremony: async (request) => {
          seen.push(request.method);
          return { kind: 'ceremony-result', method: request.method, payload: request.payload };
        },
        describe: () => undefined,
        invocationExecutionShape: () => undefined,
        invocationOutcome: () => ({ kind: 'succeeded' as const }),
        invoke: async () => {
          throw new Error('ordinary invoke is not enrollment admission');
        },
        query: async () => {
          throw new Error('ordinary query is not enrollment admission');
        },
        recover: async () => {
          throw new Error('ordinary recover is not enrollment admission');
        },
        wait: async () => {
          throw new Error('ordinary wait is not enrollment admission');
        },
        requestTimeoutMs: 1500,
        handlerDeadlineMs: 3000,
        maximumRequestsPerWindow: 20,
        rateLimitWindowMs: 1000,
      });
      try {
        const client = createClientProtocolClient({
          protocolMajor: 1,
          transport: listener.transport({ kind: 'non-human-credential', secret: 'fixture-token' }),
        });
        await expect(
          client.ceremony({
            method: 'identity.enrollment.begin',
            payload: { clientPublicKey: Buffer.from(clientKey().publicKey).toString('base64') },
          }),
        ).resolves.toMatchObject({ kind: 'ceremony-result', method: 'identity.enrollment.begin' });
        const response = await listener.fetch('/', {
          method: 'POST',
          headers: {
            authorization: createClientProtocolAuthorizationHeader({
              kind: 'non-human-credential',
              secret: 'fixture-token',
            }),
          },
          body: admissionFrame(clientKey().publicKey),
        });
        expect(response.ok).toBe(false);
      } finally {
        await listener.close();
      }
      expect(seen).toEqual(['identity.enrollment.begin']);
      expect(await Effect.runPromise(harness.service.readState())).toEqual({
        kind: 'uninitialized',
      });
    });
  });
});

const readSocket = (socket: Socket): Promise<string> =>
  new Promise((resolve, reject) => {
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk.toString('utf8');
    });
    socket.on('end', () => resolve(received));
    socket.on('error', reject);
  });

const inheritedExchange = async (
  admit: Parameters<typeof serveInheritedEnrollmentAdmission>[0]['admit'],
  payload: string,
): Promise<{ readonly kind: string; readonly attemptId?: string; readonly reason?: string }> => {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a tcp port');
  const client = connect(address.port, '127.0.0.1');
  const remote = await new Promise<Socket>((resolve) => {
    server.once('connection', resolve);
  });
  try {
    const served = serveInheritedEnrollmentAdmission({ descriptor: remote, admit });
    client.write(payload);
    const response: unknown = JSON.parse(await readSocket(client));
    await served;
    return response as {
      readonly kind: string;
      readonly attemptId?: string;
      readonly reason?: string;
    };
  } finally {
    client.destroy();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
};

const paddedAdmissionFrame = (publicKey: Uint8Array, totalBytes: number): string => {
  const unterminated = admissionFrame(publicKey).slice(0, -1);
  return `${unterminated}${' '.repeat(totalBytes - Buffer.byteLength(unterminated) - 1)}\n`;
};

describe('enrollment admission adapters', () => {
  it.each([
    {
      totalBytes: 4096,
      response: {
        version: 'enrollment-admission.v1',
        kind: 'admitted',
        attemptId: 'enr_within_limit',
      },
      admitCalls: 1,
    },
    {
      totalBytes: 4097,
      response: { version: 'enrollment-admission.v1', kind: 'rejected', reason: 'malformed' },
      admitCalls: 0,
    },
  ])(
    'admits a well-formed inherited frame of $totalBytes bytes only when it fits the 4096-byte limit',
    async ({ totalBytes, response, admitCalls }) => {
      let calls = 0;
      const frame = paddedAdmissionFrame(clientKey().publicKey, totalBytes);
      expect(Buffer.byteLength(frame)).toBe(totalBytes);
      expect(
        await inheritedExchange(async () => {
          calls += 1;
          return { kind: 'admitted', attemptId: 'enr_within_limit' };
        }, frame),
      ).toEqual(response);
      expect(calls).toBe(admitCalls);
    },
  );

  it('accepts one inherited request and then closes the descriptor', async () => {
    const seen: Uint8Array[] = [];
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a tcp port');
    const client = connect(address.port, '127.0.0.1');
    const remote = await new Promise<Socket>((resolve) => {
      server.once('connection', resolve);
    });
    const key = clientKey();
    const served = serveInheritedEnrollmentAdmission({
      descriptor: remote,
      admit: async (publicKey) => {
        seen.push(publicKey);
        return { kind: 'admitted', attemptId: 'enr_inherited' };
      },
    });
    client.write(admissionFrame(key.publicKey));
    expect(JSON.parse(await readSocket(client))).toEqual({
      version: 'enrollment-admission.v1',
      kind: 'admitted',
      attemptId: 'enr_inherited',
    });
    await served;
    expect(Buffer.from(seen[0] ?? []).equals(Buffer.from(key.publicKey))).toBe(true);
    expect(seen).toHaveLength(1);
    expect(remote.destroyed).toBe(true);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('answers an initialized admission on the inherited descriptor with the enrolled human ID', async () => {
    expect(
      await inheritedExchange(
        async () => ({ kind: 'initialized', humanId: 'human-present' }),
        admissionFrame(clientKey().publicKey),
      ),
    ).toEqual({
      version: 'enrollment-admission.v1',
      kind: 'initialized',
      humanId: 'human-present',
    });
  });

  it('returns a clock retry on an uncertain admission frame without checkpoint fields', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a tcp port');
    const client = connect(address.port, '127.0.0.1');
    const remote = await new Promise<Socket>((resolve) => {
      server.once('connection', resolve);
    });
    const served = serveInheritedEnrollmentAdmission({
      descriptor: remote,
      admit: async () => ({
        kind: 'rejected',
        reason: 'clock-uncertain',
        clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 3_600_000 },
      }),
    });
    client.write(admissionFrame(clientKey().publicKey));
    const frame = JSON.parse(await readSocket(client)) as Record<string, unknown>;
    expect(frame).toEqual({
      version: 'enrollment-admission.v1',
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 3_600_000 },
    });
    expect(JSON.stringify(frame)).not.toMatch(/wallClock|monotonic|checkpoint|epoch|lastTrusted/i);
    await served;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('rejects a malformed inherited admission frame without calling admit', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a tcp port');
    const client = connect(address.port, '127.0.0.1');
    const remote = await new Promise<Socket>((resolve) => {
      server.once('connection', resolve);
    });
    let calls = 0;
    const served = serveInheritedEnrollmentAdmission({
      descriptor: remote,
      admit: async () => {
        calls += 1;
        return { kind: 'admitted', attemptId: 'enr_unused' };
      },
    });
    client.end('{"version":"enrollment-admission.v1","clientPublicKey":"abc","extra":true}\n');
    expect(JSON.parse(await readSocket(client))).toEqual({
      version: 'enrollment-admission.v1',
      kind: 'rejected',
      reason: 'malformed',
    });
    await served;
    expect(calls).toBe(0);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('rejects an inherited admission descriptor that cannot be adopted', async () => {
    await expect(
      serveInheritedEnrollmentAdmission({
        descriptor: 1_000_000,
        admit: async () => ({ kind: 'rejected', reason: 'unused' }),
      }),
    ).rejects.toThrow();
  });

  it('stages a real attempt through the inherited descriptor and rejects a second admission', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admit = async (publicKey: Uint8Array) => {
        const decision = await Effect.runPromise(
          harness.service.admit({ clientPublicKey: publicKey }),
        );
        if (decision.kind === 'initialized') return decision;
        return decision.kind === 'admitted'
          ? { kind: 'admitted' as const, attemptId: decision.attemptId }
          : { kind: 'rejected' as const, reason: decision.reason };
      };
      const first = await inheritedExchange(admit, admissionFrame(key.publicKey));
      expect(first.kind).toBe('admitted');
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId: first.attemptId,
      });
      expect(await inheritedExchange(admit, admissionFrame(key.publicKey))).toEqual({
        version: 'enrollment-admission.v1',
        kind: 'rejected',
        reason: 'attempt-pending',
      });
    });
  });
});

const stabilizing = (retryAfterMilliseconds: number): EnrollmentAdmissionDecision => ({
  kind: 'rejected',
  reason: 'clock-uncertain',
  clock: { state: 'stabilizing', retryAfterMilliseconds },
});

const scriptedAdmission = (decisions: readonly EnrollmentAdmissionDecision[]) => {
  let calls = 0;
  const admit = Effect.sync(() => {
    const decision = decisions[Math.min(calls, decisions.length - 1)];
    calls += 1;
    if (decision === undefined) throw new Error('no scripted admission decision');
    return decision;
  });
  return { admit, calls: () => calls };
};

const settleWithin = (
  admit: Effect.Effect<EnrollmentAdmissionDecision>,
  waitMs: number,
  advanceMs: number,
) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const run = yield* Effect.forkChild(admitOnceClockStabilizes({ admit, waitMs }));
        for (let round = 0; round < 5; round += 1) yield* Effect.yieldNow;
        yield* TestClock.adjust(advanceMs);
        return yield* Fiber.join(run);
      }),
      TestClock.layer(),
    ),
  );

describe('descriptor admission across a restarted clock', () => {
  it('waits out a stabilizing clock and admits once the clock is trusted', async () => {
    const scripted = scriptedAdmission([
      stabilizing(40_000),
      { kind: 'admitted', attemptId: 'enr_after_window' },
    ]);
    expect(await settleWithin(scripted.admit, 61_000, 40_000)).toEqual({
      kind: 'admitted',
      attemptId: 'enr_after_window',
    });
    expect(scripted.calls()).toBe(2);
  });

  it('answers a stabilizing clock as rejected once its wait would pass the bound', async () => {
    const scripted = scriptedAdmission([stabilizing(30_000), stabilizing(30_000)]);
    expect(await settleWithin(scripted.admit, 45_000, 30_000)).toEqual(stabilizing(30_000));
    expect(scripted.calls()).toBe(2);
  });

  it('answers a clock behind the last trusted time at once, without waiting', async () => {
    const behind: EnrollmentAdmissionDecision = {
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 0 },
    };
    const scripted = scriptedAdmission([behind]);
    expect(await settleWithin(scripted.admit, 61_000, 0)).toEqual(behind);
    expect(scripted.calls()).toBe(1);
  });
});

describe('first enrollment refuses the unlock passphrase', () => {
  const completeWithUnlockCheck = (
    harness: EnrollmentHarness,
    input: {
      readonly signer: ClientKey;
      readonly attemptId: string;
      readonly passphrase: string;
      readonly matchesUnlockPassphrase: (candidate: Uint8Array) => Promise<boolean>;
    },
  ) =>
    Effect.runPromise(
      completeFirstEnrollment({
        resource: harness.resource,
        access: harness.access,
        derivation: harness.derivation,
        clock: harness.clock,
        admission: harness.admission,
        matchesUnlockPassphrase: input.matchesUnlockPassphrase,
        request: {
          attemptId: input.attemptId,
          signature: completionSignature(
            input.signer,
            input.attemptId,
            input.passphrase,
            'decline',
            'decline',
          ),
          secret: input.passphrase,
          routeChoice: 'decline',
          recoveryCodeChoice: 'decline',
        },
      }),
    );

  const recordingComparison = (unlock: string) => {
    const candidates: Uint8Array[] = [];
    const seen: string[] = [];
    return {
      candidates,
      seen,
      matchesUnlockPassphrase: async (candidate: Uint8Array) => {
        candidates.push(candidate);
        const text = Buffer.from(candidate).toString('utf8');
        seen.push(text);
        return text === unlock;
      },
    };
  };

  const admittedAttempt = async (harness: EnrollmentHarness) => {
    const key = clientKey();
    const admitted = await Effect.runPromise(
      harness.service.admit({ clientPublicKey: key.publicKey }),
    );
    if (admitted.kind !== 'admitted') throw new Error('admission failed');
    return { key, attemptId: admitted.attemptId };
  };

  it('refuses a passphrase that matches the unlock passphrase, grants nothing, and keeps the attempt pending', async () => {
    await withEnrollment(async (harness) => {
      const { key, attemptId } = await admittedAttempt(harness);

      expect(
        await completeWithUnlockCheck(harness, {
          signer: key,
          attemptId,
          passphrase: secret,
          matchesUnlockPassphrase: recordingComparison(secret).matchesUnlockPassphrase,
        }),
      ).toEqual({ kind: 'rejected', reason: 'matches-unlock-passphrase' });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_authority_grants'),
      ).toBe(0);
      expect(await Effect.runPromise(harness.service.readState())).toMatchObject({
        kind: 'enrollment_pending',
        attemptId,
      });
    });
  });

  it('wipes every candidate it handed to the unlock comparison', async () => {
    await withEnrollment(async (harness) => {
      const { key, attemptId } = await admittedAttempt(harness);
      const comparison = recordingComparison(secret);

      await completeWithUnlockCheck(harness, {
        signer: key,
        attemptId,
        passphrase: secret,
        matchesUnlockPassphrase: comparison.matchesUnlockPassphrase,
      });

      expect(comparison.seen).toEqual([secret]);
      expect(
        comparison.candidates.every((candidate) => candidate.every((byte) => byte === 0)),
      ).toBe(true);
    });
  });

  it('enrolls a different passphrase on the same attempt after refusing the unlock passphrase', async () => {
    await withEnrollment(async (harness) => {
      const { key, attemptId } = await admittedAttempt(harness);
      const comparison = recordingComparison(secret);
      await completeWithUnlockCheck(harness, {
        signer: key,
        attemptId,
        passphrase: secret,
        matchesUnlockPassphrase: comparison.matchesUnlockPassphrase,
      });

      expect(
        await completeWithUnlockCheck(harness, {
          signer: key,
          attemptId,
          passphrase: `${secret} differs`,
          matchesUnlockPassphrase: comparison.matchesUnlockPassphrase,
        }),
      ).toMatchObject({ kind: 'enrolled' });
    });
  });

  it('compares the passphrase as sent and in its normalized form when the two differ', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const sent = 'ｓtendar fullwidth enrollment passphrase';
      const normalized = sent.normalize('NFKC');
      const asSent = recordingComparison(sent);

      expect(
        await completeWithUnlockCheck(harness, {
          signer: key,
          attemptId: admitted.attemptId,
          passphrase: sent,
          matchesUnlockPassphrase: asSent.matchesUnlockPassphrase,
        }),
      ).toEqual({ kind: 'rejected', reason: 'matches-unlock-passphrase' });
      const normalizedForm = recordingComparison(normalized);
      expect(
        await completeWithUnlockCheck(harness, {
          signer: key,
          attemptId: admitted.attemptId,
          passphrase: sent,
          matchesUnlockPassphrase: normalizedForm.matchesUnlockPassphrase,
        }),
      ).toEqual({ kind: 'rejected', reason: 'matches-unlock-passphrase' });
      expect(new Set(normalizedForm.seen)).toEqual(new Set([sent, normalized]));
    });
  });

  it('does not compare a passphrase whose completion signature does not verify', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');
      const comparison = recordingComparison(secret);

      expect(
        await completeWithUnlockCheck(harness, {
          signer: clientKey(),
          attemptId: admitted.attemptId,
          passphrase: secret,
          matchesUnlockPassphrase: comparison.matchesUnlockPassphrase,
        }),
      ).toEqual({ kind: 'rejected', reason: 'invalid-proof' });
      expect(comparison.seen).toEqual([]);
    });
  });

  it('grants nothing when the unlock comparison fails', async () => {
    await withEnrollment(async (harness) => {
      const key = clientKey();
      const admitted = await Effect.runPromise(
        harness.service.admit({ clientPublicKey: key.publicKey }),
      );
      if (admitted.kind !== 'admitted') throw new Error('admission failed');

      await expect(
        completeWithUnlockCheck(harness, {
          signer: key,
          attemptId: admitted.attemptId,
          passphrase: secret,
          matchesUnlockPassphrase: async () => {
            throw new Error('custody is unreadable');
          },
        }),
      ).rejects.toMatchObject({ _tag: 'UnlockPassphraseComparisonFailed' });
      expect(
        await countRows(harness.resource, 'SELECT COUNT(*) AS count FROM stendar_identity_humans'),
      ).toBe(0);
    });
  });
});
