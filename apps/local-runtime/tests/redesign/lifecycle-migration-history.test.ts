import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MigrationHistoryBlocker,
  applyMigrationSequence,
  defineMigrationSequence,
  type DefinedMigrationSequence,
  type MigrationDefinition,
  type MigrationHistoryAuthorization,
} from '@stendar/control/lifecycle';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  makeLifecyclePersistence,
  parseMigrationHistoryRow,
} from '@stendar/control/lifecycle/assembly';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const tempDirectories: string[] = [];
let migrationResource: SqliteProductDatabaseResource;

const createDatabasePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-lifecycle-'));
  tempDirectories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const withResource = <A>(
  databasePath: string,
  operation: (resource: SqliteProductDatabaseResource) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        fs.existsSync(databasePath)
          ? Effect.void
          : initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
        () =>
          Effect.flatMap(
            openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
            (resource) =>
              resource.kind === 'healthy'
                ? operation(resource)
                : Effect.fail(new Error('expected a healthy fixture database')),
          ),
      ),
    ),
  );

const migration = (
  id: string,
  tableName: string,
  definition: Readonly<Record<string, unknown>> = { columns: ['id'] },
): MigrationDefinition => ({
  kind: 'transactional',
  id,
  compatibilityClass: 'backward_compatible',
  semantics: 'fixture-v1',
  definition,
  apply: (context) =>
    Effect.try({
      try: () => {
        migrationResource
          .writeTransaction(context)
          .execute(`CREATE TABLE ${tableName} (id INTEGER PRIMARY KEY)`);
      },
      catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
    }),
});

const authorization = (sequence: DefinedMigrationSequence): MigrationHistoryAuthorization => {
  const sourceHeads = [null, ...sequence.heads] as const;
  return {
    rules: sourceHeads.map((sourceHead, index) => ({
      sourceHead,
      targetHeads: sequence.heads.slice(index),
      compatibilityClasses: ['backward_compatible', 'inverse_available', 'forward_only'],
      semantics: sequence.units.slice(index).map((unit) => unit.semantics),
    })),
  };
};

const makeSqliteLifecyclePersistence = (
  resource: SqliteProductDatabaseResource,
  failBeforeAppendUnitId?: string,
) =>
  makeLifecyclePersistence({
    read: resource.read,
    access: {
      queryValue: (context, sql, parameters) =>
        resource.readTransaction(context).queryValue(sql, parameters),
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) => {
        if (
          failBeforeAppendUnitId !== undefined &&
          sql.startsWith('INSERT INTO stendar_lifecycle_migration_history') &&
          parameters?.[2] === failBeforeAppendUnitId
        ) {
          throw new Error(
            `injected storage failure before ${failBeforeAppendUnitId} history append`,
          );
        }
        resource.writeTransaction(context).execute(sql, parameters);
      },
    },
  });

