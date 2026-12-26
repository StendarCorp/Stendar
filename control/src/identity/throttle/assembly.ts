import { RefusedValueError } from '../../contracts/index.js';
import { randomUUID } from 'node:crypto';
import { Deferred, Effect, Queue, Semaphore, type Scope } from 'effect';
import { z } from 'zod';
import {
  damaged,
  storedColumn,
  storedRecord,
  type ProductDatabaseResource,
  type StorageTransactionError,
  type TransactionContext,
  type TrustedClockResource,
} from '../../resources/index.js';
import type { HumanId } from '../index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';

export const AUTHENTICATION_THROTTLE_FACT_ID = 'identity.authentication-throttle' as const;

export const AUTHENTICATION_THROTTLE_PERSISTENCE_DEFINITION = {
  factId: AUTHENTICATION_THROTTLE_FACT_ID,
  tableName: 'stendar_identity_authentication_throttle',
  createStatement:
    'CREATE TABLE IF NOT EXISTS stendar_identity_authentication_throttle (human_id TEXT PRIMARY KEY REFERENCES stendar_identity_humans(id), failed_attempt_count INTEGER NOT NULL CHECK (failed_attempt_count >= 0), not_before_milliseconds INTEGER, admission_version INTEGER NOT NULL CHECK (admission_version >= 0), admitted_version INTEGER, admitted_epoch TEXT)',
} as const;

type AdmissionToken = { readonly epoch: string; readonly version: number };

export type ThrottleAdmission =
  | { readonly kind: 'admitted'; readonly token: AdmissionToken }
  | { readonly kind: 'cooldown'; readonly notBefore: number };

export type VerificationCompletion =
  | 'success'
  | 'wrong-secret'
  | 'dependency-failure'
  | 'credential-stale';

interface CredentialPermit {
  readonly semaphore: Semaphore.Semaphore;
  references: number;
}

export interface AuthenticationAdmissionController {
  readonly withCredentialAdmission: <A, E, R>(
    id: HumanId,
    operation: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly runDerivation: <A>(
    operation: Effect.Effect<A>,
  ) => Effect.Effect<A | { readonly kind: 'admission-limited' }>;
  readonly runDetached: <A, E, R>(operation: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const acquireAuthenticationAdmissionController = (): Effect.Effect<
  AuthenticationAdmissionController,
  never,
  Scope.Scope
> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const credentialPermits = new Map<HumanId, CredentialPermit>();
      const derivationPermit = Semaphore.makeUnsafe(1);
      const derivationAdmissions = Semaphore.makeUnsafe(9);
      const derivationQueue = Effect.runSync(Queue.dropping<symbol>(8));
      const queuedDerivation = Symbol('queued-derivation');
      const jobs = new Set<Deferred.Deferred<void>>();
      let accepting = true;
      const withCredentialAdmission = <A, E, R>(
        id: HumanId,
        operation: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, R> =>
        Effect.suspend(() => {
          const entry = credentialPermits.get(id) ?? {
            semaphore: Semaphore.makeUnsafe(1),
            references: 0,
          };
          entry.references += 1;
          credentialPermits.set(id, entry);
          return Effect.ensuring(
            entry.semaphore.withPermit(operation),
            Effect.sync(() => {
              entry.references -= 1;
              if (entry.references === 0) credentialPermits.delete(id);
            }),
          );
        });
      const runDetached = <A, E, R>(operation: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (!accepting) return yield* Effect.interrupt;
            const completed = Deferred.makeUnsafe<A, E>();
            const drained = Deferred.makeUnsafe<void>();
            jobs.add(drained);
            yield* Effect.forkDetach(
              Deferred.into(
                Effect.ensuring(
                  operation,
                  Effect.andThen(
                    Effect.sync(() => {
                      jobs.delete(drained);
                    }),
                    Deferred.succeed(drained, undefined),
                  ),
                ),
                completed,
              ),
              { uninterruptible: true },
            );
            return yield* restore(Deferred.await(completed));
          }),
        );
      const runDerivation = <A>(
        operation: Effect.Effect<A>,
      ): Effect.Effect<A | { readonly kind: 'admission-limited' }> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (!accepting) return { kind: 'admission-limited' } as const;
            const admitted = yield* Semaphore.takeIfAvailable(derivationAdmissions, 1);
            if (!admitted) return { kind: 'admission-limited' } as const;
            const running = yield* Semaphore.takeIfAvailable(derivationPermit, 1);
            if (running) {
              return yield* Effect.ensuring(
                restore(operation),
                Effect.andThen(
                  Semaphore.release(derivationPermit, 1),
                  Semaphore.release(derivationAdmissions, 1),
                ),
              );
            }
            const queued = yield* Queue.offer(derivationQueue, queuedDerivation);
            if (!queued) {
              yield* Semaphore.release(derivationAdmissions, 1);
              return { kind: 'admission-limited' } as const;
            }
            return yield* Effect.ensuring(
              Effect.gen(function* () {
                yield* Semaphore.take(derivationPermit, 1);
                yield* Queue.take(derivationQueue);
                return yield* restore(operation);
              }),
              Effect.andThen(
                Semaphore.release(derivationPermit, 1),
                Semaphore.release(derivationAdmissions, 1),
              ),
            );
          }),
        );
      return {
        withCredentialAdmission,
        runDerivation,
        runDetached,
        close: () =>
          Effect.gen(function* () {
            accepting = false;
            yield* Effect.all([...jobs].map(Deferred.await), { concurrency: 'unbounded' });
          }),
      };
    }),
    (controller) => controller.close(),
  );

