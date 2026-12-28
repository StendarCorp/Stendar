import { Data } from 'effect';
import { z } from 'zod';
import type { ActionId } from '../../actions/index.js';
import type { StoredRows, TransactionContext } from '../../resources/index.js';
import {
  EmergencyRestrictionIdSchema,
  emergencyRestrictionId,
  type EmergencyRestrictionId,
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
  | { readonly kind: 'held'; readonly stop: HoldingStop; readonly isCertain: boolean }
  | { readonly kind: 'free'; readonly notStopped: NotStopped };

const scopePart = (name: string): string => `json_extract(stop.scope_json, '$.${name}')`;

const statedScopeKey = `CASE WHEN json_valid(stop.scope_json) THEN CASE WHEN ${scopePart('kind')} IS stop.scope_kind THEN CASE stop.scope_kind WHEN 'global' THEN 'global' WHEN 'workspace' THEN 'workspace:' || ${scopePart('workspaceId')} WHEN 'connector' THEN 'connector:' || ${scopePart('bindingId')} WHEN 'self' THEN 'self:' || ${scopePart('principalKind')} || ':' || ${scopePart('principalId')} END END END`;

const unclearStops = `(SELECT rowid FROM ${restrictionsTable} AS stop WHERE stop.scope_key IS NOT (${statedScopeKey}))`;

interface ActionAlias {
  readonly action: string;
  readonly plan: string;
}

const connectorOf = (plan: string): string => {
  const facts = `${plan}.effect_facts_json`;
  return `CASE WHEN json_valid(${facts}) THEN CASE json_type(${facts}, '$.bindingId') WHEN 'text' THEN json_extract(${facts}, '$.bindingId') END END`;
};

const stopMightCover = (plan: string): string =>
  `((${connectorOf(plan)} IS NULL AND stop.scope_key GLOB 'connector:*') OR stop.rowid IN ${unclearStops})`;

const stopCovers = ({ action, plan }: ActionAlias): string =>
  `(stop.scope_key IN ('global', 'workspace:' || ${action}.workspace_id, 'self:' || ${action}.principal_kind || ':' || ${action}.principal_id, 'connector:' || ${connectorOf(plan)}) OR ${stopMightCover(plan)})`;

const inForce = `stop.sequence = (SELECT max(sequence) FROM ${restrictionsTable} WHERE scope_key = stop.scope_key)`;

const fromHoldingStops = (alias: ActionAlias): string => {
  const acceptedAfter = `(SELECT accepted_after FROM ${actionNumbersTable} WHERE action_id = ${alias.action}.id)`;
  const provenOlder = `(typeof(stop.sequence) = 'integer' AND typeof(${acceptedAfter}) = 'integer' AND stop.sequence <= ${acceptedAfter})`;
  return `FROM ${restrictionsTable} AS stop WHERE stop.event IS NOT 'resume' AND ${stopCovers(alias)} AND (${provenOlder} IS NOT TRUE OR ${inForce})`;
};

export const holdingStopId = (alias: ActionAlias): string =>
  `(SELECT coalesce(stop.id, '') ${fromHoldingStops(alias)} ORDER BY ${stopMightCover(alias.plan)}, ${inForce} DESC, stop.sequence LIMIT 1)`;

const latestStops = `(SELECT rowid FROM ${restrictionsTable} AS stop WHERE stop.event IS NOT 'resume' AND (typeof(stop.sequence) <> 'integer' OR stop.rowid IN ${unclearStops} OR stop.sequence = (SELECT max(sequence) FROM ${restrictionsTable} WHERE scope_key = stop.scope_key AND event IS NOT 'resume')))`;

export const isActionHeld = (actionId: string): string =>
  `EXISTS (SELECT 1 FROM ${actionsTable} AS subject LEFT JOIN ${plansTable} AS subject_plan ON subject_plan.id = subject.plan_id WHERE subject.id = ${actionId} AND EXISTS (SELECT 1 ${fromHoldingStops({ action: 'subject', plan: 'subject_plan' })} AND stop.rowid IN ${latestStops}))`;

export const heldBlocker = (stop: HoldingStop) => ({
  code: 'EMERGENCY_STOP',
  message: `an emergency stop at ${stop.scopeKey} holds this action, so it will not start`,
  details: { restrictionId: stop.id, scopeKey: stop.scopeKey },
});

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
  proof: NotStopped,
  actionId: ActionId,
): void => {
  if (notStoppedProofs.get(proof) !== context || proof.actionId !== actionId) {
    throw new TypeError(`${actionId} lacks a current stop check`);
  }
};

const holdingStopSchema = z.object({
  id: EmergencyRestrictionIdSchema,
  scope_key: z.string(),
  might_cover: z.number(),
});

export const stopHolding = (
  context: TransactionContext,
  input: { readonly access: EmergencyPersistenceAccess; readonly actionId: ActionId },
): StopHold =>
  input.access
    .queryRows(
      context,
      `SELECT held.id, stop.scope_key, ${stopMightCover('held')} AS might_cover FROM (SELECT ${holdingStopId({ action: 'action', plan: 'plan' })} AS id, plan.effect_facts_json FROM ${actionsTable} AS action LEFT JOIN ${plansTable} AS plan ON plan.id = action.plan_id WHERE action.id = ?) AS held LEFT JOIN ${restrictionsTable} AS stop ON stop.id = held.id`,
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
        isCertain: stop.data.might_cover === 0,
      };
    });

const rowIdSchema = z.object({ id: z.string() });

const waitingIn = (states: readonly string[]): string =>
  `action.state IN (${states.map(() => '?').join(', ')})`;

export const waitingActionsCoveredBy = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly stopId: EmergencyRestrictionId;
    readonly states: readonly string[];
    readonly limit: number;
  },
): readonly { readonly id: string; readonly isCertain: boolean }[] =>
  input.access
    .queryRows(
      context,
      `SELECT action.id, ${stopMightCover('plan')} AS might_cover FROM ${actionsTable} AS action JOIN ${restrictionsTable} AS stop ON stop.id = ? LEFT JOIN ${plansTable} AS plan ON plan.id = action.plan_id WHERE ${waitingIn(input.states)} AND ${stopCovers({ action: 'action', plan: 'plan' })} ORDER BY action.id LIMIT ?`,
      [input.stopId, ...input.states, input.limit],
    )
    .map((row) =>
      row.decode('waiting action', (columns) => ({
        id: rowIdSchema.parse(columns).id,
        isCertain: columns.might_cover === 0,
      })),
    );

export const waitingActionsAfter = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly after: string;
    readonly states: readonly string[];
    readonly limit: number;
  },
): readonly { readonly id: string; readonly isHeld: boolean }[] =>
  input.access
    .queryRows(
      context,
      `SELECT action.id, ${isActionHeld('action.id')} AS held FROM ${actionsTable} AS action WHERE ${waitingIn(input.states)} AND action.id > ? ORDER BY action.id LIMIT ?`,
      [...input.states, input.after, input.limit],
    )
    .map((row) =>
      row.decode('waiting action', (columns) => ({
        id: rowIdSchema.parse(columns).id,
        isHeld: columns.held !== 0,
      })),
    );
