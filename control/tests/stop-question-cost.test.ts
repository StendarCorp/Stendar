import { afterEach, describe, expect, it } from 'vitest';
import { listActiveProposalAssignmentsForHuman } from '@stendar/control/authority/proposals/assembly';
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
  installGlobalRoute,
  propose,
  recordStopAlone,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';

const pageLimit = 5;
const elsewhere = { kind: 'connector', bindingId: venueB } as const;

const withStops = (test: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await grantHumanStop(harness, globalScope);
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    await installGlobalRoute(harness);
    await test(harness);
  });

const readsForAPage = async (harness: FinancialHarness) => {
  const reads = { stops: 0, plans: 0, lists: 0 };
  const page = await harness.write((context) =>
    listActiveProposalAssignmentsForHuman(context, {
      access: {
        ...harness.access,
        queryRows: (current, sql, parameters) => {
          if (sql.includes('stendar_authority_emergency_restrictions')) reads.stops += 1;
          if (sql.includes('stendar_actions_plans')) reads.plans += 1;
          if (sql.includes('stendar_authority_proposal_assignments')) reads.lists += 1;
          return harness.access.queryRows(current, sql, parameters);
        },
      },
      humanId: enrolledHuman,
      cursor: null,
      limit: pageLimit,
    }),
  );
  if (page.kind !== 'listed') throw new Error(`expected a page ${page.kind}`);
  expect(page.proposals).toHaveLength(pageLimit);
  return reads;
};

const proposeMore = async (
  harness: FinancialHarness,
  name: string,
  count: number,
  bindingId = venueA,
) => {
  for (let index = 0; index < count; index += 1) {
    await propose(harness, agent, `${name}-${String(index)}`, bindingId);
  }
};

afterEach(removeFinancialDatabases);

describe('what a page of the proposals to decide reads', () => {
  it('reads the stops once and one plan for each proposal it looks at, however many wait behind the page', async () => {
    await withStops(async (harness) => {
      await recordStopAlone(harness, elsewhere, 'stop-key-1');
      await proposeMore(harness, 'first', pageLimit * 6);

      expect(await readsForAPage(harness)).toEqual({ stops: 1, plans: pageLimit + 1, lists: 1 });
    });
  });

  it('fills the page with the free proposals behind many held ones, reads the stops once, and reads on in large steps', async () => {
    await withStops(async (harness) => {
      await proposeMore(harness, 'free', pageLimit);
      harness.readings.wallClockMilliseconds += 1_000;
      harness.readings.monotonicMilliseconds += 1_000;
      await proposeMore(harness, 'held', 120, venueB);
      await recordStopAlone(harness, elsewhere, 'stop-key-1');

      expect(await readsForAPage(harness)).toEqual({
        stops: 1,
        plans: pageLimit + 120,
        lists: 3,
      });
    });
  });
});
