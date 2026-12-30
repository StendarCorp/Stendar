import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { actionId } from '@stendar/control/actions';
import {
  stopHolding,
  type EmergencyPersistenceAccess,
} from '@stendar/control/authority/emergency/assembly';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import { openSqliteTestDatabase } from '../../../../control/tests/support/sqlite-test-database.js';
import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const numbersTable = 'stendar_authority_emergency_action_numbers';
const eventsTable = 'stendar_authority_emergency_restrictions';
const instant = '2026-12-20T10:30:00.000Z';
const digest = 'a'.repeat(64);

const definitionsBeforeNumbers = PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
  0,
  PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(({ tableName }) => tableName === numbersTable),
);

type Row = Readonly<Record<string, string | number | null>>;

const generatedId = (prefix: string, index: number): string =>
  `${prefix}_${index.toString(16).padStart(32, '0')}`;

const insert = (database: Database.Database, table: string, row: Row): void => {
  const columns = Object.keys(row);
  database
    .prepare(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    )
    .run(...Object.values(row));
};

const insertAction = (database: Database.Database, index: number, agent: string): void => {
  const shared = {
    principal_kind: 'agent',
    principal_id: agent,
    workspace_id: 'default',
    effect_type: 'exchange',
    execution_posture: 'verification_fixture',
    created_at: instant,
  };
  insert(database, 'stendar_actions_plans', {
    ...shared,
    id: generatedId('pln', index),
    envelope_json: '{}',
    digest,
    effect_facts_json: JSON.stringify({
      effectType: 'exchange',
      workspaceId: 'default',
      accountId: 'venue-account-1',
      instrumentIds: ['VTK-USD'],
      side: 'buy',
      executionPosture: 'verification_fixture',
      bindingId: 'venue-a',
      bindingRevision: 1,
      capabilityDigest: digest,
      recoveryStrength: 'conclusive_lookup',
      worstCaseNotional: '6',
      count: 1,
    }),
    preview_json: '{}',
    valid_until: instant,
  });
  insert(database, 'stendar_actions_records', {
    ...shared,
    id: generatedId('act', index),
    plan_id: generatedId('pln', index),
    plan_digest: digest,
    proposer_credential_id: generatedId('ncr', 1),
    proposer_revocation_version: 1,
    state: 'scheduled',
    version: 1,
    coverage_kind: 'human_approval',
    coverage_cutoff: 1,
    approval_no_expiry: 1,
    accepted_policy_revision: 1,
    caller_request_id: `caller-${String(index)}`,
    updated_at: instant,
  });
};

const insertResumeGrant = (database: Database.Database): void =>
  insert(database, 'stendar_authority_emergency_grants', {
    id: generatedId('emg', 1),
    holder_human_id: 'human-1',
    capability: 'resume',
    scope_kind: 'global',
    scope_key: 'global',
    scope_json: '{"kind":"global"}',
    accepted_request_id: generatedId('ccr', 1),
    status: 'active',
    recorded_at: instant,
  });

const agentScope = {
  scope_kind: 'self',
  scope_key: 'self:agent:agent-1',
  scope_json: '{"kind":"self","principalId":"agent-1","principalKind":"agent"}',
};

const insertEvent = (
  database: Database.Database,
  sequence: number,
  event: 'stop' | 'resume',
): void => {
  const actor = event === 'stop' ? ['agent', 'agent-1'] : ['human', 'human-1'];
  const [kind = '', id = ''] = actor;
  insert(database, eventsTable, {
    id: generatedId('emr', sequence),
    sequence,
    event,
    ...agentScope,
    actor_kind: kind,
    actor_id: id,
    authority_source: event === 'stop' ? 'derived_self_stop' : 'emergency_grant',
    emergency_grant_id: event === 'stop' ? null : generatedId('emg', 1),
    principal_kind: kind,
    principal_id: id,
    workspace_id: 'default',
    operation_contract_digest: digest,
    idempotency_key: `event-${String(sequence)}`,
    intent_digest: canonicalJsonSha256(
      event === 'stop'
        ? { scopeKey: agentScope.scope_key }
        : { scopeKey: agentScope.scope_key, event },
    ),
    caller_request_id: `caller-${String(sequence)}`,
    recorded_at: instant,
  });
};

const withDatabase = <Result>(
  databasePath: string,
  use: (database: Database.Database) => Result,
): Result => {
  const database = new Database(databasePath, { fileMustExist: true });
  try {
    return use(database);
  } finally {
    database.close();
  }
};

const upgraded = async (seed: (database: Database.Database) => void): Promise<string> => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-action-numbers-'));
  temporaryDirectories.push(stateDirectory);
  const productDatabasePath = path.join(stateDirectory, 'product.sqlite');
  const state = { stateDirectory, productDatabasePath };
  await activateBuild({ ...state, definitions: definitionsBeforeNumbers });
  withDatabase(productDatabasePath, (database) => {
    insertResumeGrant(database);
    seed(database);
  });
  await activateBuild({
    ...state,
    instanceId: 'after-action-numbers',
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
  });
  return productDatabasePath;
};

const numbersAndStops = (databasePath: string): Promise<readonly unknown[]> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath, 2_000);
        const access: EmergencyPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        return yield* resource.read((context) =>
          Effect.sync(() =>
            access
              .queryRows(
                context,
                `SELECT action_id AS id, accepted_after AS number FROM ${numbersTable} ORDER BY action_id`,
              )
              .map((row) =>
                row.decode('number', ({ id, number }) => {
                  const hold = stopHolding(context, { access, actionId: actionId(String(id)) });
                  return { number, stop: hold.kind === 'held' ? hold.stop.id : null };
                }),
              ),
          ),
        );
      }),
    ),
  );

