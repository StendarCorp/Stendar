import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import {
  markTrustedTimeBehind,
  removeFinancialDatabases,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import {
  dependencies,
  recordStopAlone,
  venueB,
} from '../../../../control/tests/support/emergency-stop-fixtures.js';
import {
  idsNewestFirst,
  makeScopeUnclear,
  refuseEnding,
  stopEndingNothing,
  unreadableAtFirst,
  waitingActionsNewestFirst,
  withStops,
} from '../../../../control/tests/support/held-work-fixtures.js';
import { restrictionsTable } from '../../../../control/tests/support/stop-check.js';
import { daemonLogs } from './daemon-logs.js';

const warningsOfRounds = (harness: FinancialHarness) => {
  const { endHeldWork } = makeStoppedWork(dependencies(harness));
  return async () => {
    const logs = daemonLogs();
    await Effect.runPromise(endHeldWork.pipe(Effect.provide(logs.layer)));
    return logs.entries
      .filter(({ level }) => level === 'warn')
      .map(({ context }) => context['actionId']);
  };
};

afterEach(removeFinancialDatabases);

describe('warnings about work that a stop holds and that cannot be ended', () => {
  it('warns once about each action that it cannot end, however many rounds follow', async () => {
    await withStops(async (harness) => {
      const [first, second] = await waitingActionsNewestFirst(harness, 2);
      if (first === undefined || second === undefined) throw new Error('expected two actions');
      await refuseEnding(harness, first);
      await refuseEnding(harness, second);
      await stopEndingNothing(harness);
      const warningsOfRound = warningsOfRounds(harness);

      expect(await warningsOfRound()).toStrictEqual([first.record.id, second.record.id]);
      expect(await warningsOfRound()).toStrictEqual([]);
      expect(await warningsOfRound()).toStrictEqual([]);
    });
  });

  it('goes on in a later round when the waiting work could not be listed, and warns once until it can', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, 1);
      await stopEndingNothing(harness);
      const warningsOfRound = warningsOfRounds(harness);
      const hide = 'ALTER TABLE stendar_actions_records RENAME TO hidden_records';
      const show = 'ALTER TABLE hidden_records RENAME TO stendar_actions_records';

      await harness.execute(hide);
      expect(await warningsOfRound()).toHaveLength(1);
      expect(await warningsOfRound()).toHaveLength(0);
      await harness.execute(show);
      expect(await warningsOfRound()).toHaveLength(0);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([]);
      await harness.execute(hide);
      expect(await warningsOfRound()).toHaveLength(1);
      await harness.execute(show);
    });
  });

  it.each([
    ['before a round', 0, 0],
    ['during a round', 2, 2],
  ])(
    'warns once and tries no further action when the stops cannot be read %s, and ends the work once they can',
    async (_, readsThatWork, tried) => {
      await withStops(async (harness) => {
        const waiting = await waitingActionsNewestFirst(harness, 3);
        const ids = waiting.map(({ record }) => record.id);
        await stopEndingNothing(harness);
        const { access, resource } = harness;
        let readsLeft = readsThatWork;
        let writes = 0;
        const warningsOfRound = warningsOfRounds({
          ...harness,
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
          resource: {
            ...resource,
            write: (operation) => {
              writes += 1;
              return resource.write(operation);
            },
          },
        });

        expect(await warningsOfRound()).toStrictEqual([undefined]);
        expect(await warningsOfRound()).toStrictEqual([]);
        expect(writes).toBe(tried);
        readsLeft = Infinity;
        expect(await warningsOfRound()).toStrictEqual([]);
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
      });
    },
  );

  it.each([
    ['before a round', 0],
    ['during a round', 1],
  ])(
    'warns once and tries no further action when the clock gives no answer %s, and ends the work once it does',
    async (_, answersThatWork) => {
      await withStops(async (harness) => {
        const ids = (await waitingActionsNewestFirst(harness, 3)).map(({ record }) => record.id);
        await stopEndingNothing(harness);
        const { clock, resource } = harness;
        let answersLeft = answersThatWork;
        let writes = 0;
        const warningsOfRound = warningsOfRounds({
          ...harness,
          clock: {
            ...clock,
            wallClockNow: () =>
              Effect.suspend(() => {
                answersLeft -= 1;
                return answersLeft < 0 ? Effect.die(new Error('refused')) : clock.wallClockNow();
              }),
          },
          resource: {
            ...resource,
            write: (operation) => {
              writes += 1;
              return resource.write(operation);
            },
          },
        });

        expect(await warningsOfRound()).toStrictEqual([undefined]);
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(
          ids.slice(0, answersThatWork),
        );
        expect(writes).toBe(answersThatWork + 1);
        expect(await warningsOfRound()).toStrictEqual([]);
        answersLeft = Infinity;
        expect(await warningsOfRound()).toStrictEqual([]);
        expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
      });
    },
  );

  it('ends the work without a warning while the clock answers but is not trusted', async () => {
    await withStops(async (harness) => {
      const ids = (await waitingActionsNewestFirst(harness, 3)).map(({ record }) => record.id);
      await stopEndingNothing(harness);
      await markTrustedTimeBehind(harness);

      expect(await warningsOfRounds(harness)()).toStrictEqual([]);
      expect(await idsNewestFirst(harness, 'cancelled')).toStrictEqual(ids);
    });
  });

  it('leaves work that no stop holds, without a warning, when it could not be read at first', async () => {
    await withStops(async (harness) => {
      const [free] = await waitingActionsNewestFirst(harness, 1);
      await recordStopAlone(harness, { kind: 'connector', bindingId: venueB }, 'stop-key-1');
      const during = unreadableAtFirst(harness, Effect.void);

      expect(await warningsOfRounds(during.harness)()).toStrictEqual([]);

      expect([...during.refused]).toStrictEqual([free?.record.id]);
      expect(await idsNewestFirst(harness, 'awaiting_approval')).toStrictEqual([free?.record.id]);
    });
  });

  it('warns once, not for each action, while a stop cannot be read', async () => {
    await withStops(async (harness) => {
      await waitingActionsNewestFirst(harness, 3);
      const { id } = await stopEndingNothing(harness);
      await makeScopeUnclear(harness, id);
      const warningsOfRound = warningsOfRounds(harness);

      expect(await warningsOfRound()).toStrictEqual([undefined]);
      expect(await warningsOfRound()).toStrictEqual([]);
    });
  });
});