const countOfRow = storedColumn('count', 'count', z.number().int().nonnegative());

const failedAttemptCountOfRow = storedColumn('user', 'failed_attempt_count', z.number());

const admissionTokenFromRow = storedRecord('user', (row): AdmissionToken => {
  if (typeof row.admitted_version !== 'number' || typeof row.admitted_epoch !== 'string') {
    throw new RefusedValueError('credential verification admission token is invalid');
  }
  return { epoch: row.admitted_epoch, version: row.admitted_version };
});

const admissionStateFromRow = storedRecord(
  'user',
  (row): { readonly notBefore: number | null; readonly version: number } => {
    if (row.not_before_milliseconds !== null && typeof row.not_before_milliseconds !== 'number') {
      throw new RefusedValueError('credential verification cooldown is invalid');
    }
    if (typeof row.admission_version !== 'number') {
      throw new RefusedValueError('credential verification admission version is missing');
    }
    return { notBefore: row.not_before_milliseconds, version: row.admission_version };
  },
);

export const createAuthenticationThrottle = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess;
  readonly clock: TrustedClockResource;
  readonly admission: AuthenticationAdmissionController;
  readonly runtimeEpoch?: string;
}) => {
  const readTrustedNow = Effect.gen(function* () {
    const now = yield* input.clock.wallClockNow();
    const checkpoint = yield* Effect.option(input.clock.readCheckpoint());
    const recorded = checkpoint._tag === 'None' ? null : checkpoint.value;
    return {
      now,
      clockUncertain: recorded === null || recorded.status === 'clock_uncertain',
    };
  });
  const recordFailedAttempt = (
    context: TransactionContext,
    id: HumanId,
    token: AdmissionToken,
    now: number,
  ): void => {
    const row = input.access.queryRows(
      context,
      'SELECT failed_attempt_count FROM stendar_identity_authentication_throttle WHERE human_id = ?',
      [id],
    ).first;
    if (row === undefined) {
      throw damaged(context, 'user', new TypeError('credential verification admission is missing'));
    }
    const failedAttemptCount = failedAttemptCountOfRow(row) + 1;
    const delay =
      failedAttemptCount < 3 ? null : Math.min(1_000 * 2 ** (failedAttemptCount - 3), 15 * 60_000);
    input.access.execute(
      context,
      'UPDATE stendar_identity_authentication_throttle SET failed_attempt_count = ?, not_before_milliseconds = ?, admitted_version = NULL, admitted_epoch = NULL WHERE human_id = ? AND admitted_version = ? AND admitted_epoch = ?',
      [failedAttemptCount, delay === null ? null : now + delay, id, token.version, token.epoch],
    );
  };
  const completeAdmission = (
    id: HumanId,
    token: AdmissionToken,
    result: VerificationCompletion,
  ): Effect.Effect<void, StorageTransactionError> =>
    Effect.flatMap(input.clock.wallClockNow(), (now) =>
      input.resource.write((context) =>
        Effect.sync(() => {
          if (result === 'wrong-secret') {
            recordFailedAttempt(context, id, token, now);
          } else if (result === 'success') {
            input.access.execute(
              context,
              'UPDATE stendar_identity_authentication_throttle SET failed_attempt_count = 0, not_before_milliseconds = NULL, admitted_version = NULL, admitted_epoch = NULL WHERE human_id = ? AND admitted_version = ? AND admitted_epoch = ?',
              [id, token.version, token.epoch],
            );
          } else {
            input.access.execute(
              context,
              'UPDATE stendar_identity_authentication_throttle SET admitted_version = NULL, admitted_epoch = NULL WHERE human_id = ? AND admitted_version = ? AND admitted_epoch = ?',
              [id, token.version, token.epoch],
            );
          }
          const changes = input.access
            .queryRows(context, 'SELECT changes() AS count')
            .only(countOfRow);
          if (changes !== 1) {
            throw new TypeError('credential verification completion token is stale');
          }
        }),
      ),
    );
  const epoch = input.runtimeEpoch ?? randomUUID();
  const admit = (id: HumanId): Effect.Effect<ThrottleAdmission, StorageTransactionError> =>
    Effect.uninterruptible(
      Effect.flatMap(readTrustedNow, ({ now, clockUncertain }) =>
        input.resource.write((context) =>
          Effect.sync(() => {
            input.access.execute(
              context,
              'INSERT INTO stendar_identity_authentication_throttle (human_id, failed_attempt_count, not_before_milliseconds, admission_version, admitted_version, admitted_epoch) VALUES (?, 0, NULL, 0, NULL, NULL) ON CONFLICT (human_id) DO NOTHING',
              [id],
            );
            const leftover = input.access.queryRows(
              context,
              'SELECT admitted_version, admitted_epoch FROM stendar_identity_authentication_throttle WHERE human_id = ? AND admitted_epoch IS NOT NULL AND admitted_epoch != ?',
              [id, epoch],
            ).first;
            if (leftover !== undefined) {
              recordFailedAttempt(context, id, admissionTokenFromRow(leftover), now);
            }
            const { notBefore, version } = input.access
              .queryRows(
                context,
                'SELECT not_before_milliseconds, admission_version FROM stendar_identity_authentication_throttle WHERE human_id = ?',
                [id],
              )
              .only(admissionStateFromRow);
            if (notBefore !== null && (clockUncertain || now < notBefore)) {
              return { kind: 'cooldown', notBefore } as const;
            }
            input.access.execute(
              context,
              'UPDATE stendar_identity_authentication_throttle SET admission_version = admission_version + 1, admitted_version = admission_version + 1, admitted_epoch = ? WHERE human_id = ? AND admission_version = ? AND admitted_version IS NULL',
              [epoch, id, version],
            );
            const changes = input.access
              .queryRows(context, 'SELECT changes() AS count')
              .only(countOfRow);
            return changes === 1
              ? ({
                  kind: 'admitted',
                  token: { epoch, version: version + 1 },
                } as const)
              : ({ kind: 'cooldown', notBefore: now } as const);
          }),
        ),
      ),
    );
  return {
    withCredentialAdmission: <A, E, R>(
      id: HumanId,
      operation: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> => input.admission.withCredentialAdmission(id, operation),
    runDerivation: input.admission.runDerivation,
    finishAdmission: <A, E, R>(
      id: HumanId,
      operation: Effect.Effect<
        { readonly value: A; readonly completion: VerificationCompletion },
        E,
        R
      >,
    ): Effect.Effect<
      A | Extract<ThrottleAdmission, { readonly kind: 'cooldown' }>,
      E | StorageTransactionError,
      R
    > =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const admission = yield* admit(id);
          if (admission.kind === 'cooldown') return admission;
          const token = admission.token;
          const completed = Deferred.makeUnsafe<A, E | StorageTransactionError>();
          let admissionCompleted = false;
          yield* Effect.forkDetach(
            Deferred.into(
              input.admission.runDetached(
                Effect.ensuring(
                  Effect.flatMap(operation, ({ value, completion }) =>
                    Effect.as(
                      Effect.tap(completeAdmission(id, token, completion), () =>
                        Effect.sync(() => {
                          admissionCompleted = true;
                        }),
                      ),
                      value,
                    ),
                  ),
                  Effect.suspend(() =>
                    admissionCompleted
                      ? Effect.void
                      : Effect.ignore(completeAdmission(id, token, 'dependency-failure')),
                  ),
                ),
              ),
              completed,
            ),
            { uninterruptible: true },
          );
          return yield* restore(Deferred.await(completed));
        }),
      ),
    admit,
    complete: completeAdmission,
  };
};
