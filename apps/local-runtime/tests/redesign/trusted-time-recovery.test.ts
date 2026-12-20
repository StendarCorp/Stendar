import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { completeFirstEnrollment } from '@stendar/control/coordination/enrollment-commit';
import { createIdentityCeremonyHandler } from '@stendar/control/identity/ceremony';
import { commitEnrollmentHuman, createIdentityOwner } from '@stendar/control/identity/assembly';
import {
  ENROLLMENT_PERSISTENCE_DEFINITIONS,
  createEnrollmentService,
} from '@stendar/control/identity/enrollment/assembly';
import { humanId } from '@stendar/control/identity';
import {
  AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION,
  authenticationChallengeSigningBytes,
  acquireHumanSessions,
} from '@stendar/control/identity/sessions/assembly';
import { acquireAuthenticationAdmissionController } from '@stendar/control/identity/throttle/assembly';
import {
  installationId,
  installationIdentityStagingId,
  readTrustedTime,
  type MigrationDefinition,
  type MigrationHistoryAuthorization,
} from '@stendar/control/lifecycle';
import {
  markInstallationIdentityGenerationPublished,
  stageInstallationIdentityGeneration,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  type TrustedClockCheckpoint,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  PRODUCTION_PERSISTENCE_DEFINITIONS,
  createProductionStatusReads,
  productionMigrationDefinitions,
} from '../../src/composition/daemon.js';
import { activateLifecycle } from '../../src/composition/lifecycle-activation.js';
import {
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { commitEnrolledPassphrase } from '../../../../control/tests/support/enrolled-passphrase.js';

const directories: string[] = [];
const secret = 'abcdefghijklmno';
const bootWall = Date.UTC(2026, 8, 25);

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const authorizationFor = (
  sequence: Parameters<Parameters<typeof activateLifecycle>[0]['authorizeMigrations']>[0],
): MigrationHistoryAuthorization => ({
  rules: [null, ...sequence.heads].map((sourceHead, index) => ({
    sourceHead,
    targetHeads: sequence.heads.slice(index),
    compatibilityClasses: ['backward_compatible'],
    semantics: sequence.units.slice(index).map((unit) => unit.semantics),
  })),
});

const migrationsFor = (resource: SqliteProductDatabaseResource): readonly MigrationDefinition[] =>
  productionMigrationDefinitions(PRODUCTION_PERSISTENCE_DEFINITIONS, resource);

const temporaryState = () => {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'stendar-trusted-time-'));
  directories.push(stateDirectory);
  return {
    stateDirectory,
    productDatabasePath: path.join(stateDirectory, 'product.sqlite'),
  };
};

const persistedCheckpoint = (databasePath: string): TrustedClockCheckpoint | null => {
  const database = new Database(databasePath, { readonly: true });
  try {
    const row = database
      .prepare(
        'SELECT wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
      )
      .get() as
      | {
          wall_clock_milliseconds: number;
          monotonic_milliseconds: number;
          monotonic_epoch: string;
          status: 'trusted' | 'clock_uncertain';
          last_trusted_wall_clock_milliseconds: number;
        }
      | undefined;
    if (row === undefined) return null;
    return {
      wallClockMilliseconds: row.wall_clock_milliseconds,
      monotonicMilliseconds: row.monotonic_milliseconds,
      monotonicEpoch: monotonicEpoch(row.monotonic_epoch),
      status: row.status,
      lastTrustedWallClockMilliseconds: row.last_trusted_wall_clock_milliseconds,
    };
  } finally {
    database.close();
  }
};

const attemptCount = (databasePath: string): number => {
  const database = new Database(databasePath, { readonly: true });
  try {
    const row = database
      .prepare('SELECT COUNT(*) AS count FROM stendar_identity_enrollment_attempts')
      .get() as { count: number };
    return row.count;
  } finally {
    database.close();
  }
};