const readMigrationHistoryRows = (resource: SqliteProductDatabaseResource) =>
  resource.read((context) =>
    Effect.sync(() =>
      resource
        .readTransaction(context)
        .queryRows(
          'SELECT ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics FROM stendar_lifecycle_migration_history ORDER BY ordinal',
        ),
    ),
  );

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('lifecycle migration history', () => {
  it('rejects activation records whose lifecycle bindings do not exist', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
          }),
        ),
        () =>
          Effect.result(
            resource.write((context) =>
              Effect.try({
                try: () => {
                  resource
                    .writeTransaction(context)
                    .execute(
                      'INSERT INTO stendar_lifecycle_activation_records (attempt_id, phase, phase_version, admission_epoch, hold_set_epoch, execution_generation, migration_ordinal, migration_head, lineage_floor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                      ['attempt', 'quiescing', 1, 1, 1, 1, 1, '1'.repeat(64), 1],
                    );
                },
                catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
              }),
            ),
          ),
      ),
    );

    expect(result._tag).toBe('Failure');
  });

  it('rejects activation records that cross-pair a migration ordinal and another migration head', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(
        resource.write((context) =>
          Effect.sync(() => {
            for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(definition.createStatement);
            }
            const access = resource.writeTransaction(context);
            access.execute(
              'INSERT INTO stendar_lifecycle_admission_epochs (epoch, instance_id, recorded_at) VALUES (?, ?, ?)',
              [1, 'fixture-instance', '2026-09-14T00:00:00.000Z'],
            );
            access.execute(
              'INSERT INTO stendar_lifecycle_execution_generations (generation, owner_id, recorded_at) VALUES (?, ?, ?)',
              [1, 'fixture-owner', '2026-09-14T00:00:00.000Z'],
            );
            access.execute(
              'INSERT INTO stendar_lifecycle_migration_history (ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [1, 'one', 'one', '1'.repeat(64), null, '2'.repeat(64), 'forward_only', 'v1'],
            );
            access.execute(
              'INSERT INTO stendar_lifecycle_migration_history (ordinal, migration_id, unit_id, definition_checksum, previous_head, cumulative_head, compatibility_class, semantics) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [
                2,
                'two',
                'two',
                '3'.repeat(64),
                '2'.repeat(64),
                '4'.repeat(64),
                'forward_only',
                'v1',
              ],
            );
          }),
        ),
        () =>
          Effect.result(
            resource.write((context) =>
              Effect.try({
                try: () => {
                  resource
                    .writeTransaction(context)
                    .execute(
                      'INSERT INTO stendar_lifecycle_activation_records (attempt_id, phase, phase_version, admission_epoch, hold_set_epoch, execution_generation, migration_ordinal, migration_head, lineage_floor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                      ['attempt', 'quiescing', 1, 1, 1, 1, 1, '4'.repeat(64), 1],
                    );
                },
                catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
              }),
            ),
          ),
      ),
    );

    expect(result._tag).toBe('Failure');
  });

  it('applies a valid ordered sequence to fresh state and recognizes its cumulative head on reapply', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
      migration('create_actions', 'lifecycle_fixture_actions'),
    ]);
    const first = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return applyMigrationSequence({
        resource,
        persistence,
        sequence,
        authorization: authorization(sequence),
      });
    });
    const second = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return applyMigrationSequence({
        resource,
        persistence,
        sequence,
        authorization: authorization(sequence),
      });
    });

    expect(first).toEqual({
      kind: 'applied',
      appliedUnitIds: ['create_accounts', 'create_actions'],
      head: sequence.head,
    });
    expect(second).toEqual({ kind: 'current', head: sequence.head });
  });

  it('refuses an established database whose migration history table is missing', async () => {
    const databasePath = createDatabasePath();
    await withResource(databasePath, (resource) =>
      resource.write((context) =>
        Effect.sync(() => {
          resource
            .writeTransaction(context)
            .execute('CREATE TABLE established_financial_state (id INTEGER PRIMARY KEY)');
        }),
      ),
    );
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
    ]);
    const result = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence: makeSqliteLifecyclePersistence(resource),
          sequence,
          authorization: authorization(sequence),
        }),
      );
    });

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(MigrationHistoryBlocker);
      expect(result.failure.kind).toBe('MissingMigrationHistory');
    }
  });

  it.each([
    ['changed-checksum', 'MigrationChecksumChanged'],
    ['unknown-id', 'UnknownMigration'],
    ['missing-interior', 'MissingMigrationHistory'],
    ['fork', 'MigrationHistoryFork'],
    ['unsupported-head', 'UnsupportedMigrationHead'],
  ] as const)('refuses %s history without changing the database', async (scenario, blockerKind) => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
      migration('create_actions', 'lifecycle_fixture_actions'),
      migration('create_workflows', 'lifecycle_fixture_workflows'),
    ]);
    await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return applyMigrationSequence({
        resource,
        persistence,
        sequence,
        authorization: authorization(sequence),
      });
    });
    const { result, historyBeforeRefusal, historyAfterRefusal } = await withResource(
      databasePath,
      (resource) => {
        migrationResource = resource;
        const persistence = makeSqliteLifecyclePersistence(resource);
        return Effect.flatMap(
          resource.write((context) =>
            Effect.sync(() => {
              const access = resource.writeTransaction(context);
              if (scenario === 'changed-checksum') {
                access.execute(
                  'UPDATE stendar_lifecycle_migration_history SET definition_checksum = ? WHERE unit_id = ?',
                  ['f'.repeat(64), 'create_actions'],
                );
              }
              if (scenario === 'unknown-id') {
                access.execute(
                  'UPDATE stendar_lifecycle_migration_history SET migration_id = ?, unit_id = ? WHERE unit_id = ?',
                  ['unknown', 'unknown', 'create_actions'],
                );
              }
              if (scenario === 'missing-interior') {
                access.execute(
                  'DELETE FROM stendar_lifecycle_migration_history WHERE unit_id = ?',
                  ['create_actions'],
                );
              }
              if (scenario === 'fork') {
                access.execute(
                  'UPDATE stendar_lifecycle_migration_history SET cumulative_head = ? WHERE unit_id = ?',
                  ['e'.repeat(64), 'create_actions'],
                );
              }
            }),
          ),
          () =>
            Effect.flatMap(readMigrationHistoryRows(resource), (historyBeforeRefusal) =>
              Effect.flatMap(
                Effect.result(
                  applyMigrationSequence({
                    resource,
                    persistence,
                    sequence,
                    authorization:
                      scenario === 'unsupported-head'
                        ? { rules: authorization(sequence).rules.slice(0, 1) }
                        : authorization(sequence),
                  }),
                ),
                (result) =>
                  Effect.map(readMigrationHistoryRows(resource), (historyAfterRefusal) => ({
                    result,
                    historyBeforeRefusal,
                    historyAfterRefusal,
                  })),
              ),
            ),
        );
      },
    );
    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(MigrationHistoryBlocker);
      expect(result.failure.kind).toBe(blockerKind);
    }
    expect(historyAfterRefusal).toEqual(historyBeforeRefusal);
  });

  it('computes the same migration checksum when definition object keys differ only in order', () => {
    const left = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts', {
        table: 'accounts',
        columns: { id: 'integer', name: 'text' },
      }),
    ]);
    const right = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts', {
        columns: { name: 'text', id: 'integer' },
        table: 'accounts',
      }),
    ]);

    expect(left.units[0]?.definitionChecksum).toBe(right.units[0]?.definitionChecksum);
    expect(left.head).toBe(right.head);
  });

  it.each([
    ['empty sequence', () => defineMigrationSequence([])],
    ['empty migration ID', () => defineMigrationSequence([migration('', 'fixture_empty_id')])],
    [
      'duplicate migration ID',
      () =>
        defineMigrationSequence([
          migration('duplicate', 'fixture_duplicate_one'),
          migration('duplicate', 'fixture_duplicate_two'),
        ]),
    ],
    [
      'empty phase ID',
      () =>
        defineMigrationSequence([
          {
            kind: 'phased',
            id: 'phased',
            compatibilityClass: 'backward_compatible',
            semantics: 'fixture-v1',
            definition: {},
            phases: [
              {
                id: '',
                definition: {},
                apply: () => Effect.void,
              },
            ],
          },
        ]),
    ],
    [
      'ambiguous slash-delimited phase ID',
      () =>
        defineMigrationSequence([
          {
            kind: 'phased',
            id: 'phased',
            compatibilityClass: 'backward_compatible',
            semantics: 'fixture-v1',
            definition: {},
            phases: [
              {
                id: 'one/two',
                definition: {},
                apply: () => Effect.void,
              },
            ],
          },
        ]),
    ],
    [
      'non-canonicalizable definition',
      () => defineMigrationSequence([migration('bigint', 'fixture_bigint', { value: BigInt(1) })]),
    ],
    [
      'empty semantics',
      () =>
        defineMigrationSequence([
          {
            ...migration('empty_semantics', 'fixture_empty_semantics'),
            semantics: '',
          },
        ]),
    ],
  ] as const)(
    'refuses malformed migration definitions with a bounded construction error: %s',
    (_, define) => {
      expect(define).toThrow(TypeError);
    },
  );

  it.each([
    ['ordinal', { ordinal: 0 }],
    ['migration ID', { migration_id: '' }],
    ['definition checksum', { definition_checksum: 'not-a-checksum' }],
    ['previous head', { previous_head: 'not-a-head' }],
    ['cumulative head', { cumulative_head: 'not-a-head' }],
    ['compatibility class', { compatibility_class: 'unknown' }],
    ['semantics', { semantics: '' }],
  ] as const)(
    'refuses malformed persisted migration history at the lifecycle boundary: %s',
    (_, patch) => {
      const valid = {
        ordinal: 1,
        migration_id: 'create_accounts',
        unit_id: 'create_accounts',
        definition_checksum: '1'.repeat(64),
        previous_head: null,
        cumulative_head: '2'.repeat(64),
        compatibility_class: 'backward_compatible',
        semantics: 'fixture-v1',
      };

      expect(() => parseMigrationHistoryRow({ ...valid, ...patch })).toThrow(TypeError);
    },
  );

  it('rolls back state and history when history append fails after the migration operation', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
    ]);
    const result = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource, 'create_accounts');
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence,
          sequence,
          authorization: authorization(sequence),
        }),
      );
    });

    expect(result._tag).toBe('Failure');
    await withResource(databasePath, (resource) =>
      resource.read((context) =>
        Effect.sync(() => {
          const access = resource.readTransaction(context);
          expect(
            access.queryValue(
              "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'lifecycle_fixture_accounts'",
            ),
          ).toBe(0);
          expect(
            access.queryValue(
              "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'stendar_lifecycle_migration_history'",
            ),
          ).toBe(0);
        }),
      ),
    );
  });

  it('leaves the last completed phase durable and resumes from that phase after interruption', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      {
        kind: 'phased',
        id: 'build_books',
        compatibilityClass: 'forward_only',
        semantics: 'fixture-v1',
        definition: { purpose: 'fixture' },
        phases: [
          {
            id: 'create',
            definition: { table: 'books' },
            apply: (context) =>
              Effect.try({
                try: () => {
                  migrationResource
                    .writeTransaction(context)
                    .execute(
                      'CREATE TABLE lifecycle_fixture_books (id INTEGER PRIMARY KEY, status TEXT NOT NULL)',
                    );
                },
                catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
              }),
          },
          {
            id: 'seed',
            definition: { status: 'ready' },
            apply: (context) =>
              Effect.try({
                try: () => {
                  migrationResource
                    .writeTransaction(context)
                    .execute('INSERT INTO lifecycle_fixture_books (id, status) VALUES (?, ?)', [
                      1,
                      'ready',
                    ]);
                },
                catch: (cause) => new StorageTransactionError({ kind: 'operation-failed', cause }),
              }),
          },
        ],
      },
    ]);
    const interrupted = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource, 'build_books/seed');
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence,
          sequence,
          authorization: authorization(sequence),
        }),
      );
    });

    expect(interrupted._tag).toBe('Failure');
    const resumed = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return applyMigrationSequence({
        resource,
        persistence,
        sequence,
        authorization: authorization(sequence),
      });
    });

    expect(resumed).toEqual({
      kind: 'applied',
      appliedUnitIds: ['build_books/seed'],
      head: sequence.head,
    });
    await withResource(databasePath, (resource) =>
      resource.read((context) =>
        Effect.sync(() => {
          expect(
            resource
              .readTransaction(context)
              .queryValue('SELECT status FROM lifecycle_fixture_books WHERE id = ?', [1]),
          ).toBe('ready');
        }),
      ),
    );
  });

  it('refuses migration semantics outside the source-authorized set', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
    ]);
    const result = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence,
          sequence,
          authorization: {
            rules: authorization(sequence).rules.map((rule) => ({ ...rule, semantics: [] })),
          },
        }),
      );
    });

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(MigrationHistoryBlocker);
      expect(result.failure.kind).toBe('UnknownMigrationSemantics');
    }
  });

  it('does not recombine independently authorized head, compatibility, and semantics values', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
      {
        ...migration('create_actions', 'lifecycle_fixture_actions'),
        compatibilityClass: 'forward_only',
        semantics: 'fixture-v2',
      },
    ]);
    const result = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      const persistence = makeSqliteLifecyclePersistence(resource);
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence,
          sequence,
          authorization: {
            rules: [
              {
                sourceHead: null,
                targetHeads: sequence.heads,
                compatibilityClasses: ['backward_compatible', 'forward_only'],
                semantics: ['fixture-v1' as (typeof sequence.units)[number]['semantics']],
              },
              {
                sourceHead: sequence.heads[0]!,
                targetHeads: [sequence.head],
                compatibilityClasses: ['backward_compatible'],
                semantics: ['fixture-v2' as (typeof sequence.units)[number]['semantics']],
              },
            ],
          },
        }),
      );
    });

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(MigrationHistoryBlocker);
      expect(result.failure.kind).toBe('UnsupportedMigrationCompatibility');
    }
  });

  it('reauthorizes each migration unit from the newly committed cumulative head', async () => {
    const databasePath = createDatabasePath();
    const sequence = defineMigrationSequence([
      migration('create_accounts', 'lifecycle_fixture_accounts'),
      migration('create_actions', 'lifecycle_fixture_actions'),
    ]);
    const firstUnitOnly: MigrationHistoryAuthorization = {
      rules: [
        {
          sourceHead: null,
          targetHeads: [sequence.heads[0]!],
          compatibilityClasses: ['backward_compatible'],
          semantics: [sequence.units[0]!.semantics],
        },
        {
          sourceHead: sequence.heads[0]!,
          targetHeads: [],
          compatibilityClasses: [],
          semantics: [],
        },
      ],
    };
    const result = await withResource(databasePath, (resource) => {
      migrationResource = resource;
      return Effect.result(
        applyMigrationSequence({
          resource,
          persistence: makeSqliteLifecyclePersistence(resource),
          sequence,
          authorization: firstUnitOnly,
        }),
      );
    });

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(MigrationHistoryBlocker);
      expect(result.failure.kind).toBe('UnsupportedMigrationHead');
    }
    await withResource(databasePath, (resource) =>
      resource.read((context) =>
        Effect.sync(() => {
          const rows = resource
            .readTransaction(context)
            .queryRows('SELECT unit_id FROM stendar_lifecycle_migration_history ORDER BY ordinal');
          expect(rows.map((row) => row.unit_id)).toEqual(['create_accounts']);
          expect(
            resource
              .readTransaction(context)
              .queryValue(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table' AND name = 'lifecycle_fixture_actions'",
              ),
          ).toBe(0);
        }),
      ),
    );
  });
});
