import { Effect } from 'effect';
import type { ActionRow } from '@stendar/control/actions/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  globalScope,
  grantHumanStop,
  human,
  pendingAction,
  stop,
  stopInput,
} from './emergency-stop-fixtures.js';
import { damageStopFacts, restrictionsTable } from './stop-check.js';

const refuseChanges =
  "CREATE TRIGGER refuse_changes BEFORE UPDATE ON stendar_actions_records BEGIN SELECT RAISE(ABORT, 'refused'); END";

const allowChanges = 'DROP TRIGGER refuse_changes';

export const makePlanUnreadable = async (harness: FinancialHarness, { record }: ActionRow) => {
  await harness.execute('PRAGMA ignore_check_constraints = ON');
  await harness.execute(
    "UPDATE stendar_actions_plans SET preview_json = 'unreadable', effect_facts_json = 'unreadable' WHERE id = ?",
    [record.planId],
  );
};

export const damageId = (harness: FinancialHarness, { record }: ActionRow) =>
  harness.write((context) => {
    for (const statement of [
      'COMMIT',
      'PRAGMA foreign_keys = OFF',
      'PRAGMA ignore_check_constraints = ON',
      `UPDATE stendar_actions_records SET id = 'a damaged ID' WHERE id = '${record.id}'`,
      'BEGIN IMMEDIATE',
    ]) {
      harness.access.execute(context, statement);
    }
  });

export const makeScopeUnclear = (harness: FinancialHarness, stopId: string) =>
  damageStopFacts(harness, `UPDATE ${restrictionsTable} SET scope_key = 'unclear' WHERE id = ?`, [
    stopId,
  ]);

export const refuseEnding = (harness: FinancialHarness, { record }: ActionRow) =>
  harness.execute(
    `CREATE TRIGGER refuse_ending_${record.id} BEFORE UPDATE ON stendar_actions_records WHEN NEW.id = '${record.id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
  );

export const allowEnding = (harness: FinancialHarness, { record }: ActionRow) =>
  harness.execute(`DROP TRIGGER refuse_ending_${record.id}`);

export const waitingActionsNewestFirst = async (harness: FinancialHarness, count: number) => {
  const waiting: ActionRow[] = [];
  for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
  return waiting.toReversed();
};

export const stopEndingNothing = async (
  harness: FinancialHarness,
  scope: EmergencyScope = globalScope,
) => {
  await harness.execute(refuseChanges);
  const stopped = await stop(harness, stopInput(human, scope, 'stop-key-1'));
  await harness.execute(allowChanges);
  if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
  return stopped.restriction;
};

export const idsNewestFirst = async (harness: FinancialHarness, state: string) =>
  (
    await harness.query(
      'SELECT id FROM stendar_actions_records WHERE state = ? ORDER BY rowid DESC',
      [state],
    )
  ).map(({ id }) => id);

export const withStops = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await grantHumanStop(harness, globalScope);
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    await run(harness);
  });

export const unreadableAtFirst = (
  harness: FinancialHarness,
  whileItCancels: Effect.Effect<void>,
) => {
  const { access, resource } = harness;
  const refused = new Set<unknown>();
  let writes = 0;
  const during: FinancialHarness = {
    ...harness,
    access: {
      ...access,
      queryRows: (context, sql, parameters) => {
        const asked = parameters?.[0];
        if (sql.includes('AS acceptedAfter') && !refused.has(asked)) {
          refused.add(asked);
          throw new Error('refused');
        }
        return access.queryRows(context, sql, parameters);
      },
    },
    resource: {
      ...resource,
      write: (operation) => {
        writes += 1;
        return writes === 2
          ? Effect.andThen(whileItCancels, resource.write(operation))
          : resource.write(operation);
      },
    },
  };
  return { harness: during, refused };
};