const clockFor = (state: {
  wall: number;
  mono: number;
  epoch: string;
  databasePath: string;
}): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(monotonicEpoch(state.epoch)),
  monotonicNow: () => Effect.succeed(state.mono),
  wallClockNow: () => Effect.succeed(state.wall),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.sync(() => persistedCheckpoint(state.databasePath)),
});

const accessFor = (resource: SqliteProductDatabaseResource) => ({
  queryRows: (
    context: Parameters<SqliteProductDatabaseResource['readTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.readTransaction(context).queryRows(sql, parameters),
  queryValue: (
    context: Parameters<SqliteProductDatabaseResource['readTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.readTransaction(context).queryValue(sql, parameters),
  execute: (
    context: Parameters<SqliteProductDatabaseResource['writeTransaction']>[0],
    sql: string,
    parameters?: readonly unknown[],
  ) => resource.writeTransaction(context).execute(sql, parameters),
});

const derivation = {
  derive: ({ normalizedSecret, salt }: { normalizedSecret: Uint8Array; salt: Uint8Array }) =>
    Effect.succeed({
      kind: 'derived' as const,
      verifier: new Uint8Array(createHash('sha256').update(normalizedSecret).update(salt).digest()),
    }),
};

const forbiddenClockFields = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(forbiddenClockFields);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, entry]) =>
    [
      'wallClockMilliseconds',
      'monotonicMilliseconds',
      'monotonicEpoch',
      'lastTrustedWallClockMilliseconds',
      'checkpoint',
    ].includes(key)
      ? [key]
      : forbiddenClockFields(entry),
  );
};

const rawPublicKey = (publicKey: KeyObject): Uint8Array => {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return new Uint8Array(der.subarray(der.length - 32));
};

const activate = (input: {
  readonly state: ReturnType<typeof temporaryState>;
  readonly clock: TrustedClockResource;
  readonly instanceId: string;
}) =>
  activateLifecycle({
    ...input.state,
    busyTimeoutMs: 100,
    migrationDefinitions: migrationsFor,
    authorizeMigrations: authorizationFor,
    clock: input.clock,
    mintInstanceId: () => input.instanceId,
  });