const refusal = (write: () => unknown): string => {
  try {
    write();
    return 'accepted';
  } catch (cause) {
    if (cause instanceof Database.SqliteError) return cause.message;
    throw cause;
  }
};

describe('the number of an accepted action', () => {
  it.each([
    { history: 'no stop', events: [], held: false },
    { history: 'a stop in force', events: ['stop'], held: true },
    { history: 'a lifted stop', events: ['stop', 'resume'], held: true },
  ] as const)(
    'an upgrade with $history keeps every stop that covers a waiting action, for good',
    async ({ events, held }) => {
      const databasePath = await upgraded((database) => {
        insertAction(database, 1, 'agent-1');
        insertAction(database, 2, 'agent-2');
        events.forEach((event, index) => insertEvent(database, index + 1, event));
      });

      expect(await numbersAndStops(databasePath)).toEqual([
        { number: 0, stop: held ? generatedId('emr', 1) : null },
        { number: 0, stop: null },
      ]);

      const later = events.length + 1;
      withDatabase(databasePath, (database) => {
        insertEvent(database, later, 'stop');
        insertEvent(database, later + 1, 'resume');
        insertAction(database, 3, 'agent-1');
      });

      expect(await numbersAndStops(databasePath)).toEqual([
        { number: 0, stop: generatedId('emr', 1) },
        { number: 0, stop: null },
        { number: later + 1, stop: null },
      ]);
    },
  );

  it('neither a number nor a recorded stop can be changed, replaced or deleted after the upgrade', async () => {
    const databasePath = await upgraded((database) => {
      insertAction(database, 1, 'agent-1');
      insertEvent(database, 1, 'stop');
    });

    withDatabase(databasePath, (database) => {
      expect(
        [
          `UPDATE ${numbersTable} SET accepted_after = 5`,
          `DELETE FROM ${numbersTable}`,
          `UPDATE ${eventsTable} SET recorded_at = '2026-12-21T00:00:00.000Z'`,
          `DELETE FROM ${eventsTable}`,
          'INSERT OR REPLACE INTO stendar_actions_records SELECT * FROM stendar_actions_records',
          `INSERT OR REPLACE INTO ${numbersTable} SELECT action_id, 5 FROM ${numbersTable}`,
          `INSERT OR REPLACE INTO ${eventsTable} SELECT * FROM ${eventsTable}`,
        ].map((sql) => refusal(() => database.prepare(sql).run())),
      ).toEqual([
        'the number of an accepted action never changes',
        'the number of an accepted action never changes',
        'a recorded stop or resume never changes',
        'a recorded stop or resume never changes',
        'the number of an accepted action never changes',
        'the number of an accepted action never changes',
        'a recorded stop or resume never changes',
      ]);
    });
    expect(await numbersAndStops(databasePath)).toEqual([
      { number: 0, stop: generatedId('emr', 1) },
    ]);
  });

  it('an action whose plan is gone fails the stop check', async () => {
    const databasePath = await upgraded((database) => insertAction(database, 1, 'agent-1'));
    expect(await numbersAndStops(databasePath)).toEqual([{ number: 0, stop: null }]);

    withDatabase(databasePath, (database) => {
      database.pragma('foreign_keys = OFF');
      database.prepare('DELETE FROM stendar_actions_plans').run();
    });

    await expect(numbersAndStops(databasePath)).rejects.toMatchObject({
      _tag: 'StorageTransactionError',
      cause: { _tag: 'EmergencyStoredFactError', fact: 'accepted_action' },
    });
  });
});

const clock: TrustedClockResource = {
  monotonicEpoch: () => Effect.succeed(monotonicEpoch('after-upgrade')),
  monotonicNow: () => Effect.succeed(Date.parse(instant)),
  wallClockNow: () => Effect.succeed(Date.parse(instant)),
  withCheckpoint: (observe) => observe(() => Effect.succeed(null)),
  readCheckpoint: () => Effect.succeed(null),
};

describe('the first round after an upgrade', () => {
  it.each([
    { history: 'a stop still in force', events: ['stop'] },
    { history: 'a stop that a resume lifted since', events: ['stop', 'resume'] },
  ] as const)(
    'ends the work that $history had left waiting, and no other work',
    async ({ events }) => {
      const databasePath = await upgraded((database) => {
        insertAction(database, 1, 'agent-1');
        insertAction(database, 2, 'agent-2');
        events.forEach((event, index) => insertEvent(database, index + 1, event));
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resource = yield* openSqliteTestDatabase(databasePath);
            yield* makeStoppedWork({
              resource,
              access: {
                queryRows: (context, sql, parameters) =>
                  resource.readTransaction(context).queryRows(sql, parameters),
                execute: (context, sql, parameters) =>
                  resource.writeTransaction(context).execute(sql, parameters),
              },
              clock,
            }).endHeldWork;
          }),
        ),
      );

      withDatabase(databasePath, (database) => {
        expect(
          database
            .prepare('SELECT id, state, terminal_cause FROM stendar_actions_records ORDER BY id')
            .all(),
        ).toEqual([
          {
            id: generatedId('act', 1),
            state: 'cancelled',
            terminal_cause: 'emergency_stop',
          },
          { id: generatedId('act', 2), state: 'scheduled', terminal_cause: null },
        ]);
      });
    },
  );
});
