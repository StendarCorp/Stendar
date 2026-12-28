import type { ActionRow } from '@stendar/control/actions/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  recordStopEvent,
  resolveStopAuthority,
} from '@stendar/control/authority/emergency/assembly';
import {
  enrolledHuman,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  globalScope,
  grantHumanStop,
  human,
  operationContractDigest,
  pendingAction,
  stop,
  stopInput,
} from './emergency-stop-fixtures.js';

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

export const makeScopeUnclear = async (harness: FinancialHarness, stopId: string) => {
  await harness.execute('PRAGMA ignore_check_constraints = ON');
  await harness.execute('DROP TRIGGER stendar_authority_emergency_restrictions_kept_update');
  await harness.execute(
    "UPDATE stendar_authority_emergency_restrictions SET scope_key = 'unclear' WHERE id = ?",
    [stopId],
  );
};

export const refuseEnding = (harness: FinancialHarness, { record }: ActionRow) =>
  harness.execute(
    `CREATE TRIGGER refuse_ending_${record.id} BEFORE UPDATE ON stendar_actions_records WHEN NEW.id = '${record.id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
  );

export const allowEnding = (harness: FinancialHarness, { record }: ActionRow) =>
  harness.execute(`DROP TRIGGER refuse_ending_${record.id}`);

export const waitingActions = async (harness: FinancialHarness, count: number) => {
  const waiting: ActionRow[] = [];
  for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
  return waiting.toSorted((left, right) => (left.record.id < right.record.id ? -1 : 1));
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

export const idsIn = async (harness: FinancialHarness, state: string) =>
  (
    await harness.query('SELECT id FROM stendar_actions_records WHERE state = ? ORDER BY id', [
      state,
    ])
  ).map(({ id }) => id);

export const withStops = (run: (harness: FinancialHarness) => Promise<void>) =>
  withFinancialDatabase(async (harness) => {
    await grantHumanStop(harness, globalScope);
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    await run(harness);
  });

export const recordStopAlone = (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
  recordedAt: string,
): Promise<string> =>
  harness.write((context) => {
    const { access } = harness;
    const actor = { principalKind: 'human', principalId: enrolledHuman } as const;
    const authority = resolveStopAuthority(context, { access, principal: actor, scope });
    if (authority.kind === 'none') throw new Error('expected a permission to stop');
    return recordStopEvent(context, {
      access,
      scope,
      actor,
      authority,
      idempotency: {
        workspaceId: 'default',
        operationContractDigest,
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
      },
      recordedAt,
    }).id;
  });
