import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  financialStart,
  removeFinancialDatabases,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  openWorld,
  prepareWorld,
  run,
  type World,
} from '../../../../control/tests/support/damaged-values-world.js';
import { iso, workerInstance } from '../../../../control/tests/support/emergency-stop-fixtures.js';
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
