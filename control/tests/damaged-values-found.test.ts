import { Effect } from 'effect';
import { refreshTrustedTimeOnContext } from '@stendar/control/lifecycle/assembly';
import { afterEach, describe, expect, it } from 'vitest';
import {
  financialStart,
  removeFinancialDatabases,
} from './support/coordination-financial-harness.js';
import {
  openWorld,
  prepareWorld,
  run,
  type ItemName,
  type PreparedWorld,
  type World,
} from './support/damaged-values-world.js';
import {
  globalScope,
  human,
  iso,
  stopInput,
  workerInstance,
} from './support/emergency-stop-fixtures.js';

const HOUR = 3_600_000;
const BEYOND_SAFE = 2n ** 60n;

const itemOf = (prepared: PreparedWorld, name: ItemName) => {
  const item = prepared.items.find((candidate) => candidate.name === name);
  if (item === undefined) throw new Error(`no item ${name}`);
  return item;
};

const damage = (world: World, statement: string, ...values: readonly (bigint | string)[]) => {
  world.db.resource.alter((database) => {
    database.exec('PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF');
    expect(database.prepare(statement).run(...values).changes).toBeGreaterThan(0);
    database.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON');
    expect(database.pragma('quick_check', { simple: true })).toBe('ok');
  });
};

const workerPass = (world: World) =>
  world.programs.worker.runActionWorkerPass({
    ...world.prepared.fence,
    instanceId: workerInstance,
    activatedAt: iso(financialStart + 1),
  });

const tick = (world: World) =>
  run(
    world.db.resource.write((context) =>
      Effect.orDie(
        refreshTrustedTimeOnContext(context, { access: world.db.access, clock: world.db.clock }),
      ),
    ),
  );

const advance = (world: World, milliseconds: number) => {
  world.db.readings.wallClockMilliseconds += milliseconds;
  world.db.readings.monotonicMilliseconds += milliseconds;
};

const inWorld = (
  prepared: PreparedWorld,
  step: (world: World) => Promise<void>,
  before: (world: World) => void = () => undefined,
) => openWorld({ prepared, signsIn: false }, before, step);

afterEach(() => {
  removeFinancialDatabases();
});

describe('one stored value that reads wrong', () => {
  it.each(["'x'", '0', '9e15', "x'80'"])(
    'never makes a clock that was set back count as certain when the last certain time reads %s',
    async (value) => {
      await inWorld(await prepareWorld([]), async (world) => {
        advance(world, 48 * HOUR);
        await tick(world);
        damage(
          world,
          `UPDATE stendar_lifecycle_trusted_time_checkpoints SET last_trusted_wall_clock_milliseconds = ${value}`,
        );
        world.db.readings.wallClockMilliseconds -= 47.95 * HOUR;

        const seen: string[] = [];
        for (let count = 0; count < 4; count += 1) {
          advance(world, 50_000);
          seen.push((await tick(world)).observation.status);
        }
        await run(workerPass(world));

        expect(seen).toEqual(Array.from({ length: 4 }, () => 'clock_uncertain'));
        expect(world.venue.submitted).toEqual([]);
      });
    },
  );

  it('lets every later stop be recorded when one number of a stop reads as the highest first number', async () => {
    await inWorld(
      await prepareWorld([]),
      async (world) => {
        for (const key of ['first', 'second', 'third', 'fourth']) {
          const stopped = await run(
            world.programs.stop.emergencyStop(stopInput(human, globalScope, key)),
          );
          expect(stopped.kind).toBe('stopped');
        }
      },
      (world) => {
        damage(
          world,
          'UPDATE stendar_authority_emergency_restrictions SET sequence = ? WHERE sequence = (SELECT max(sequence) FROM stendar_authority_emergency_restrictions)',
          2n ** 52n,
        );
      },
    );
  });

  it('classifies the work after a restart when the hold for a restart cannot be read, and counts as held', async () => {
    await inWorld(await prepareWorld(['held for the restart']), async (world) => {
      damage(world, 'UPDATE stendar_actions_restart_hold SET version = ?', BEYOND_SAFE);

      const classified = await run(
        world.programs.restart.classifyAtStartup({ executionGeneration: 2 }),
      );

      expect(classified).toMatchObject({ reconciliationRequired: 2, restartHold: true });
    });
  });

  it('never starts a proposal that nobody decided when its state reads as scheduled', async () => {
    const prepared = await prepareWorld([]);
    const { actionId } = itemOf(prepared, 'damaged.waiting');
    await inWorld(prepared, async (world) => {
      damage(
        world,
        "UPDATE stendar_actions_records SET state = 'scheduled' WHERE id = ?",
        actionId,
      );

      await run(workerPass(world));

      expect(world.venue.submitted).not.toContain(actionId);
      expect(world.venue.submitted).toContain(itemOf(prepared, 'healthy.approved').actionId);
    });
  });

  it('repairs a count of clock jumps that cannot be read, once', async () => {
    await inWorld(await prepareWorld([]), async (world) => {
      damage(
        world,
        'UPDATE stendar_lifecycle_trusted_time_checkpoints SET discontinuity_count = ?',
        BEYOND_SAFE,
      );
      const seen: string[] = [];
      for (let count = 0; count < 4; count += 1) {
        advance(world, 30_000);
        seen.push((await tick(world)).observation.status);
      }

      expect(seen).toEqual(['clock_uncertain', 'clock_uncertain', 'trusted', 'trusted']);
    });
  });

  it('leaves out only the unfinished secret of a phone relay that cannot be read at a start', async () => {
    await inWorld(await prepareWorld([]), async (world) => {
      damage(world, "UPDATE stendar_authority_messaging_secret_effects SET state = 'intended'");
      damage(
        world,
        'UPDATE stendar_authority_messaging_secret_effects SET version = ? WHERE rowid = (SELECT min(rowid) FROM stendar_authority_messaging_secret_effects)',
        BEYOND_SAFE,
      );

      const recovered = await run(world.programs.phones.recoverAtStartup());

      expect(recovered).toEqual({ applied: 1, removed: 0, failed: 0 });
    });
  });

  it('classifies all other work after a restart when an index and its table name one action differently', async () => {
    const prepared = await prepareWorld([]);
    const { actionId } = itemOf(prepared, 'damaged.executing');
    const snapshot = Buffer.from(prepared.snapshot);
    const at = snapshot.indexOf(`${actionId}pln_`, 0, 'latin1') + actionId.length - 1;
    snapshot.writeUInt8(snapshot.readUInt8(at) ^ 1, at);

    await inWorld({ ...prepared, snapshot }, async (world) => {
      const classified = await run(
        world.programs.restart.classifyAtStartup({ executionGeneration: 2 }),
      );

      expect(classified).toMatchObject({ reconciliationRequired: 1, releasedClaims: 1 });
    });
  });
});
