import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionId } from '@stendar/control/actions';
import { createActionsOwner, transitionAction } from '@stendar/control/actions/assembly';
import { listActiveProposalAssignmentsForHuman } from '@stendar/control/authority/proposals/assembly';
import { matching } from '../../tests/matchers.js';
import {
  enrolledHuman,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agent,
  globalScope,
  grantHumanStop,
  human,
  installGlobalRoute,
  iso,
  propose,
  recordStopAlone,
  resume,
} from './support/emergency-stop-fixtures.js';
import { actionNumbersTable, damageStopFacts, restrictionsTable } from './support/stop-check.js';

const twoWaiting = (
  test: (harness: FinancialHarness, ids: readonly [ActionId, ActionId]) => Promise<void>,
) =>
  withFinancialDatabase(async (harness) => {
    await grantHumanStop(harness, globalScope);
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    await installGlobalRoute(harness);
    await recordStopAlone(harness, globalScope, 'stop-key-1');
    await resume(harness, globalScope, 'resume-key-1');
    const first = await propose(harness, agent, 'proposal-key-1');
    const second = await propose(harness, agent, 'proposal-key-2');
    await test(harness, [first.record.id, second.record.id]);
  });

const breakAStop = (harness: FinancialHarness) =>
  damageStopFacts(harness, `UPDATE ${restrictionsTable} SET event = 'x' WHERE event = ?`, ['stop']);

const breakTheNumberOf = (harness: FinancialHarness, id: string) =>
  damageStopFacts(
    harness,
    `UPDATE ${actionNumbersTable} SET accepted_after = 'x' WHERE action_id = ?`,
    [id],
  );

const shownBlockers = async (harness: FinancialHarness) => {
  const shown = await Effect.runPromise(
    createActionsOwner(harness).list(human, {
      cursor: null,
      states: ['awaiting_approval', 'denied'],
    }),
  );
  if (shown.kind !== 'listed') throw new Error(`expected a list ${shown.kind}`);
  return new Map(shown.actions.map(({ record, blocker }) => [record.id, blocker]));
};

const toDecide = (harness: FinancialHarness, access = harness.access) =>
  harness.write((context) => {
    const page = listActiveProposalAssignmentsForHuman(context, {
      access,
      humanId: enrolledHuman,
      cursor: null,
      limit: 100,
    });
    if (page.kind !== 'listed') throw new Error(`expected a page ${page.kind}`);
    return page.proposals.map(({ actionId }) => actionId);
  });

const cannotTell = {
  code: 'EMERGENCY_STOP_UNKNOWN',
  message: 'Stendar cannot tell whether an emergency stop holds this action, so it will not start',
};

afterEach(removeFinancialDatabases);

describe('work beside a record of the stops that cannot be read', () => {
  it('still shows the actions, and says of each waiting one that a stop may hold it', async () => {
    await twoWaiting(async (harness, [ended, waiting]) => {
      const { access } = harness;
      await harness.write((context) =>
        transitionAction(context, {
          access,
          actionId: ended,
          expectedVersion: 1,
          next: { state: 'denied', terminalCause: 'rejected', pendingReason: null },
          recordedAt: iso(0),
        }),
      );
      await breakAStop(harness);

      const blocker: unknown = matching.objectContaining(cannotTell);
      expect(await shownBlockers(harness)).toEqual(
        new Map<string, unknown>([
          [ended, null],
          [waiting, blocker],
        ]),
      );
      expect(
        await Effect.runPromise(createActionsOwner(harness).readSnapshot(human, waiting)),
      ).toMatchObject({
        kind: 'visible',
        action: { blocker },
      });
      expect(await propose(harness, agent, 'proposal-key-2')).toMatchObject({ blocker });
    });
  });

  it('offers nothing to decide, but fails', async () => {
    await twoWaiting(async (harness) => {
      await breakAStop(harness);

      await expect(toDecide(harness)).rejects.toMatchObject({
        _tag: 'StorageTransactionError',
        cause: { _tag: 'EmergencyStoredFactError', fact: 'restriction' },
      });
    });
  });

  it('hides no action behind an error that says nothing about the record', async () => {
    await twoWaiting(async (harness) => {
      const unexpected = new Error('unexpected');

      await expect(
        toDecide(harness, {
          ...harness.access,
          queryRows: (context, sql, values) => {
            if (sql.includes(restrictionsTable)) throw unexpected;
            return harness.access.queryRows(context, sql, values);
          },
        }),
      ).rejects.toBe(unexpected);
    });
  });

  it('leaves out only the action whose own number cannot be read', async () => {
    await twoWaiting(async (harness, [broken, free]) => {
      await breakTheNumberOf(harness, broken);

      expect(await toDecide(harness)).toEqual([free]);
      expect(await shownBlockers(harness)).toEqual(
        new Map<string, unknown>([
          [broken, matching.objectContaining(cannotTell)],
          [free, null],
        ]),
      );
    });
  });
});
