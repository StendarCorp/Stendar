import { Data } from 'effect';
import { z } from 'zod';
import type { ActionId } from '../../actions/index.js';
import type { StoredRows, TransactionContext } from '../../resources/index.js';
import { canonicalJsonStringify } from '../../contracts/index.js';
import {
  EMERGENCY_SELF_PRINCIPAL_KINDS,
  EmergencyRestrictionIdSchema,
  emergencyRestrictionId,
  emergencyScopeKey,
  type EmergencyRestrictionId,
  type EmergencyScope,
} from './index.js';

export interface EmergencyPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

export const restrictionsTable = 'stendar_authority_emergency_restrictions';
const actionNumbersTable = 'stendar_authority_emergency_action_numbers';
const actionsTable = 'stendar_actions_records';
const plansTable = 'stendar_actions_plans';

export class EmergencyStoredFactError extends Data.TaggedError('EmergencyStoredFactError')<{
  readonly fact: 'restriction' | 'grant' | 'self_stop_setting';
  readonly id: string;
}> {}

const neverChanges = (
  table: string,
  message: string,
  keys: readonly (readonly string[])[],
): readonly string[] => {
  const refuse = `BEGIN SELECT RAISE(ABORT, '${message}'); END`;
  const recorded = keys
    .map((columns) => `(${columns.map((column) => `${column} = NEW.${column}`).join(' AND ')})`)
    .join(' OR ');
  return [
    `CREATE TRIGGER ${table}_kept_insert BEFORE INSERT ON ${table} WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${recorded}) ${refuse}`,
    `CREATE TRIGGER ${table}_kept_update BEFORE UPDATE ON ${table} ${refuse}`,
    `CREATE TRIGGER ${table}_kept_delete BEFORE DELETE ON ${table} ${refuse}`,
  ];
};

const latestEventNumber = `(SELECT coalesce(max(sequence), 0) FROM ${restrictionsTable})`;

export const EMERGENCY_ACTION_NUMBER_PERSISTENCE_DEFINITION: {
  readonly factId: 'authority.emergency-action-numbers';
  readonly tableName: string;
  readonly statements: readonly [string, ...string[]];
} = {
  factId: 'authority.emergency-action-numbers',
  tableName: actionNumbersTable,
  statements: [
    `CREATE TABLE ${actionNumbersTable} (action_id TEXT PRIMARY KEY NOT NULL REFERENCES ${actionsTable} (id), accepted_after INTEGER NOT NULL CHECK (typeof(accepted_after) = 'integer' AND accepted_after >= 0))`,
    `INSERT INTO ${actionNumbersTable} (action_id, accepted_after) SELECT id, 0 FROM ${actionsTable}`,
    `CREATE TRIGGER ${actionNumbersTable}_assigned AFTER INSERT ON ${actionsTable} BEGIN INSERT INTO ${actionNumbersTable} (action_id, accepted_after) VALUES (NEW.id, ${latestEventNumber}); END`,
    ...neverChanges(actionNumbersTable, 'the number of an accepted action never changes', [
      ['action_id'],
    ]),
    ...neverChanges(restrictionsTable, 'a recorded stop or resume never changes', [
      ['id'],
      ['sequence'],
      ['principal_kind', 'principal_id', 'workspace_id', 'event', 'idempotency_key'],
    ]),
  ],
};

declare const NotStoppedTypeId: unique symbol;

export interface NotStopped {
  readonly [NotStoppedTypeId]: true;
  readonly actionId: ActionId;
}

export interface HoldingStop {
  readonly id: EmergencyRestrictionId;
  readonly scopeKey: string;
}

export type StopHold =
  | { readonly kind: 'held'; readonly stop: HoldingStop }
  | { readonly kind: 'free'; readonly notStopped: NotStopped };

const storedId = '?';

const scopeForms: { readonly [K in EmergencyScope['kind']]: readonly EmergencyScope[] } = {
  global: [{ kind: 'global' }],
  workspace: [{ kind: 'workspace', workspaceId: storedId }],
  connector: [{ kind: 'connector', bindingId: storedId }],
  self: EMERGENCY_SELF_PRINCIPAL_KINDS.map((principalKind) => ({
    kind: 'self',
    principalKind,
    principalId: storedId,
  })),
};

