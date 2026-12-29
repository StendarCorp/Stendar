import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import {
  removeFinancialDatabases,
  type FinancialHarness,
} from '../../../../control/tests/support/coordination-financial-harness.js';
import { dependencies } from '../../../../control/tests/support/emergency-stop-fixtures.js';
import {
  idsIn,
  makeScopeUnclear,
  refuseEnding,
  stopEndingNothing,
  waitingActions,
  withStops,
} from '../../../../control/tests/support/held-work-fixtures.js';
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
      const [first, second] = await waitingActions(harness, 2);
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
      await waitingActions(harness, 1);
      await stopEndingNothing(harness);
      const warningsOfRound = warningsOfRounds(harness);
      const hide = 'ALTER TABLE stendar_actions_records RENAME TO hidden_records';
      const show = 'ALTER TABLE hidden_records RENAME TO stendar_actions_records';

      await harness.execute(hide);
      expect(await warningsOfRound()).toHaveLength(1);
      expect(await warningsOfRound()).toHaveLength(0);
      await harness.execute(show);
      expect(await warningsOfRound()).toHaveLength(0);
      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([]);
      await harness.execute(hide);
      expect(await warningsOfRound()).toHaveLength(1);
      await harness.execute(show);
    });
  });

  it('warns once, not for each action, while a stop cannot be read', async () => {
    await withStops(async (harness) => {
      await waitingActions(harness, 3);
      const { id } = await stopEndingNothing(harness);
      await makeScopeUnclear(harness, id);
      const warningsOfRound = warningsOfRounds(harness);

      expect(await warningsOfRound()).toStrictEqual([undefined]);
      expect(await warningsOfRound()).toStrictEqual([]);
    });
  });
});
