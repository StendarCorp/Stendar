import { Effect } from 'effect';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { afterEach, describe, expect, it } from 'vitest';
import {
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  openWorld,
  prepareWorld,
  run,
  type World,
} from '../../../../control/tests/support/damaged-values-world.js';
import {
  dependencies,
  globalScope,
  grantHumanStop,
  human,
  iso,
  pendingAction,
  stopInput,
  workerInstance,
} from '../../../../control/tests/support/emergency-stop-fixtures.js';
import { createRuntimeLogger, daemonLogLayer } from '../../src/composition/daemon.js';
import { daemonLogs } from './daemon-logs.js';

afterEach(() => {
  removeFinancialDatabases();
});

describe('a damaged stored value that every pass meets again', () => {
  it.each([
    {
      what: 'the attempts of two actions',
      statement:
        "UPDATE stendar_actions_attempts SET execution_posture = 'live_rail' WHERE kind = 'submission'",
      pass: (world: World) => world.programs.reconciliation.reconcileOnce(world.prepared.fence),
      lines: 2,
    },
    {
      what: 'the end of the audit record',
      statement: 'UPDATE stendar_audit_chain_state SET next_ordinal = next_ordinal - 1',
      pass: (world: World) =>
        world.programs.worker.runActionWorkerPass({
          ...world.prepared.fence,
          instanceId: workerInstance,
          activatedAt: iso(financialStart + 1),
        }),
      lines: 1,
    },
  ])('is logged once per record: $what', async ({ statement, pass, lines }) => {
    const logs = daemonLogs();
    await openWorld(
      { prepared: await prepareWorld([]), signsIn: false },
      (world) => {
        world.db.resource.alter((database) => {
          database.exec(
            `PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON; ${statement}; PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON`,
          );
        });
      },
      async (world) => {
        world.db.logTo(logs.layer);
        for (let count = 0; count < 10; count += 1) {
          const program: Effect.Effect<unknown, unknown> = pass(world);
          await run(program.pipe(Effect.provide(logs.layer)));
        }
      },
    );

    expect(logs.entries).toHaveLength(lines);
  });
});

describe('a log that breaks while a stop cancels the waiting actions', () => {
  it('keeps no other action from being cancelled, and the stop from being answered', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      for (let count = 0; count < 3; count += 1) await pendingAction(harness);
      await harness.execute(
        "CREATE TRIGGER inject_storage_fault BEFORE UPDATE ON stendar_actions_records WHEN NEW.state = 'cancelled' AND NEW.rowid = (SELECT max(rowid) FROM stendar_actions_records) BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
      );
      let lines = 0;
      const breaking = daemonLogLayer(
        createRuntimeLogger(() => {
          lines += 1;
          throw new Error('the log is full');
        }),
        () => undefined,
      );

      const result = await Effect.runPromise(
        makeEmergencyStop(dependencies(harness))
          .emergencyStop(stopInput(human, globalScope, 'stop-key-1'))
          .pipe(Effect.provide(breaking)),
      );

      expect(lines).toBe(1);
      expect(result).toMatchObject({ kind: 'stopped', cancelledActionIds: null });
      expect(
        await harness.query('SELECT state FROM stendar_actions_records ORDER BY rowid'),
      ).toEqual([{ state: 'cancelled' }, { state: 'cancelled' }, { state: 'awaiting_approval' }]);
    });
  });
});
