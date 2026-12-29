import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import { matching } from '../../tests/matchers.js';
import {
  markTrustedTimeBehind,
  removeFinancialDatabases,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  dependencies,
  globalScope,
  human,
  pendingAction,
  recordStopAlone,
  resume,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import {
  allowEnding,
  damageId,
  idsNewestFirst,
  makePlanUnreadable,
  makeScopeUnclear,
  refuseEnding,
  stopEndingNothing,
  unreadableAtFirst,
  waitingActionsNewestFirst,
  withStops,
} from './support/held-work-fixtures.js';
import { restrictionsTable } from './support/stop-check.js';

const roundCap = 100;
const connectorA = { kind: 'connector', bindingId: venueA } as const;
const connectorB = { kind: 'connector', bindingId: venueB } as const;

const endingRounds = (harness: FinancialHarness) => {
  const { endHeldWork } = makeStoppedWork(dependencies(harness));
  return () => Effect.runPromise(endHeldWork);
};

const refusingReadsOf = (
  { access }: FinancialHarness,
  refusedId: string,
): FinancialHarness['access'] => ({
  ...access,
  queryRows: (context, sql, parameters) => {
    if (parameters?.includes(refusedId) === true) throw new Error('refused');
    return access.queryRows(context, sql, parameters);
  },
});

const stopWithFirstReadsRefused = async (
  harness: FinancialHarness,
  whileItCancels: Effect.Effect<void> = Effect.void,
) => {
  const during = unreadableAtFirst(harness, whileItCancels);
  const answer = await stop(during.harness, stopInput(human, connectorA, 'stop-key-2'));
  return { answer, refused: [...during.refused] };
};

afterEach(removeFinancialDatabases);

describe('ending the work that a stop holds', () => {
  it('ends what the stop left, once, and names the stop in the audit record', async () => {
    await withStops(async (harness) => {
      const [first, second] = await waitingActionsNewestFirst(harness, 2);
      const { id: restrictionId } = await stopEndingNothing(harness);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toHaveLength(2);

      const endRound = endingRounds(harness);
      await endRound();
      await endRound();

      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([
        first?.record.id,
        second?.record.id,
      ]);
      const records = await harness.query(
        "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended'",
      );
      expect(
        records.map(({ evidence_json: json }): unknown => JSON.parse(String(json))),
      ).toStrictEqual(
        [first, second].map((action) =>
          matching.objectContaining({
            actionId: action?.record.id,
            state: 'cancelled',
            terminalCause: 'emergency_stop',
            restrictionId,
          }),
        ),
      );
    });
  });

  it('ends an action together with its audit record or not at all, and ends it in the next round', async () => {
    await withStops(async (harness) => {
      const [held] = await waitingActionsNewestFirst(harness, 1);
      await stopEndingNothing(harness);
      const auditChain = () => harness.query('SELECT * FROM stendar_audit_chain_state');
      const chain = await auditChain();
      const { resource, access } = harness;
      let refused = 0;
      const { endHeldWork } = makeStoppedWork({
        ...dependencies(harness),
        resource: {
          ...resource,
          write: (operation) =>
            resource.write((context) => {
              access.execute(context, 'COMMIT');
              return operation(context);
            }),
        },
        access: {
          ...access,
          execute: (context, sql, parameters) => {
            if (sql.startsWith('INSERT INTO stendar_audit_chain_state')) {
              refused += 1;
              throw new Error('refused');
            }
            access.execute(context, sql, parameters);
          },
        },
      });
      const auditRecords = () =>
        harness.query('SELECT id FROM stendar_audit_records ORDER BY ordinal');
      const records = await auditRecords();

      await Effect.runPromise(endHeldWork);

      expect(refused).toBe(1);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([held?.record.id]);
      expect(await auditRecords()).toStrictEqual(records);
      expect(await auditChain()).toStrictEqual(chain);

      await endingRounds(harness)();
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([held?.record.id]);
      expect(await auditRecords()).toHaveLength(records.length + 1);
    });
  });

  it('ends held work after a resume and leaves the work proposed since', async () => {
    await withStops(async (harness) => {
      const [held] = await waitingActionsNewestFirst(harness, 1);
      await stopEndingNothing(harness);
      await resume(harness, globalScope, 'resume-key-1');
      const [proposedSince] = await waitingActionsNewestFirst(harness, 1);

      await endingRounds(harness)();

      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([held?.record.id]);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([
        proposedSince?.record.id,
      ]);
    });
  });

  it('lets other work of the daemon run between two actions', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, 20);
      await stopEndingNothing(harness);
      const { endHeldWork } = makeStoppedWork(dependencies(harness));
      let turns = 0;

      await Effect.runPromise(
        Effect.raceFirst(
          endHeldWork,
          Effect.forever(
            Effect.andThen(
              Effect.sync(() => {
                turns += 1;
              }),
              Effect.yieldNow,
            ),
          ),
        ),
      );

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([]);
      expect(turns).toBeGreaterThan(1);
    });
  });

  it('ends held work while the clock is not trusted', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, 1);
      await stopEndingNothing(harness);
      await markTrustedTimeBehind(harness);

      await endingRounds(harness)();

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([]);
    });
  });

  it('looks at no more than its cap in a round and goes on where it left off', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, roundCap * 2 + 1);
      await stopEndingNothing(harness);
      const endRound = endingRounds(harness);

      const cancelled: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        await endRound();
        cancelled.push((await idsNewestFirst(harness, 'cancelled')).length);
      }

      expect(cancelled).toStrictEqual([roundCap, roundCap * 2, roundCap * 2 + 1]);
    });
  }, 60_000);

  it('reaches the work behind a full cap of actions that it cannot end, and tries those again in its next turn', async () => {
    await withStops(async (harness) => {
      const waiting = await waitingActionsNewestFirst(harness, roundCap + 1);
      const refusing = waiting.slice(0, roundCap);
      for (const action of refusing) await refuseEnding(harness, action);
      await stopEndingNothing(harness);
      const endRound = endingRounds(harness);

      await endRound();
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([]);
      await endRound();
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([waiting.at(-1)?.record.id]);

      const [allowed] = refusing;
      if (allowed === undefined) throw new Error('expected a refusing action');
      await allowEnding(harness, allowed);
      await endRound();
      await endRound();
      expect(await idsNewestFirst(harness, 'cancelled')).toContain(allowed.record.id);
    });
  }, 60_000);

  it('reaches the oldest work although a full round of new work arrives before every round', async () => {
    await withStops(async (harness) => {
      const oldest = await pendingAction(harness, { bindingId: venueA });
      const newWork = async (count: number) => {
        for (let index = 0; index < count; index += 1) {
          await pendingAction(harness, { bindingId: venueB });
        }
      };
      await newWork(roundCap - 1);
      const endRound = endingRounds(harness);
      await endRound();
      await recordStopAlone(harness, connectorA, 'stop-key-1');

      for (let round = 0; round < 4; round += 1) {
        await newWork(roundCap);
        await endRound();
      }

      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([oldest.record.id]);
    });
  }, 60_000);

  it('takes up the same page after a round that was cut short', async () => {
    await withStops(async (harness) => {
      const waiting = await waitingActionsNewestFirst(harness, roundCap + 1);
      await stopEndingNothing(harness);
      const { access } = harness;
      let readsLeft = 2;
      const { endHeldWork } = makeStoppedWork({
        ...dependencies(harness),
        access: {
          ...access,
          queryRows: (context, sql, parameters) => {
            if (sql.includes(`FROM ${restrictionsTable}`)) {
              readsLeft -= 1;
              if (readsLeft < 0) throw new Error('refused');
            }
            return access.queryRows(context, sql, parameters);
          },
        },
      });
      const ids = waiting.map(({ record }) => record.id);

      await Effect.runPromise(endHeldWork);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids.slice(0, 1));
      readsLeft = Infinity;
      await Effect.runPromise(endHeldWork);

      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
    });
  }, 60_000);

  it('leaves an action whose connector cannot be read, and ends the others', async () => {
    await withStops(async (harness) => {
      const [unreadable, held] = await waitingActionsNewestFirst(harness, 2);
      if (unreadable === undefined) throw new Error('expected an action');
      await makePlanUnreadable(harness, unreadable);
      await stopEndingNothing(harness);

      await endingRounds(harness)();

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([
        unreadable.record.id,
      ]);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([held?.record.id]);
    });
  });

  it('leaves an action that cannot be read, ends the others on both sides and on the next page, and ends it once it can be read', async () => {
    await withStops(async (harness) => {
      const ids = (await waitingActionsNewestFirst(harness, roundCap + 1)).map(
        ({ record }) => record.id,
      );
      const refused = ids[1];
      if (refused === undefined) throw new Error('expected an action');
      await stopEndingNothing(harness);
      const others = ids.filter((id) => id !== refused);
      let access = refusingReadsOf(harness, refused);
      const { endHeldWork } = makeStoppedWork({
        ...dependencies(harness),
        access: {
          execute: (context, sql, parameters) => access.execute(context, sql, parameters),
          queryRows: (context, sql, parameters) => access.queryRows(context, sql, parameters),
        },
      });

      await Effect.runPromise(endHeldWork);
      await Effect.runPromise(endHeldWork);

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([refused]);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(others);

      ({ access } = harness);
      await Effect.runPromise(endHeldWork);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
    });
  }, 60_000);

  it('answers a stop with the others and says that more may wait when one action cannot be read', async () => {
    await withStops(async (harness) => {
      const ids = (await waitingActionsNewestFirst(harness, 3)).map(({ record }) => record.id);
      const refused = ids[1];
      if (refused === undefined) throw new Error('expected an action');
      const { emergencyStop } = makeEmergencyStop({
        ...dependencies(harness),
        access: refusingReadsOf(harness, refused),
      });

      expect(
        await Effect.runPromise(emergencyStop(stopInput(human, globalScope, 'stop-key-1'))),
      ).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: ids.filter((id) => id !== refused),
        coversUnlistedActions: true,
      });
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([refused]);
    });
  });

  it.each([['the stops cannot be read'], ['the clock gives no answer']])(
    'names no action and says that more may wait when %s after its first cancellation, and the loop ends the rest',
    async (failure) => {
      await withStops(async (harness) => {
        const ids = (await waitingActionsNewestFirst(harness, 3)).map(({ record }) => record.id);
        const { access, clock } = harness;
        let isRefusing = false;
        const refuses = (what: string) => isRefusing && failure === what;
        const { emergencyStop } = makeEmergencyStop({
          ...dependencies(harness),
          access: {
            execute: (context, sql, parameters) => {
              access.execute(context, sql, parameters);
              if (sql === 'RELEASE ended_action') isRefusing = true;
            },
            queryRows: (context, sql, parameters) => {
              if (refuses('the stops cannot be read') && sql.includes(`FROM ${restrictionsTable}`))
                throw new Error('refused');
              return access.queryRows(context, sql, parameters);
            },
          },
          clock: {
            ...clock,
            wallClockNow: () =>
              Effect.suspend(() =>
                refuses('the clock gives no answer')
                  ? Effect.die(new Error('refused'))
                  : clock.wallClockNow(),
              ),
          },
        });

        const answer = await Effect.runPromise(
          emergencyStop(stopInput(human, globalScope, 'stop-key-1')),
        );

        expect(answer).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: [],
          coversUnlistedActions: true,
        });
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids.slice(0, 1));
        expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual(ids.slice(1));
        await endingRounds(harness)();
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
      });
    },
  );

  it.each([
    ['still waits', false],
    ['was ended by the loop meanwhile', true],
  ])(
    'names the work that it covers and not what only another stop holds, when neither could be read at first and it %s',
    async (_, loopRuns) => {
      await withStops(async (harness) => {
        const other = await pendingAction(harness, { bindingId: venueB });
        const own = await pendingAction(harness, { bindingId: venueA });
        await recordStopAlone(harness, connectorB, 'stop-key-1');
        const { endHeldWork } = makeStoppedWork(dependencies(harness));

        const { answer, refused } = await stopWithFirstReadsRefused(
          harness,
          loopRuns ? endHeldWork : Effect.void,
        );

        expect(answer).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: [own.record.id],
          coversUnlistedActions: false,
        });
        expect(refused).toStrictEqual([own.record.id, other.record.id]);
        await Effect.runPromise(endHeldWork);
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([
          own.record.id,
          other.record.id,
        ]);
      });
    },
  );

  it('ends and names its own work with the answer, however much work of other stops waits before it', async () => {
    await withStops(async (harness) => {
      for (let index = 0; index <= roundCap; index += 1) {
        await pendingAction(harness, { bindingId: venueB });
      }
      const own = await pendingAction(harness, { bindingId: venueA });
      await recordStopAlone(harness, connectorB, 'stop-key-1');

      expect(await stop(harness, stopInput(human, connectorA, 'stop-key-2'))).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [own.record.id],
        coversUnlistedActions: false,
      });
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([own.record.id]);
    });
  });

  it('leaves work that no stop holds, and does not name it, when it could not be read at first', async () => {
    await withStops(async (harness) => {
      const free = await pendingAction(harness, { bindingId: venueB });

      const { answer, refused } = await stopWithFirstReadsRefused(harness);

      expect(refused).toStrictEqual([free.record.id]);
      expect(answer).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [],
        coversUnlistedActions: false,
      });
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([free.record.id]);
    });
  });

  it('finds each page by its place in the index of a state, so it reads no other waiting or finished work', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, 1);
      await stopEndingNothing(harness);
      const { access } = harness;
      const searches = new Map<string, Parameters<typeof access.queryRows>[2]>();
      const { endHeldWork } = makeStoppedWork({
        ...dependencies(harness),
        access: {
          ...access,
          queryRows: (context, sql, parameters) => {
            if (/ FROM stendar_actions_records .* LIMIT \?/u.test(sql)) {
              searches.set(sql, parameters);
            }
            return access.queryRows(context, sql, parameters);
          },
        },
      });
      await Effect.runPromise(endHeldWork);

      const [search, ...others] = searches;
      if (search === undefined) throw new Error('expected a search');
      expect(others).toStrictEqual([]);
      const [sql, parameters] = search;
      await harness.execute('ANALYZE');
      await harness.execute(
        "UPDATE sqlite_stat1 SET stat = '100000 99900' WHERE idx = 'stendar_actions_records_state'",
      );
      await harness.execute('ANALYZE sqlite_schema');
      const plan = await harness.query(`EXPLAIN QUERY PLAN ${sql}`, parameters);
      const byPlace =
        'SEARCH stendar_actions_records USING INDEX stendar_actions_records_state (state=? AND rowid<?)';
      expect(
        plan
          .map(({ detail }) => String(detail))
          .filter((detail) => detail.includes('stendar_actions_records')),
      ).toStrictEqual([byPlace, byPlace]);
    });
  });

  it('ends the others when the ID of a waiting action is damaged', async () => {
    await withStops(async (harness) => {
      const [damaged, held] = await waitingActionsNewestFirst(harness, 2);
      if (damaged === undefined) throw new Error('expected an action');
      await stopEndingNothing(harness);
      await damageId(harness, damaged);

      await endingRounds(harness)();

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual(['a damaged ID']);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual([held?.record.id]);
    });
  });

  it('names an action that the loop ended while a stop was still cancelling', async () => {
    await withStops(async (harness) => {
      const waiting = await waitingActionsNewestFirst(harness, 2);
      const { resource } = harness;
      const { endHeldWork } = makeStoppedWork(dependencies(harness));
      const stopsIn = () =>
        harness.query(
          "SELECT id FROM stendar_authority_emergency_restrictions WHERE event = 'stop'",
        );
      const write: typeof resource.write = (operation) =>
        Effect.gen(function* () {
          if ((yield* Effect.promise(stopsIn)).length === 1) yield* endHeldWork;
          return yield* resource.write(operation);
        });
      const { emergencyStop } = makeEmergencyStop({
        ...dependencies(harness),
        resource: { ...resource, write },
      });

      expect(
        await Effect.runPromise(emergencyStop(stopInput(human, globalScope, 'stop-key-1'))),
      ).toMatchObject({
        cancelledActionIds: waiting.map(({ record }) => record.id),
        coversUnlistedActions: false,
      });
      expect(
        await harness.query(
          "SELECT id FROM stendar_audit_records WHERE event_type = 'action.execution.ended'",
        ),
      ).toHaveLength(2);
    });
  });

  it('ends nothing while a stop cannot be read', async () => {
    await withStops(async (harness) => {
      const [held] = await waitingActionsNewestFirst(harness, 1);
      const { id } = await stopEndingNothing(harness);
      await makeScopeUnclear(harness, id);

      await endingRounds(harness)();

      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([held?.record.id]);
    });
  });
});