describe('trusted time recovery', () => {
  it('restarts into clock uncertainty and admits enrollment only after the stability window', async () => {
    const state = temporaryState();
    const readings = {
      wall: bootWall,
      mono: 5_000,
      epoch: 'boot-one',
      databasePath: state.productDatabasePath,
    };
    await Effect.runPromise(
      Effect.scoped(activate({ state, clock: clockFor(readings), instanceId: 'enroll-boot-one' })),
    );
    readings.epoch = 'boot-two';
    readings.mono = 40;
    readings.wall += 1_000;
    const uncertain = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activation = yield* activate({
            state,
            clock: clockFor(readings),
            instanceId: 'enroll-boot-two',
          });
          const resource = activation.resource;
          const access = accessFor(resource);
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const definition of ENROLLMENT_PERSISTENCE_DEFINITIONS) {
                access.execute(context, definition.createStatement);
              }
            }),
          );
          const admission = yield* acquireAuthenticationAdmissionController();
          const enrollment = createEnrollmentService({
            resource,
            access,
            derivation,
            clock: clockFor(readings),
            admission,
          });
          const sessions = yield* acquireHumanSessions({
            resource,
            access,
            verifyPassphrase: () =>
              Effect.die('passphrase verification is not part of this restart'),
            clock: clockFor(readings),
            admissionEpoch: {
              epoch: activation.admissionEpoch.epoch,
              instanceId: String(activation.admissionEpoch.instanceId),
            },
            permittedScopes: ['audit:read', 'audit:verify'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const key = new Uint8Array(32).fill(7);
          const beforePublish = yield* enrollment.admit({ clientPublicKey: key });
          yield* resource.write((context) =>
            Effect.sync(() => {
              stageInstallationIdentityGeneration(context, {
                access,
                generation: {
                  generation: 1,
                  installationId: installationId('installation-restart'),
                  stagingId: installationIdentityStagingId('staging-restart'),
                  certificatePem: 'certificate',
                  publicKeyFingerprint: 'fingerprint',
                  notBefore: '2026-09-25T00:00:00.000Z',
                  notAfter: '2027-09-25T00:00:00.000Z',
                  state: 'staged',
                },
              });
              markInstallationIdentityGenerationPublished(context, { access, generation: 1 });
            }),
          );
          const afterPublish = yield* enrollment.admit({ clientPublicKey: key });
          const begun = yield* sessions.beginAuthentication({
            humanId: humanId('human-restart'),
            clientPublicKey: key,
          });
          const completed = yield* completeFirstEnrollment({
            resource,
            access,
            derivation,
            clock: clockFor(readings),
            admission,
            request: {
              attemptId: 'enr_absent',
              signature: new Uint8Array(64),
              secret,
              routeChoice: 'decline',
              recoveryCodeChoice: 'decline',
            },
          });
          const ceremony = yield* Effect.promise(() =>
            createIdentityCeremonyHandler({
              readEnrollmentState: () => Effect.runPromise(enrollment.readState()),
              completeEnrollment: (request) =>
                Effect.runPromise(
                  completeFirstEnrollment({
                    resource,
                    access,
                    derivation,
                    clock: clockFor(readings),
                    admission,
                    request,
                  }),
                ),
              readEnrollmentReceipt: () => Promise.resolve({ kind: 'none' }),
              cancelEnrollment: () => Promise.resolve({ kind: 'rejected', reason: 'unused' }),
              sessions,
              beginAuthenticatorRecovery: () =>
                Promise.resolve({ kind: 'rejected', reason: 'unused' }),
              recoverAuthenticator: () => Promise.resolve({ kind: 'rejected', reason: 'unused' }),
              readAuthenticatorRecoveryReceipt: () =>
                Promise.resolve({ kind: 'rejected', reason: 'unused' }),
              selectOwner: () => Promise.resolve({ kind: 'rejected', reason: 'unused' }),
            })({
              method: 'identity.authentication.begin',
              payload: {
                humanId: 'human-restart',
                clientPublicKey: Buffer.from(key).toString('base64url'),
              },
            }),
          );
          const status = yield* Effect.promise(() =>
            createProductionStatusReads({
              clock: clockFor(readings),
              readEnrollmentState: () => enrollment.readState(),
            }).readClock(),
          );
          const observation = yield* readTrustedTime(clockFor(readings));
          return { beforePublish, afterPublish, begun, completed, ceremony, status, observation };
        }),
      ),
    );
    expect(attemptCount(state.productDatabasePath)).toBe(0);
    expect(uncertain.beforePublish).toEqual({
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 60_000 },
    });
    expect(uncertain.afterPublish).toEqual(uncertain.beforePublish);
    expect(uncertain.begun).toEqual(uncertain.beforePublish);
    expect(uncertain.completed).toEqual(uncertain.beforePublish);
    expect(uncertain.ceremony.payload).toEqual(uncertain.beforePublish);
    expect(uncertain.status).toBe('clock_uncertain');
    expect(uncertain.observation.status).toBe('clock_uncertain');
    expect(forbiddenClockFields(uncertain.beforePublish)).toEqual([]);
    expect(forbiddenClockFields(uncertain.ceremony)).toEqual([]);
    readings.wall += 60_000;
    readings.mono += 60_000;
    const admitted = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openSqliteProductDatabase({
            databasePath: state.productDatabasePath,
            busyTimeoutMs: 100,
          });
          if (opened.kind !== 'healthy') throw new Error('product database is damaged');
          const admission = yield* acquireAuthenticationAdmissionController();
          return yield* createEnrollmentService({
            resource: opened,
            access: accessFor(opened),
            derivation,
            clock: clockFor(readings),
            admission,
          }).admit({ clientPublicKey: new Uint8Array(32).fill(7) });
        }),
      ),
    );
    expect(admitted.kind).toBe('admitted');
    expect(attemptCount(state.productDatabasePath)).toBe(1);
  });

  it('requires a fresh stability window before authentication can succeed after restart', async () => {
    const state = temporaryState();
    const readings = {
      wall: bootWall,
      mono: 4_000,
      epoch: 'login-boot-one',
      databasePath: state.productDatabasePath,
    };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activation = yield* activate({
            state,
            clock: clockFor(readings),
            instanceId: 'login-boot-one',
          });
          const resource = activation.resource;
          const access = accessFor(resource);
          yield* resource.write((context) =>
            Effect.sync(() => {
              commitEnrollmentHuman(context, {
                access,
                human: {
                  id: humanId('human-restart'),
                  displayName: 'Restart',
                  createdAt: '2026-09-25T00:00:00.000Z',
                },
              });
            }),
          );
          yield* commitEnrolledPassphrase({
            resource,
            access,
            derivation,
            humanId: humanId('human-restart'),
            secret,
          });
        }),
      ),
    );
    readings.epoch = 'login-boot-two';
    readings.mono = 25;
    readings.wall += 500;
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const clientPublicKey = rawPublicKey(publicKey);
    const refused = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const activation = yield* activate({
            state,
            clock: clockFor(readings),
            instanceId: 'login-boot-two',
          });
          const admission = yield* acquireAuthenticationAdmissionController();
          const owner = createIdentityOwner({
            resource: activation.resource,
            access: accessFor(activation.resource),
            derivation,
            clock: clockFor(readings),
            admission,
          });
          const sessions = yield* acquireHumanSessions({
            resource: activation.resource,
            access: accessFor(activation.resource),
            verifyPassphrase: (request) => owner.verifyPassphrase(request),
            clock: clockFor(readings),
            admissionEpoch: {
              epoch: activation.admissionEpoch.epoch,
              instanceId: String(activation.admissionEpoch.instanceId),
            },
            permittedScopes: ['audit:read', 'audit:verify'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          return yield* sessions.beginAuthentication({
            humanId: humanId('human-restart'),
            clientPublicKey,
          });
        }),
      ),
    );
    expect(refused).toEqual({
      kind: 'rejected',
      reason: 'clock-uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 60_000 },
    });
    readings.wall += 60_000;
    readings.mono += 60_000;
    const authenticated = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const opened = yield* openSqliteProductDatabase({
            databasePath: state.productDatabasePath,
            busyTimeoutMs: 100,
          });
          if (opened.kind !== 'healthy') throw new Error('product database is damaged');
          const access = accessFor(opened);
          yield* opened.write((context) =>
            Effect.sync(() => {
              access.execute(
                context,
                AUTHENTICATION_SETTINGS_PERSISTENCE_DEFINITION.createStatement,
              );
            }),
          );
          const admission = yield* acquireAuthenticationAdmissionController();
          const owner = createIdentityOwner({
            resource: opened,
            access,
            derivation,
            clock: clockFor(readings),
            admission,
          });
          const sessions = yield* acquireHumanSessions({
            resource: opened,
            access: accessFor(opened),
            verifyPassphrase: (request) => owner.verifyPassphrase(request),
            clock: clockFor(readings),
            admissionEpoch: { epoch: 2, instanceId: 'login-boot-two' },
            permittedScopes: ['audit:read', 'audit:verify'],
            appendAudit: () => {
              throw new Error('this harness never changes the session lifetime');
            },
          });
          const begun = yield* sessions.beginAuthentication({
            humanId: humanId('human-restart'),
            clientPublicKey,
          });
          if (begun.kind !== 'challenge') return begun;
          return yield* sessions.completeAuthentication({
            challengeId: begun.challengeId,
            passphrase: secret,
            signature: new Uint8Array(
              sign(
                null,
                Buffer.from(
                  authenticationChallengeSigningBytes({
                    challengeId: begun.challengeId,
                    challenge: begun.challenge,
                    humanId: 'human-restart',
                    admissionEpoch: 2,
                    runtimeInstanceId: 'login-boot-two',
                  }),
                ),
                privateKey,
              ),
            ),
          });
        }),
      ),
    );
    expect(authenticated.kind).toBe('authenticated');
  });
});
