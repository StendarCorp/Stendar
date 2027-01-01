import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  applyMigrationSequence,
  defineMigrationSequence,
  type DefinedMigrationSequence,
  type MigrationHistoryAuthorization,
  type MigrationDefinition,
} from '@stendar/control/lifecycle';
import {
  makeLifecyclePersistence,
  prepareMigrationHistory,
} from '@stendar/control/lifecycle/assembly';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import {
  COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS,
  writeCoordinatorFixtureFirst,
  writeCoordinatorFixtureSecond,
} from './support/coordinator-participant.js';
import { columnsOf } from './support/stored-columns.js';

const tempDirectories: string[] = [];
let migrationResource: SqliteTestDatabase;

const createDatabasePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-coordinator-'));
  tempDirectories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const fixtureMigrations = COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS.map(
  (definition, index): MigrationDefinition => ({
    kind: 'transactional',
    id: `${definition.factId}.${index + 1}`,
    compatibilityClass: 'backward_compatible',
    semantics: 'coordinator-fixture-v1',
    definition: { createStatement: definition.createStatement },
    apply: (context) =>
      Effect.try({
        try: () => {
          migrationResource.writeTransaction(context).execute(definition.createStatement);
        },
        catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
      }),
  }),
);

const authorization = (sequence: DefinedMigrationSequence): MigrationHistoryAuthorization => ({
  rules: [null, ...sequence.heads].map((sourceHead, index) => ({
    sourceHead,
    targetHeads: sequence.heads.slice(index),
    compatibilityClasses: ['backward_compatible'],
    semantics: sequence.units.slice(index).map((unit) => unit.semantics),
  })),
});

const makeSqliteLifecyclePersistence = (resource: SqliteTestDatabase) =>
  makeLifecyclePersistence({
    read: resource.read,
    access: {
      queryValue: (context, sql, parameters) =>
        resource.readTransaction(context).queryValue(sql, parameters),
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
    },
  });

const withResource = <A>(
  databasePath: string,
  operation: (resource: SqliteTestDatabase) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(Effect.scoped(Effect.flatMap(openSqliteTestDatabase(databasePath), operation)));

const prepareFixture = async (databasePath: string): Promise<void> => {
  const sequence = defineMigrationSequence(fixtureMigrations);
  await withResource(databasePath, (resource) => {
    migrationResource = resource;
    return Effect.asVoid(
      applyMigrationSequence({
        resource,
        persistence: makeSqliteLifecyclePersistence(resource),
        sequence,
        authorization: authorization(sequence),
      }),
    );
  });
};

const readFixtureValues = (resource: SqliteTestDatabase) =>
  resource.read((context) =>
    Effect.sync(() => ({
      first: columnsOf(
        resource
          .readTransaction(context)
          .queryRows('SELECT id, value FROM stendar_coordinator_fixture_first_records ORDER BY id'),
      ),
      second: columnsOf(
        resource
          .readTransaction(context)
          .queryRows(
            'SELECT id, value FROM stendar_coordinator_fixture_second_records ORDER BY id',
          ),
      ),
    })),
  );

const injectStorageFault = (resource: SqliteTestDatabase, triggerTiming: string) =>
  resource.write((context) =>
    Effect.sync(() => {
      resource
        .writeTransaction(context)
        .execute(
          `CREATE TRIGGER injected_storage_fault ${triggerTiming} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );
    }),
  );

const rootCause = (error: unknown): unknown =>
  error instanceof Error && error.cause !== undefined ? rootCause(error.cause) : error;

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('kernel coordinator', () => {
  it('retains the declared participant operations when the source tuple is mutated', () => {
    const replacement = () => {};
    const operations: [typeof writeCoordinatorFixtureFirst, typeof writeCoordinatorFixtureSecond] =
      [writeCoordinatorFixtureFirst, writeCoordinatorFixtureSecond];
    const transition = defineCoordinatedTransition({
      id: 'fixture.coordinator-records',
      operations,
    });

    expect(() => {
      operations[0] = replacement;
    }).toThrow(TypeError);

    expect(transition.operations).toEqual([
      writeCoordinatorFixtureFirst,
      writeCoordinatorFixtureSecond,
    ]);
  });

  it.each([
    {
      faultPoint: 'before the first write',
      triggerTiming: 'BEFORE INSERT ON stendar_coordinator_fixture_first_records',
    },
    {
      faultPoint: 'between the writes',
      triggerTiming: 'BEFORE INSERT ON stendar_coordinator_fixture_second_records',
    },
    {
      faultPoint: 'after the second write',
      triggerTiming: 'AFTER INSERT ON stendar_coordinator_fixture_second_records',
    },
  ])(
    'commits both fixture-owner writes or neither when a storage fault occurs $faultPoint',
    async ({ triggerTiming }) => {
      const databasePath = createDatabasePath();
      await prepareFixture(databasePath);
      const result = await withResource(databasePath, (resource) => {
        const lifecycleAccess = {
          execute: (context: Parameters<typeof prepareMigrationHistory>[0], sql: string) =>
            resource.writeTransaction(context).execute(sql),
        };
        const transition = defineCoordinatedTransition({
          id: 'fixture.coordinator-records',
          operations: [
            prepareMigrationHistory,
            writeCoordinatorFixtureFirst,
            writeCoordinatorFixtureSecond,
          ] as const,
        });
        return Effect.flatMap(injectStorageFault(resource, triggerTiming), () =>
          Effect.flatMap(
            Effect.result(
              makeCoordinator(resource).execute(transition, [
                { access: lifecycleAccess },
                { resource, id: 'record', value: 'committed' },
                { resource, id: 'record', value: 'committed' },
              ]),
            ),
            (transitionResult) =>
              Effect.map(readFixtureValues(resource), (values) => ({ transitionResult, values })),
          ),
        );
      });

      expect(result.transitionResult._tag).toBe('Failure');
      if (result.transitionResult._tag === 'Failure') {
        expect(result.transitionResult.failure).toBeInstanceOf(StorageTransactionError);
        expect(rootCause(result.transitionResult.failure)).toMatchObject({
          code: 'SQLITE_CONSTRAINT_TRIGGER',
          message: 'injected storage fault',
        });
      }
      expect(result.values).toEqual({ first: [], second: [] });
    },
  );

  it('commits every declared fixture-owner write in one storage transaction', async () => {
    const databasePath = createDatabasePath();
    await prepareFixture(databasePath);
    const values = await withResource(databasePath, (resource) => {
      const lifecycleAccess = {
        execute: (context: Parameters<typeof prepareMigrationHistory>[0], sql: string) =>
          resource.writeTransaction(context).execute(sql),
      };
      const transition = defineCoordinatedTransition({
        id: 'fixture.coordinator-records',
        operations: [
          prepareMigrationHistory,
          writeCoordinatorFixtureFirst,
          writeCoordinatorFixtureSecond,
        ] as const,
      });
      return Effect.flatMap(
        makeCoordinator(resource).execute(transition, [
          { access: lifecycleAccess },
          { resource, id: 'first', value: 'one' },
          { resource, id: 'second', value: 'two' },
        ]),
        () => readFixtureValues(resource),
      );
    });

    expect(values).toEqual({
      first: [{ id: 'first', value: 'one' }],
      second: [{ id: 'second', value: 'two' }],
    });
  });
});
