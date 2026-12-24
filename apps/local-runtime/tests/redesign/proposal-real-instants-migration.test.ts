import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';
import { activateBuild } from '../fixtures/redesign/m2-lineage.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const temporaryState = () => {
  const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-real-instants-'));
  temporaryDirectories.push(stateDirectory);
  return { stateDirectory, productDatabasePath: path.join(stateDirectory, 'product.sqlite') };
};

const definitionsBeforeRealInstants = PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
  0,
  PRODUCTION_PERSISTENCE_DEFINITIONS.findIndex(({ tableName }) =>
    tableName.includes('_real_instants_'),
  ),
);

type Row = Readonly<Record<string, string | number | null>>;

const instant = '2026-12-20T10:30:00.000Z';
const leapDay = '2028-02-29T23:59:59.999Z';
const unrealInstants = [
  '2026-12-20T24:00:00.000Z',
  '2026-09-31T00:00:00.000Z',
  '2026-02-30T00:00:00.000Z',
];

const decision = {
  action_version: 1,
  plan_digest: 'a'.repeat(64),
  material_digest: 'b'.repeat(64),
  assignment_version: 1,
  decision_epoch: 1,
  human_id: 'human-1',
  outcome: 'approved_once',
  approval_valid_until: instant,
  approval_no_expiry: 0,
  recorded_at: instant,
};

const proposalTables = [
  {
    table: 'stendar_authority_proposal_assignments',
    timestamps: ['assigned_at', 'resolved_at'],
    row: {
      assignment_version: 1,
      action_version: 1,
      plan_digest: 'a'.repeat(64),
      material_digest: 'b'.repeat(64),
      material_json: '{}',
      decision_epoch: 1,
      selector_key: 'global',
      route_revision: 1,
      assigned_human_id: 'human-1',
      human_authority_epoch: 1,
      cause: 'proposal_accepted',
      status: 'invalidated',
      runtime_instance_id: 'runtime-1',
      assigned_at: instant,
      resolved_at: instant,
    },
  },
  {
    table: 'stendar_authority_proposal_decisions',
    timestamps: ['approval_valid_until', 'recorded_at'],
    row: {
      ...decision,
      proof_kind: 'session',
      session_id: `hse_${'1'.repeat(32)}`,
      method_class: 'secret-knowledge',
    },
  },
  {
    table: 'stendar_authority_proposal_card_decisions',
    timestamps: ['approval_valid_until', 'recorded_at'],
    row: {
      ...decision,
      credential_id: 'credential-1',
      host_name: 'host',
      host_version: '1.0.0',
    },
  },
] as const satisfies readonly {
  readonly table: string;
  readonly timestamps: readonly string[];
  readonly row: Row;
}[];

const actionId = (index: number): string => `act_${index.toString(16).padStart(32, '0')}`;

const insert = (database: Database.Database, table: string, row: Row): void => {
  const columns = Object.keys(row);
  database
    .prepare(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    )
    .run(...Object.values(row));
};

const accepted = (write: () => unknown): boolean => {
  try {
    write();
    return true;
  } catch (cause) {
    if (cause instanceof Database.SqliteError && cause.code.startsWith('SQLITE_CONSTRAINT')) {
      return false;
    }
    throw cause;
  }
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

const rowsOf = (database: Database.Database, table: string): readonly unknown[] =>
  database.prepare(`SELECT * FROM ${table} ORDER BY action_id`).all();

describe('proposal timestamps are real UTC instants', () => {
  it('an upgrade from the released schema starts with an unreal timestamp already stored and keeps every row as it was', async () => {
    const state = temporaryState();
    await activateBuild({ ...state, definitions: definitionsBeforeRealInstants });
    const before = withDatabase(state.productDatabasePath, (database) => {
      for (const { table, timestamps, row } of proposalTables) {
        insert(database, table, { ...row, action_id: actionId(0) });
        unrealInstants.forEach((unreal, index) => {
          const unrealTimes = Object.fromEntries(timestamps.map((column) => [column, unreal]));
          insert(database, table, { ...row, ...unrealTimes, action_id: actionId(index + 1) });
        });
      }
      return proposalTables.map(({ table }) => rowsOf(database, table));
    });

    await activateBuild({
      ...state,
      instanceId: 'after-real-instants',
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
    });

    expect(before.map((rows) => rows.length)).toEqual([4, 4, 4]);
    expect(
      withDatabase(state.productDatabasePath, (database) =>
        proposalTables.map(({ table }) => rowsOf(database, table)),
      ),
    ).toEqual(before);
  });

  it('after the upgrade each proposal timestamp column refuses an unreal instant on insert and on change, and accepts an ordinary one and a leap day', async () => {
    const state = temporaryState();
    await activateBuild({ ...state, definitions: definitionsBeforeRealInstants });
    await activateBuild({
      ...state,
      instanceId: 'after-real-instants',
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
    });

    withDatabase(state.productDatabasePath, (database) => {
      for (const { table, timestamps, row } of proposalTables) {
        let next = 1;
        insert(database, table, { ...row, action_id: actionId(0) });
        for (const column of timestamps) {
          for (const [value, real] of [
            [instant, true],
            [leapDay, true],
            ...unrealInstants.map((unreal) => [unreal, false] as const),
          ] as const) {
            const label = `${table}.${column} = ${value}`;
            const id = actionId(next);
            next += 1;
            expect(
              accepted(() => insert(database, table, { ...row, [column]: value, action_id: id })),
              `insert ${label}`,
            ).toBe(real);
            expect(
              accepted(() =>
                database
                  .prepare(`UPDATE ${table} SET ${column} = ? WHERE action_id = ?`)
                  .run(value, actionId(0)),
              ),
              `update ${label}`,
            ).toBe(real);
          }
        }
      }
    });
  });

  it('an active assignment stored with an unreal time before the upgrade can still be settled, but only at a real instant', async () => {
    const state = temporaryState();
    const [assignments] = proposalTables;
    const [unreal] = unrealInstants;
    await activateBuild({ ...state, definitions: definitionsBeforeRealInstants });
    withDatabase(state.productDatabasePath, (database) =>
      insert(database, assignments.table, {
        ...assignments.row,
        action_id: actionId(1),
        status: 'active',
        assigned_at: unreal ?? '',
        resolved_at: null,
      }),
    );
    await activateBuild({
      ...state,
      instanceId: 'after-real-instants',
      definitions: PRODUCTION_PERSISTENCE_DEFINITIONS,
    });

    withDatabase(state.productDatabasePath, (database) => {
      const settle = (resolvedAt: string) =>
        accepted(() =>
          database
            .prepare(
              `UPDATE ${assignments.table} SET status = 'invalidated', resolved_at = ? WHERE action_id = ? AND status = 'active'`,
            )
            .run(resolvedAt, actionId(1)),
        );

      expect(settle('2026-12-20T24:00:00.000Z')).toBe(false);
      expect(settle(instant)).toBe(true);
      expect(
        database.prepare(`SELECT status, assigned_at, resolved_at FROM ${assignments.table}`).all(),
      ).toEqual([{ status: 'invalidated', assigned_at: unreal, resolved_at: instant }]);
    });
  });
});
