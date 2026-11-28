import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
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
  it('reaches every production table that holds an idempotency key, so the key rule below is not checked against an empty set', () => {
    expect(idempotencyTables().map((entry) => entry.table)).toEqual([
      'stendar_actions_idempotency_bindings',
      'stendar_authority_control_change_bindings_v2',
      'stendar_authority_emergency_restrictions',
      'stendar_connections_idempotency_bindings',
    ]);
  });

  it('keys every idempotency key by principal, workspace, operation and key, never by the contract digest, with the emergency event standing for its operation, so a repeat after an upgrade cannot make a second record', () => {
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

  it('finds no product source that filters a query on the operation contract digest, so every idempotency lookup matches its key', () => {
    const repository = path.resolve(import.meta.dirname, '../../../..');
    const packageSources = (group: string): readonly string[] =>
      readdirSync(path.join(repository, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(group, entry.name, 'src'))
        .filter((root) => existsSync(path.join(repository, root)));
    const productRoots = [
      'control/src',
      'apps/local-runtime/src',
      ...packageSources('harness'),
      ...packageSources('features'),
    ];
    const filtering = productRoots.flatMap((root) =>
      readdirSync(path.join(repository, root), { recursive: true, encoding: 'utf8' })
        .map((entry) => path.join(root, entry))
        .filter(
          (file) =>
            file.endsWith('.ts') &&
            /operation_contract_digest\s*(=|IN\b)/u.test(
              readFileSync(path.join(repository, file), 'utf8'),
            ),
        ),
    );
    expect(filtering).toEqual([]);
  });
});
