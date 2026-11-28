import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_PERSISTENCE_DEFINITIONS } from '../../src/composition/daemon.js';

interface TableKeys {
  readonly table: string;
  readonly uniqueKeys: readonly (readonly string[])[];
}

const idempotencyTables = (): readonly TableKeys[] => {
  const database = new Database(':memory:');
  try {
    for (const definition of PRODUCTION_PERSISTENCE_DEFINITIONS) {
      database.exec(definition.createStatement);
    }
    const tables = database
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map((row) => row.name);
    return tables
      .filter((table) =>
        database
          .prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)')
          .all(table)
          .some((column) => column.name === 'idempotency_key'),
      )
      .map((table) => ({
        table,
        uniqueKeys: database
          .prepare<[string], { name: string; unique: number }>(
            'SELECT name, "unique" FROM pragma_index_list(?)',
          )
          .all(table)
          .filter((index) => index.unique === 1)
          .map((index) =>
            database
              .prepare<[string], { name: string }>('SELECT name FROM pragma_index_info(?)')
              .all(index.name)
              .map((column) => column.name)
              .toSorted(),
          ),
      }));
  } finally {
    database.close();
  }
};

describe('idempotency key schema', () => {
  it('finds the production tables that hold idempotency keys', () => {
    expect(idempotencyTables().map((entry) => entry.table)).toEqual([
      'stendar_actions_idempotency_bindings',
      'stendar_authority_control_change_bindings_v2',
      'stendar_authority_emergency_restrictions',
      'stendar_connections_idempotency_bindings',
    ]);
  });

  it('keys every idempotency key by principal, workspace, operation and key, never by the contract digest, so a repeat after an upgrade cannot make a second record', () => {
    const operationColumn = (table: string): string =>
      table === 'stendar_authority_emergency_restrictions' ? 'event' : 'operation_id';
    expect(
      idempotencyTables().map((entry) => ({
        table: entry.table,
        idempotencyKeys: entry.uniqueKeys.filter((key) => key.includes('idempotency_key')),
      })),
    ).toEqual(
      idempotencyTables().map((entry) => ({
        table: entry.table,
        idempotencyKeys: [
          [
            'idempotency_key',
            operationColumn(entry.table),
            'principal_id',
            'principal_kind',
            'workspace_id',
          ].toSorted(),
        ],
      })),
    );
  });
});
