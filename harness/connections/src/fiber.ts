import { Cause, Effect } from 'effect';
import {
  logErrorTag,
  StorageTransactionError,
  sweepLog,
  type LogErrorTag,
  type ProductDatabaseResource,
} from '@stendar/control/resources';
import type { makeEnrollmentClaims } from './claim-programs.js';
import {
  CONNECTIONS_FIBER_IDLE_POLL_MILLISECONDS,
  OBSERVATION_CLOCK_RETRY_MILLISECONDS,
  type ConnectionId,
  type ConnectionsTrustedNow,
  type ConnectionsTrustedTime,
} from './index.js';
import { wallClockMilliseconds, type makeObservationRuns } from './observation-programs.js';
import { listDueObservations } from './observation-status.js';
import type { ConnectionsPersistenceAccess } from './persistence.js';
import { listActiveConnections } from './records.js';
import type { makeEnrollmentRequests } from './request-programs.js';
import type { SecretEffects } from './secret-effect-programs.js';

const secretEffectSweepMillisecondsDefault = 900_000;

interface Hold {
  readonly kind: ConnectionsTrustedNow['kind'];
  readonly untilMilliseconds: number;
}

const holdFrom = (readings: {
  readonly failure: ConnectionsTrustedNow;
  readonly iteration: ConnectionsTrustedNow;
}): Hold => {
  const { failure, iteration } = readings;
  const start = failure.kind === 'trusted' || iteration.kind !== 'trusted' ? failure : iteration;
  return {
    kind: start.kind,
    untilMilliseconds: wallClockMilliseconds(start) + OBSERVATION_CLOCK_RETRY_MILLISECONDS,
  };
};

export const CONNECTIONS_FIBER_SWEEP_LOG = sweepLog([
  'enrollment_requests',
  'enrollment_claims',
  'secret_effects',
]);

type ConnectionsFiberSweep = (typeof CONNECTIONS_FIBER_SWEEP_LOG.sweeps)[number];

interface FailureAnnotations {
  readonly connectionId?: ConnectionId;
  readonly sweep?: ConnectionsFiberSweep;
}

const loggingFailures = <A, E extends { readonly _tag: LogErrorTag }>(
  effect: Effect.Effect<A, E>,
  message: string,
  annotations: FailureAnnotations,
  holdBack: () => void = () => undefined,
): Effect.Effect<void> =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      const failure = Cause.squash(cause);
      const logged = CONNECTIONS_FIBER_SWEEP_LOG.annotate({
        ...annotations,
        error: logErrorTag(failure),
      });
      if (failure instanceof StorageTransactionError) {
        return Effect.logWarning(message).pipe(logged);
      }
      return Effect.sync(holdBack).pipe(Effect.andThen(Effect.logError(message)), logged);
    }),
  );

export const makeConnectionsFiber = (dependencies: {
  readonly resource: ProductDatabaseResource;
  readonly access: ConnectionsPersistenceAccess;
  readonly trustedTime: ConnectionsTrustedTime;
  readonly runs: ReturnType<typeof makeObservationRuns>;
  readonly requests: ReturnType<typeof makeEnrollmentRequests>;
  readonly claims: ReturnType<typeof makeEnrollmentClaims>;
  readonly secretEffects: Pick<SecretEffects, 'retryRemovals'>;
  readonly idlePollMilliseconds?: number;
  readonly secretEffectSweepMilliseconds?: number;
}): Effect.Effect<never> =>
  Effect.suspend(() => {
    const { resource, access, trustedTime, runs, requests, claims, secretEffects } = dependencies;
    const idlePollMilliseconds =
      dependencies.idlePollMilliseconds ?? CONNECTIONS_FIBER_IDLE_POLL_MILLISECONDS;
    const secretEffectSweepMilliseconds =
      dependencies.secretEffectSweepMilliseconds ?? secretEffectSweepMillisecondsDefault;
    let awaitingStartupRun: Set<ConnectionId> | null = null;
    let lastSweepMilliseconds = 0;
    const holds = new Map<ConnectionId, Hold>();

    const heldBack = (connectionId: ConnectionId, now: ConnectionsTrustedNow): boolean => {
      const hold = holds.get(connectionId);
      if (hold === undefined) return false;
      if (hold.kind === 'trusted' && now.kind !== 'trusted') return false;
      if (hold.kind === now.kind && wallClockMilliseconds(now) < hold.untilMilliseconds) {
        return true;
      }
      holds.delete(connectionId);
      return false;
    };

    const holdFromFailure = (connectionId: ConnectionId, iterationNow: ConnectionsTrustedNow) =>
      loggingFailures(
        resource.read((context) =>
          Effect.map(trustedTime(context), (failureNow) => {
            holds.set(connectionId, holdFrom({ failure: failureNow, iteration: iterationNow }));
          }),
        ),
        'connections fiber hold time read failed',
        { connectionId },
      );

    const observe = (connectionId: ConnectionId, now: ConnectionsTrustedNow) =>
      Effect.suspend(() => {
        if (heldBack(connectionId, now)) return Effect.void;
        let failed = false;
        return loggingFailures(
          runs
            .runOnce({ connectionId })
            .pipe(Effect.tap(() => Effect.sync(() => awaitingStartupRun?.delete(connectionId)))),
          'connections fiber observation run failed',
          { connectionId },
          () => {
            failed = true;
            holds.set(connectionId, holdFrom({ failure: now, iteration: now }));
          },
        ).pipe(
          Effect.andThen(
            Effect.suspend(() => (failed ? holdFromFailure(connectionId, now) : Effect.void)),
          ),
        );
      });

    const iteration = Effect.gen(function* () {
      const listed = awaitingStartupRun;
      const { now, due } = yield* resource.read((context) =>
        Effect.map(trustedTime(context), (now) => ({
          now,
          due:
            listed === null
              ? listActiveConnections(context, access)
              : listDueObservations(context, {
                  access,
                  nowMilliseconds: wallClockMilliseconds(now),
                }),
        })),
      );
      if (listed === null) {
        awaitingStartupRun = new Set(due);
        lastSweepMilliseconds = wallClockMilliseconds(now);
      } else {
        if (now.kind === 'trusted') {
          yield* loggingFailures(requests.expireDue(), 'connections fiber expiry sweep failed', {
            sweep: 'enrollment_requests',
          });
          yield* loggingFailures(claims.expireDue(), 'connections fiber expiry sweep failed', {
            sweep: 'enrollment_claims',
          });
        }
        const nowMilliseconds = wallClockMilliseconds(now);
        if (nowMilliseconds < lastSweepMilliseconds) lastSweepMilliseconds = nowMilliseconds;
        if (nowMilliseconds - lastSweepMilliseconds >= secretEffectSweepMilliseconds) {
          lastSweepMilliseconds = nowMilliseconds;
          yield* loggingFailures(
            secretEffects.retryRemovals(),
            'connections fiber secret effect sweep failed',
            { sweep: 'secret_effects' },
          );
        }
      }
      yield* Effect.forEach(
        new Set([...(awaitingStartupRun ?? []), ...due]),
        (connectionId) => observe(connectionId, now),
        { discard: true },
      );
    });

    return Effect.forever(
      loggingFailures(iteration, 'connections fiber iteration failed', {}).pipe(
        Effect.andThen(Effect.sleep(idlePollMilliseconds)),
      ),
    );
  });
