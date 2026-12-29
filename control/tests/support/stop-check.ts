import Database from 'better-sqlite3-multiple-ciphers';
import type { ActionId } from '@stendar/control/actions';
import {
  transitionAction,
  type ActionRow,
  type TransitionActionInput,
} from '@stendar/control/actions/assembly';
import {
  EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION,
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  stopHolding,
  type EmergencyPersistenceAccess,
  type NotStopped,
} from '@stendar/control/authority/emergency/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import type { FinancialHarness } from './coordination-financial-harness.js';

export const actionNumbersTable = 'stendar_authority_emergency_action_numbers';
export const restrictionsTable = 'stendar_authority_emergency_restrictions';

export const createStopTables = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
): void => {
  for (const statement of [
    ...EMERGENCY_PERSISTENCE_DEFINITIONS.map((definition) => definition.createStatement),
    ...EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION.statements,
  ]) {
    access.execute(context, statement);
  }
};

export const acceptWaitingAction = (
  context: TransactionContext,
  access: EmergencyPersistenceAccess,
  id: string,
): void => {
  const planId = id.replace('act_', 'pln_');
  const effectFacts = JSON.stringify({
    effectType: 'exchange',
    workspaceId: 'default',
    executionPosture: 'verification_fixture',
    bindingId: 'verification-venue',
  });
  access.execute(
    context,
    `INSERT OR IGNORE INTO stendar_actions_plans (id, principal_kind, principal_id, workspace_id, effect_type, envelope_json, digest, effect_facts_json, preview_json, execution_posture, valid_until, created_at) VALUES (?, 'human', 'human-1', 'default', 'exchange', '{}', ?, ?, '{}', 'verification_fixture', '2026-12-31T00:00:00.000Z', '2026-10-08T12:00:00.000Z')`,
    [planId, 'a'.repeat(64), effectFacts],
  );
  access.execute(
    context,
    `INSERT OR IGNORE INTO stendar_actions_records (id, plan_id, plan_digest, principal_kind, principal_id, workspace_id, effect_type, execution_posture, state, version, coverage_kind, coverage_cutoff, accepted_policy_revision, caller_request_id, created_at, updated_at) VALUES (?, ?, ?, 'human', 'human-1', 'default', 'exchange', 'verification_fixture', 'awaiting_approval', 1, 'human_approval', 0, 1, ?, '2026-10-08T12:00:00.000Z', '2026-10-08T12:00:00.000Z')`,
    [id, planId, 'a'.repeat(64), `caller-${id}`],
  );
};

export const checkNotStopped = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly actionId: ActionId },
): NotStopped => {
  const hold = stopHolding(context, input);
  if (hold.kind === 'held') throw new Error(`expected no stop to hold ${input.actionId}`);
  return hold.notStopped;
};

export const moveAfterStopCheck = (
  context: TransactionContext,
  input: Omit<TransitionActionInput, 'notStopped'>,
): ActionRow =>
  transitionAction(context, { ...input, notStopped: checkNotStopped(context, input) });

export const damageStopFacts = async (
  harness: Pick<FinancialHarness, 'execute'>,
  change: string,
  parameters: readonly unknown[],
): Promise<void> => {
  for (const trigger of [
    `${actionNumbersTable}_kept_update`,
    `${actionNumbersTable}_kept_delete`,
    `${restrictionsTable}_kept_update`,
  ]) {
    await harness.execute(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
  await harness.execute('PRAGMA ignore_check_constraints = ON');
  await harness.execute(change, parameters);
  await harness.execute('PRAGMA ignore_check_constraints = OFF');
};

export const hideFromIndex = async (
  harness: Pick<FinancialHarness, 'query'>,
  index: string,
  kept: string,
): Promise<void> => {
  const [stored] = await harness.query('SELECT sql FROM sqlite_schema WHERE name = ?', [index]);
  const [opened] = await harness.query("SELECT file FROM pragma_database_list WHERE name = 'main'");
  const statement = String(stored?.['sql']);
  const database = new Database(String(opened?.['file'])).unsafeMode();
  try {
    database.exec(`DROP INDEX ${index}`);
    database.exec(`${statement} ${kept}`);
    database.pragma('writable_schema = ON');
    database.prepare('UPDATE sqlite_schema SET sql = ? WHERE name = ?').run(statement, index);
  } finally {
    database.close();
  }
};
