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
      for (const statement of 'createStatement' in definition
        ? [definition.createStatement]
        : definition.statements) {
        database.exec(statement);
      }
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

  it('finds no workspace package source that compares the operation contract digest in a query, so every idempotency lookup matches its key', () => {
    const repository = path.resolve(import.meta.dirname, '../../../..');
    const workspace = readFileSync(path.join(repository, 'pnpm-workspace.yaml'), 'utf8');
    const packagePatterns = workspace
      .slice(workspace.indexOf('packages:'), workspace.indexOf('\ncatalog:'))
      .split('\n')
      .flatMap((line) => /^\s+-\s+'([^']+)'$/u.exec(line)?.slice(1) ?? []);
    const packageRoots = packagePatterns.flatMap((pattern) =>
      pattern.endsWith('/*')
        ? readdirSync(path.join(repository, pattern.slice(0, -2)), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => path.join(pattern.slice(0, -2), entry.name))
        : [pattern],
    );
    const sourceRoots = packageRoots
      .map((root) => path.join(root, 'src'))
      .filter((root) => existsSync(path.join(repository, root)));
    const digestComparison =
      /operation_contract_digest\s*(!=(?!=)|<>|==?(?!=)|\bIS\b|\bIN\b|\bLIKE\b|\bGLOB\b)/iu;
    const filtering = sourceRoots.flatMap((root) =>
      readdirSync(path.join(repository, root), { recursive: true, encoding: 'utf8' })
        .map((entry) => path.join(root, entry))
        .filter(
          (file) =>
            /\.[cm]?tsx?$/u.test(file) &&
            digestComparison.test(readFileSync(path.join(repository, file), 'utf8')),
        ),
    );
    const storeRoots = ['control/src', 'harness/connections/src'];
    expect(sourceRoots.filter((root) => storeRoots.includes(root))).toEqual(storeRoots);
    expect(filtering).toEqual([]);
  });
});