const isStoredAs = (alias: string, scope: EmergencyScope): string => {
  const [prefix = '', ...rest] = emergencyScopeKey(scope).split(storedId);
  const id = `substr(${alias}.scope_key, ${prefix.length + 1})`;
  const key =
    rest.length === 0
      ? `${alias}.scope_key = '${prefix}'`
      : `${alias}.scope_key GLOB '${prefix}[A-Za-z0-9]*' AND ${id} NOT GLOB '*[^A-Za-z0-9._:@-]*' AND length(${id}) <= 128`;
  const json = canonicalJsonStringify(scope).split(storedId).join(`' || ${id} || '`);
  return `(${key} AND ${alias}.scope_kind = '${scope.kind}' AND ${alias}.scope_json = '${json}')`;
};

export const soundScope = (alias: string): string =>
  `(length(CAST(${alias}.scope_key AS BLOB)) = length(${alias}.scope_key) AND (${Object.values(
    scopeForms,
  )
    .flat()
    .map((scope) => isStoredAs(alias, scope))
    .join(' OR ')}))`;

const unclearStops = `(SELECT rowid FROM ${restrictionsTable} AS stop WHERE ${soundScope('stop')} IS NOT TRUE)`;

export const holdingStopId = (alias: {
  readonly action: string;
  readonly plan: string;
}): string => {
  const { action, plan } = alias;
  const facts = `${plan}.effect_facts_json`;
  const connector = `CASE WHEN json_valid(${facts}) THEN (SELECT CASE WHEN count(*) = 1 THEN max(CASE type WHEN 'text' THEN value END) END FROM json_each(${facts}) WHERE key = 'bindingId') END`;
  const covers = `(stop.scope_key IN ('global', 'workspace:' || ${action}.workspace_id, 'self:' || ${action}.principal_kind || ':' || ${action}.principal_id, 'connector:' || ${connector}) OR (${connector} IS NULL AND stop.scope_key GLOB 'connector:*') OR stop.rowid IN ${unclearStops})`;
  const acceptedAfter = `(SELECT accepted_after FROM ${actionNumbersTable} WHERE action_id = ${action}.id)`;
  const provenOlder = `(typeof(stop.sequence) = 'integer' AND typeof(${acceptedAfter}) = 'integer' AND stop.sequence <= ${acceptedAfter})`;
  const inForce = `(stop.rowid IN ${unclearStops} OR NOT EXISTS (SELECT 1 FROM ${restrictionsTable} AS later WHERE later.scope_key = stop.scope_key AND typeof(later.sequence) = 'integer' AND later.sequence > stop.sequence AND ${soundScope('later')}))`;
  return `(SELECT coalesce(stop.id, '') FROM ${restrictionsTable} AS stop WHERE stop.event IS NOT 'resume' AND ${covers} AND (${provenOlder} IS NOT TRUE OR ${inForce}) ORDER BY ${inForce} DESC, stop.sequence LIMIT 1)`;
};

const notStoppedProofs = new WeakMap<object, TransactionContext>();

const isNotStopped = (value: object): value is NotStopped => notStoppedProofs.has(value);

const proveNotStopped = (context: TransactionContext, id: ActionId): NotStopped => {
  const proof = Object.freeze({ actionId: id });
  notStoppedProofs.set(proof, context);
  if (!isNotStopped(proof)) throw new TypeError(`no stop check was recorded for ${id}`);
  return proof;
};

export const requireNotStopped = (
  context: TransactionContext,
  proof: NotStopped | undefined,
  actionId: string,
): void => {
  if (
    proof === undefined ||
    notStoppedProofs.get(proof) !== context ||
    proof.actionId !== actionId
  ) {
    throw new TypeError(`${actionId} lacks a current stop check`);
  }
};

const holdingStopSchema = z.object({ id: EmergencyRestrictionIdSchema, scope_key: z.string() });

export const stopHolding = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly actionId: ActionId },
): StopHold =>
  input.access
    .queryRows(
      context,
      `SELECT held.id, CAST(stop.scope_key AS TEXT) AS scope_key FROM (SELECT ${holdingStopId({ action: 'action', plan: 'plan' })} AS id FROM ${actionsTable} AS action LEFT JOIN ${plansTable} AS plan ON plan.id = action.plan_id WHERE action.id = ?) AS held LEFT JOIN ${restrictionsTable} AS stop ON stop.id = held.id`,
      [input.actionId],
    )
    .only.decode('stop record', (row): StopHold => {
      if (row.id === null) {
        return { kind: 'free', notStopped: proveNotStopped(context, input.actionId) };
      }
      const stop = holdingStopSchema.safeParse(row);
      if (!stop.success) {
        throw new EmergencyStoredFactError({
          fact: 'restriction',
          id: typeof row.id === 'string' ? row.id : '',
        });
      }
      return {
        kind: 'held',
        stop: { id: emergencyRestrictionId(stop.data.id), scopeKey: stop.data.scope_key },
      };
    });
