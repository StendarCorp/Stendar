import type { TransactionContext } from '@stendar/control/resources';
import type { SqliteProductDatabaseResource } from '../../../src/adapters/sqlite-product-database.js';

export const COORDINATOR_FIXTURE_FACT_IDS = {
  records: 'fixture.coordinator-records',
} as const;

export const COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS = [
  {
    factId: COORDINATOR_FIXTURE_FACT_IDS.records,
    createStatement:
      'CREATE TABLE stendar_coordinator_fixture_first_records (id TEXT PRIMARY KEY, value TEXT NOT NULL)',
  },
  {
    factId: COORDINATOR_FIXTURE_FACT_IDS.records,
    createStatement:
      'CREATE TABLE stendar_coordinator_fixture_second_records (id TEXT PRIMARY KEY, value TEXT NOT NULL)',
  },
] as const;

export interface CoordinatorFixtureWrite {
  readonly resource: SqliteProductDatabaseResource;
  readonly id: string;
  readonly value: string;
}

const executeFixtureWrite = (
  context: TransactionContext,
  input: CoordinatorFixtureWrite,
  sql: string,
): void => {
  input.resource.writeTransaction(context).execute(sql, [input.id, input.value]);
};

export const writeCoordinatorFixtureFirst = (
  context: TransactionContext,
  input: CoordinatorFixtureWrite,
) =>
  executeFixtureWrite(
    context,
    input,
    'INSERT INTO stendar_coordinator_fixture_first_records (id, value) VALUES (?, ?)',
  );

export const writeCoordinatorFixtureSecond = (
  context: TransactionContext,
  input: CoordinatorFixtureWrite,
) =>
  executeFixtureWrite(
    context,
    input,
    'INSERT INTO stendar_coordinator_fixture_second_records (id, value) VALUES (?, ?)',
  );
