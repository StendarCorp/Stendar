import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { listActiveProposalAssignmentsForHuman } from '@stendar/control/authority/proposals/assembly';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import { matching } from '../../tests/matchers.js';
import {
  enrolledHuman,
  financialStart,
  markTrustedTimeBehind,
  removeFinancialDatabases,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agent,
  dependencies,
  globalScope,
  installGlobalRoute,
  iso,
  propose,
  resume,
} from './support/emergency-stop-fixtures.js';
import {
  allowEnding,
  idsIn,
  makePlanUnreadable,
  makeScopeUnclear,
  recordStopAlone,
  refuseEnding,
  stopEndingNothing,
  waitingActions,
  withStops,
} from './support/held-work-fixtures.js';

const roundCap = 100;

const endingRounds = (harness: FinancialHarness) => {
  const { endHeldWork } = makeStoppedWork(dependencies(harness));
  return () => Effect.runPromise(endHeldWork);
};

afterEach(removeFinancialDatabases);

describe('ending the work that a stop holds', () => {
  it('ends what the stop left, once, and names the stop in the audit record', async () => {
    await withStops(async (harness) => {
      const [first, second] = await waitingActions(harness, 2);
      const { id: restrictionId } = await stopEndingNothing(harness);
      expect(await idsIn(harness, 'awaiting_approval')).toHaveLength(2);

      const endRound = endingRounds(harness);
      await endRound();
      await endRound();

      expect(await idsIn(harness, 'cancelled')).toStrictEqual([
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
      const [held] = await waitingActions(harness, 1);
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
      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([held?.record.id]);
      expect(await auditRecords()).toStrictEqual(records);
      expect(await auditChain()).toStrictEqual(chain);

      await endingRounds(harness)();
      expect(await idsIn(harness, 'cancelled')).toStrictEqual([held?.record.id]);
      expect(await auditRecords()).toHaveLength(records.length + 1);
    });
  });

  it('ends held work after a resume and leaves the work proposed since', async () => {
    await withStops(async (harness) => {
      const [held] = await waitingActions(harness, 1);
      await stopEndingNothing(harness);
      await resume(harness, globalScope, 'resume-key-1');
      const [proposedSince] = await waitingActions(harness, 1);

      await endingRounds(harness)();

      expect(await idsIn(harness, 'cancelled')).toStrictEqual([held?.record.id]);
      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([proposedSince?.record.id]);
    });
  });

  it('ends held work while the clock is not trusted', async () => {
    await withStops(async (harness) => {
      await waitingActions(harness, 1);
      await stopEndingNothing(harness);
      await markTrustedTimeBehind(harness);

      await endingRounds(harness)();

      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([]);
    });
  });

  it('looks at no more than its cap in a round and goes on where it left off', async () => {
    await withStops(async (harness) => {
      await waitingActions(harness, roundCap * 2 + 1);
      await stopEndingNothing(harness);
      const endRound = endingRounds(harness);

      const cancelled: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        await endRound();
        cancelled.push((await idsIn(harness, 'cancelled')).length);
      }

      expect(cancelled).toStrictEqual([roundCap, roundCap * 2, roundCap * 2 + 1]);
    });
  }, 60_000);

  it('reaches the work behind a full cap of actions that it cannot end, and tries those again in its next turn', async () => {
    await withStops(async (harness) => {
      const waiting = await waitingActions(harness, roundCap + 1);
      const refusing = waiting.slice(0, roundCap);
      for (const action of refusing) await refuseEnding(harness, action);
      await stopEndingNothing(harness);
      const endRound = endingRounds(harness);

      await endRound();
      expect(await idsIn(harness, 'cancelled')).toStrictEqual([]);
      await endRound();
      expect(await idsIn(harness, 'cancelled')).toStrictEqual([waiting.at(-1)?.record.id]);

      const [allowed] = refusing;
      if (allowed === undefined) throw new Error('expected a refusing action');
      await allowEnding(harness, allowed);
      await endRound();
      await endRound();
      expect(await idsIn(harness, 'cancelled')).toContain(allowed.record.id);
    });
  }, 60_000);

  it('ends an action whose plan cannot be read, unless only a connector stop could cover it', async () => {
    await withStops(async (harness) => {
      const [unreadable] = await waitingActions(harness, 1);
      if (unreadable === undefined) throw new Error('expected an action');
      await makePlanUnreadable(harness, unreadable);
      const endRound = endingRounds(harness);

      await stopEndingNothing(harness, { kind: 'connector', bindingId: 'venue-b' });
      await endRound();
      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([unreadable.record.id]);

      await recordStopAlone(harness, globalScope, 'stop-key-2', iso(financialStart));
      await endRound();
      expect(await idsIn(harness, 'cancelled')).toStrictEqual([unreadable.record.id]);
    });
  });

  it('leaves an action to a stop that surely covers it when the scope of another stop is unclear', async () => {
    await withStops(async (harness) => {
      const [held] = await waitingActions(harness, 1);
      const unclear = await stopEndingNothing(harness, {
        kind: 'connector',
        bindingId: 'venue-elsewhere',
      });
      await makeScopeUnclear(harness, unclear.id);
      const endRound = endingRounds(harness);

      await endRound();
      expect(await idsIn(harness, 'awaiting_approval')).toStrictEqual([held?.record.id]);

      await recordStopAlone(harness, globalScope, 'stop-key-2', iso(financialStart));
      await endRound();
      expect(await idsIn(harness, 'cancelled')).toStrictEqual([held?.record.id]);
    });
  });

  it('takes held work out of the list to approve before it is ended, and leaves room for other work', async () => {
    await withStops(async (harness) => {
      await installGlobalRoute(harness);
      await propose(harness, agent, 'proposal-key-1');
      await propose(harness, agent, 'proposal-key-2');
      await stopEndingNothing(harness);
      const listed = () =>
        harness.write((context) =>
          listActiveProposalAssignmentsForHuman(context, {
            access: harness.access,
            humanId: enrolledHuman,
            cursor: null,
            limit: 1,
          }),
        );
      expect(await listed()).toStrictEqual({ kind: 'listed', proposals: [], nextCursor: null });

      await resume(harness, globalScope, 'resume-key-1');
      const since = await propose(harness, agent, 'proposal-key-3');

      expect(await listed()).toMatchObject({
        kind: 'listed',
        proposals: [{ actionId: since.record.id }],
        nextCursor: null,
      });
    });
  });
});
