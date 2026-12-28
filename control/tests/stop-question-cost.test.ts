import SqliteDatabase from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import { listActiveProposalAssignmentsForHuman } from '@stendar/control/authority/proposals/assembly';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agent,
  installGlobalRoute,
  iso,
  propose,
  resume,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import { recordStopAlone, withStops } from './support/held-work-fixtures.js';

const pageLimit = 5;
const here = { kind: 'connector', bindingId: venueA } as const;
const elsewhere = { kind: 'connector', bindingId: venueB } as const;

const plansReadForAPage = async (harness: FinancialHarness): Promise<number> => {
  const statements: { readonly sql: string; readonly parameters: readonly unknown[] }[] = [];
  const page = await harness.write((context) =>
    listActiveProposalAssignmentsForHuman(context, {
      access: {
        ...harness.access,
        queryRows: (current, sql, parameters = []) => {
          statements.push({ sql, parameters });
          return harness.access.queryRows(current, sql, parameters);
        },
      },
      humanId: enrolledHuman,
      cursor: null,
      limit: pageLimit,
    }),
  );
  if (page.kind !== 'listed') throw new Error('expected a page');
  const [file] = await harness.query('PRAGMA database_list');
  const database = new SqliteDatabase(String(file?.file), { readonly: true });
  let reads = 0;
  database.function('json_valid', (value) => {
    if (String(value).includes('effectType')) reads += 1;
    return 1;
  });
  for (const { sql, parameters } of statements) database.prepare(sql).all(...parameters);
  database.close();
  return reads;
};

const proposeMore = async (harness: FinancialHarness, name: string, count: number) => {
  for (let index = 0; index < count; index += 1) {
    await propose(harness, agent, `${name}-${String(index)}`);
  }
};

afterEach(removeFinancialDatabases);

describe('what a page of the proposals to decide reads', () => {
  it('reads as many plans however many proposals wait behind the page', async () => {
    await withStops(async (harness) => {
      await installGlobalRoute(harness);
      await recordStopAlone(harness, elsewhere, 'stop-key-1', iso(financialStart));
      await proposeMore(harness, 'first', pageLimit * 2);
      const few = await plansReadForAPage(harness);
      await proposeMore(harness, 'second', pageLimit * 4);

      expect(few).toBeGreaterThan(0);
      expect(await plansReadForAPage(harness)).toBe(few);
    });
  });

  it('reads as many plans however many stops were recorded', async () => {
    const readsAfter = async (stops: number) => {
      let reads = 0;
      await withStops(async (harness) => {
        await installGlobalRoute(harness);
        for (let index = 0; index < stops; index += 1) {
          await recordStopAlone(harness, here, `stop-${String(index)}`, iso(financialStart));
        }
        await resume(harness, here, 'resume-key-1');
        await proposeMore(harness, 'free', pageLimit);
        reads = await plansReadForAPage(harness);
      });
      return reads;
    };
    const few = await readsAfter(1);

    expect(few).toBeGreaterThan(0);
    expect(await readsAfter(20)).toBe(few);
  });
});
