import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Effect, Exit, Fiber, Scheduler, Scope } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import {
  newDatabasePath,
  removeFinancialDatabases,
  withFinancialResource,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  claimScheduled,
  createStandingGrant,
  dependencies,
  globalScope,
  grantHumanStop,
  human,
  pendingAction,
  routedProposal,
  scheduledAction,
  startWorker,
  stop,
  stopInput,
} from './emergency-stop-fixtures.js';
import type { SqliteTestDatabase } from './sqlite-test-database.js';

type OpenResource = (
  databasePath: string,
) => Effect.Effect<SqliteTestDatabase, unknown, Scope.Scope>;

type Work = readonly Readonly<Record<string, unknown>>[];

const readWork = (harness: FinancialHarness): Promise<Work> =>
  harness.query(
    `SELECT id, state, terminal_cause,
      (SELECT group_concat(status) FROM stendar_authority_reservations WHERE action_id = action.id) AS reservations,
      (SELECT group_concat(status) FROM stendar_actions_claims WHERE action_id = action.id) AS claims,
      (SELECT group_concat(status) FROM stendar_authority_proposal_assignments WHERE action_id = action.id) AS assignments,
      (SELECT COUNT(*) FROM stendar_audit_records WHERE event_type = 'action.execution.ended' AND json_extract(evidence_json, '$.actionId') = action.id) AS records
    FROM stendar_actions_records AS action ORDER BY id`,
  );

const readStops = async (harness: FinancialHarness) => {
  const rows = await harness.query(
    `SELECT (SELECT COUNT(*) FROM stendar_authority_emergency_restrictions WHERE event = 'stop') AS stops,
      (SELECT COUNT(*) FROM stendar_audit_records WHERE event_type = 'authority.emergency.stopped') AS records`,
  );
  return { stops: Number(rows[0]?.stops), records: Number(rows[0]?.records) };
};

type Target = 'the request' | 'whatever is running';

const interruptAtStep = (wanted: number, target: Target) => {
  const inner = new Scheduler.MixedScheduler();
  let taken = 0;
  let request: Fiber.Fiber<unknown, unknown> | undefined;
  const scheduler: Scheduler.Scheduler = {
    executionMode: inner.executionMode,
    makeDispatcher: () => inner.makeDispatcher(),
    shouldYield: (running) => {
      request ??= running;
      const interrupted = target === 'the request' ? request : running;
      taken += 1;
      if (taken !== wanted) return inner.shouldYield(running);
      queueMicrotask(() => interrupted.interruptUnsafe());
      return true;
    },
  };
  return { scheduler, taken: () => taken };
};

type StoredFiles = readonly (readonly [suffix: string, content: Buffer])[];

const readFiles = (databasePath: string): StoredFiles =>
  ['', '-wal']
    .filter((suffix) => existsSync(`${databasePath}${suffix}`))
    .map((suffix) => [suffix, readFileSync(`${databasePath}${suffix}`)] as const);

const writeCopy = (files: StoredFiles): string => {
  const copy = newDatabasePath();
  for (const [suffix, content] of files) {
    writeFileSync(`${copy}${suffix}`, content, { mode: 0o600 });
  }
  return copy;
};

const finishedCancelling = (harness: FinancialHarness): Promise<void> =>
  vi.waitFor(
    async () => {
      const { stops } = await readStops(harness);
      const work = await readWork(harness);
      expect(stops === 0 || work.every(({ state }) => state === 'cancelled')).toBe(true);
    },
    { timeout: 10_000, interval: 1 },
  );

const stopInterrupted = (
  harness: FinancialHarness,
  { step, target }: { readonly step: number; readonly target: Target },
) =>
  Effect.gen(function* () {
    const cancelling = yield* Scope.make();
    const steps = interruptAtStep(step, target);
    const request = yield* Effect.forkChild(
      makeEmergencyStop({ ...dependencies(harness), cancelling })
        .emergencyStop(stopInput(human, globalScope, 'interrupted'))
        .pipe(Effect.provideService(Scheduler.Scheduler, steps.scheduler)),
    );
    yield* Fiber.await(request);
    if (target === 'the request') yield* Effect.promise(() => finishedCancelling(harness));
    yield* Scope.close(cancelling, Exit.void);
    return steps.taken();
  }).pipe(Effect.runPromise);

export const describeInterruptedStops = (storage: string, open: OpenResource): void => {
  describe(`an emergency stop interrupted on ${storage}`, () => {
    let prepared: StoredFiles = [];
    let untouched: Work = [];
    let ended: Work = [];
    let stepCount = 0;

    const onCopy = <A>(run: (harness: FinancialHarness) => Promise<A>): Promise<A> =>
      withFinancialResource({ open: open(writeCopy(prepared)), isSeeded: true }, run);

    beforeAll(async () => {
      const databasePath = newDatabasePath();
      await withFinancialResource(
        { open: open(databasePath), isSeeded: false },
        async (harness) => {
          await grantHumanStop(harness, globalScope);
          await routedProposal(harness);
          await pendingAction(harness);
          const fence = await startWorker(harness);
          await claimScheduled(
            harness,
            fence,
            await scheduledAction(harness, await createStandingGrant(harness)),
          );
          untouched = await readWork(harness);
        },
      );
      prepared = readFiles(databasePath);
      await onCopy(async (harness) => {
        stepCount = await stopInterrupted(harness, { step: 0, target: 'the request' });
        ended = await readWork(harness);
      });
    });

    afterAll(removeFinancialDatabases);

    it.each(['the request', 'whatever is running'] as const)(
      'ends each action completely or leaves it untouched, and lets the next stop end the rest, when %s is interrupted at any step',
      async (target) => {
        expect(untouched).toHaveLength(3);
        expect(ended.map(({ state, records }) => ({ state, records }))).toEqual(
          untouched.map(() => ({ state: 'cancelled', records: 1 })),
        );
        for (let step = 1; step <= stepCount; step += 1) {
          await onCopy(async (harness) => {
            await stopInterrupted(harness, { step, target });
            const { stops, records } = await readStops(harness);
            const work = await readWork(harness);
            const where = `step ${String(step)} of ${String(stepCount)}`;
            expect(records, where).toBe(stops);
            for (const [index, action] of work.entries()) {
              const allowed =
                stops === 0
                  ? [untouched[index]]
                  : target === 'the request'
                    ? [ended[index]]
                    : [untouched[index], ended[index]];
              expect(allowed, where).toContainEqual(action);
            }
            await expect(
              stop(harness, stopInput(human, globalScope, 'next')),
              where,
            ).resolves.toMatchObject({ kind: 'stopped', replayed: false });
            expect(await readWork(harness), where).toEqual(ended);
            expect(await readStops(harness), where).toEqual({
              stops: stops + 1,
              records: stops + 1,
            });
          });
        }
      },
      300_000,
    );
  });
};
