import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import {
  BOOKS_FACT_IDS,
  BOOKS_PERSISTENCE_DEFINITIONS,
  readFillsForOrder,
  readLatestObservation,
  readOrder,
  type BooksPersistenceAccess,
} from '@stendar/control/books/assembly';
import {
  BooksOrderSchema,
  BooksReadInputError,
  BooksStoredFactError,
  CashObservationSchema,
  ExchangeConsequencesSchema,
  ObservationBatchSchema,
  orderId,
  type BooksOrder,
} from '@stendar/control/books';
import { DecimalSchema } from '@stendar/control/contracts';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

const directories: string[] = [];
const children: ChildProcess[] = [];
const hex = (digit: string): string => digit.repeat(32);
const orderIdentifier = `ord_${hex('a')}`;
const secondOrderIdentifier = `ord_${hex('b')}`;
const missingOrderIdentifier = `ord_${hex('c')}`;
const malformedOrderIdentifier = `ord_${hex('g')}`;
const fillIdentifier = `fil_${hex('d')}`;
const secondFillIdentifier = `fil_${hex('e')}`;
const feeIdentifier = `fee_${hex('1')}`;
const secondFeeIdentifier = `fee_${hex('2')}`;
const actionIdentifier = `act_${hex('3')}`;
const secondActionIdentifier = `act_${hex('4')}`;
const firstObservationIdentifier = `obs_${hex('5')}`;
const secondObservationIdentifier = `obs_${hex('6')}`;
const laterObservationIdentifier = `obs_${hex('7')}`;
const bindingId = 'verification-venue';
const observedAt = '2026-10-07T12:00:00.000Z';
const laterObservedAt = '2026-10-07T12:05:00.000Z';
const recordedAt = '2026-10-07T12:00:01.000Z';
const laterRecordedAt = '2026-10-07T12:00:02.000Z';
const expectedTables = [
  'stendar_books_accounts',
  'stendar_books_instruments',
  'stendar_books_orders',
  'stendar_books_fills',
  'stendar_books_acquisitions',
  'stendar_books_fees',
  'stendar_books_cash_observations',
  'stendar_books_holding_observations',
  'stendar_books_contradictions',
];

const createDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-books-persistence-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

const accessFor = (resource: SqliteProductDatabaseResource): BooksPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withDatabase = async <A>(
  databasePath: string,
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: BooksPersistenceAccess;
  }) => Promise<A>,
): Promise<A> => {
  if (!existsSync(databasePath)) {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        return yield* Effect.promise(() => operation({ resource, access: accessFor(resource) }));
      }),
    ),
  );
};

const installSchema = (resource: SqliteProductDatabaseResource) =>
  resource.write((context) =>
    Effect.sync(() => {
      for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
        resource.writeTransaction(context).execute(definition.createStatement);
      }
    }),
  );

const orderParameters = (id: string, actionId: string, recorded: string): readonly unknown[] => [
  id,
  'acct-1',
  'VTK-USD',
  'buy',
  'limit',
  '10',
  '1',
  null,
  'good_til_cancelled',
  'working',
  0,
  '0',
  '10',
  null,
  actionId,
  'agent',
  'agent-1',
  'verification_fixture',
  bindingId,
  1,
  observedAt,
  recorded,
];

const insertOrder = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<BooksPersistenceAccess['execute']>[0],
  id: string,
  actionId: string,
  recorded: string,
): void => {
  resource.writeTransaction(context).execute(
    `INSERT INTO stendar_books_orders (
      order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
      time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
      action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
      provenance_binding_id, source_sequence, observed_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orderParameters(id, actionId, recorded),
  );
};

const insertFill = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<BooksPersistenceAccess['execute']>[0],
  fillId: string,
  order: string,
  providerFillRef: string,
  recorded: string,
): void => {
  resource.writeTransaction(context).execute(
    `INSERT INTO stendar_books_fills (
      fill_id, order_id, provider_fill_ref, quantity, price, action_id, proposing_principal_kind,
      proposing_principal_id, execution_posture, provenance_binding_id, source_sequence, observed_at,
      recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fillId,
      order,
      providerFillRef,
      '4',
      '0.98',
      actionIdentifier,
      'agent',
      'agent-1',
      'verification_fixture',
      bindingId,
      2,
      observedAt,
      recorded,
    ],
  );
};

const insertFee = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<BooksPersistenceAccess['execute']>[0],
  feeId: string,
  fillId: string,
): void => {
  resource.writeTransaction(context).execute(
    `INSERT INTO stendar_books_fees (
      fee_id, fill_id, asset, amount, action_id, proposing_principal_kind, proposing_principal_id,
      execution_posture, provenance_binding_id, source_sequence, observed_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      feeId,
      fillId,
      'USD',
      '0.01',
      actionIdentifier,
      'agent',
      'agent-1',
      'verification_fixture',
      bindingId,
      2,
      observedAt,
      recordedAt,
    ],
  );
};

const insertCash = (
  resource: SqliteProductDatabaseResource,
  context: Parameters<BooksPersistenceAccess['execute']>[0],
  id: string,
  amount: string,
  sequence: number | null,
  observed: string,
  recorded: string,
): void => {
  resource.writeTransaction(context).execute(
    `INSERT INTO stendar_books_cash_observations (
      observation_id, account_id, asset, amount, execution_posture, provenance_binding_id,
      source_sequence, observed_at, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, 'acct-1', 'USD', amount, 'verification_fixture', bindingId, sequence, observed, recorded],
  );
};

const failureText = (failure: unknown): string => {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === undefined || value === null) return;
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (value instanceof Error) parts.push(value.message);
    if (typeof value === 'object' && 'cause' in value) {
      visit(value.cause, depth + 1);
    }
  };
  visit(failure, 0);
  return parts.join('\n');
};

const provenance = {
  bindingId,
  sourceSequence: 1,
  observedAt,
};

const storedOrder = (quantity: string): unknown => ({
  id: orderIdentifier,
  accountId: 'acct-1',
  instrumentId: 'VTK-USD',
  side: 'buy',
  orderType: 'limit',
  quantity,
  limitPrice: '1',
  worstPrice: null,
  timeInForce: 'good_til_cancelled',
  status: 'working',
  cancellationPending: false,
  filledQuantity: '0',
  remainingQuantity: '10',
  grossProceeds: null,
  actionId: actionIdentifier,
  proposingPrincipalKind: 'agent',
  proposingPrincipalId: 'agent-1',
  executionPosture: 'verification_fixture',
  provenance,
  recordedAt,
});

const stopChild = (child: ChildProcess): void => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
};

const waitForChildOutput = (child: ChildProcess, expected: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    let errorOutput = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(expected)) {
        cleanup();
        resolve();
      }
    };
    const onErrorData = (chunk: Buffer) => {
      errorOutput += chunk.toString();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child exited before readiness: code=${String(code)} signal=${String(signal)} stderr=${errorOutput}`,
        ),
      );
    };
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErrorData);
      child.off('exit', onExit);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErrorData);
    child.on('exit', onExit);
  });

const spawnOrderProcess = (databasePath: string, mode: 'commit' | 'hold'): ChildProcess => {
  const adapterUrl = new URL('../../src/adapters/sqlite-product-database.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        import { Effect, Scope } from 'effect';
        import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
        import {
          initializeFreshSqliteProductDatabase,
          openSqliteProductDatabase,
        } from ${JSON.stringify(adapterUrl)};
        const databasePath = ${JSON.stringify(databasePath)};
        const mode = ${JSON.stringify(mode)};
        await Effect.runPromise(initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }));
        const scope = await Effect.runPromise(Scope.make());
        const resource = await Effect.runPromise(
          openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }).pipe(
            Effect.provideService(Scope.Scope, scope),
          ),
        );
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        await Effect.runPromise(resource.write((context) => Effect.sync(() => {
          for (const definition of BOOKS_PERSISTENCE_DEFINITIONS) {
            resource.writeTransaction(context).execute(definition.createStatement);
          }
        })));
        const insert = (context) => {
          resource.writeTransaction(context).execute(
            \`INSERT INTO stendar_books_orders (
              order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
              time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
              action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
              provenance_binding_id, source_sequence, observed_at, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)\`,
            ${JSON.stringify(orderParameters(orderIdentifier, actionIdentifier, recordedAt))},
          );
        };
        if (mode === 'commit') {
          await Effect.runPromise(resource.write((context) => Effect.sync(() => insert(context))));
          process.stdout.write('committed\\n');
        } else {
          await Effect.runPromise(resource.write((context) => Effect.gen(function* () {
            insert(context);
            process.stdout.write('holding\\n');
            yield* Effect.never;
          })));
        }
        setInterval(() => {}, 1000);
      `,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  return child;
};

afterEach(() => {
  for (const child of children.splice(0)) stopChild(child);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('books persistence definitions', () => {
  it('applies the M3 books tables on a fresh database and keeps them when applied again', async () => {
    const databasePath = createDatabasePath();
    const names = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(installSchema(resource));
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access
              .queryRows(
                context,
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'stendar_books_%' ORDER BY name",
              )
              .map((row) => row.name),
          ),
        ),
      );
    });

    expect(BOOKS_PERSISTENCE_DEFINITIONS.map((definition) => definition.tableName)).toEqual(
      expectedTables,
    );
    expect(BOOKS_FACT_IDS).toEqual({
      accounts: 'books.accounts',
      instruments: 'books.instruments',
      orders: 'books.orders',
      fills: 'books.fills',
      acquisitions: 'books.acquisitions',
      fees: 'books.fees',
      observations: 'books.observations',
      contradictions: 'books.contradictions',
    });
    expect(
      BOOKS_PERSISTENCE_DEFINITIONS.filter(
        (definition) => definition.factId === 'books.observations',
      ).map((definition) => definition.tableName),
    ).toEqual(['stendar_books_cash_observations', 'stendar_books_holding_observations']);
    expect([...names].sort()).toEqual([...expectedTables].sort());
  });

  it('keeps the first fee when a second fee for the same fill is rejected', async () => {
    const databasePath = createDatabasePath();
    const stored = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
            insertFill(resource, context, fillIdentifier, orderIdentifier, 'fill-1', recordedAt);
            insertFee(resource, context, feeIdentifier, fillIdentifier);
          }),
        ),
      );
      const duplicate = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              insertFee(resource, context, secondFeeIdentifier, fillIdentifier);
            }),
          ),
        ),
      );
      const fees = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access.queryRows(
              context,
              'SELECT fee_id, amount FROM stendar_books_fees ORDER BY fee_id',
            ),
          ),
        ),
      );
      return { duplicate, fees };
    });

    expect(stored.duplicate._tag).toBe('Failure');
    if (stored.duplicate._tag === 'Failure') {
      const text = failureText(stored.duplicate.failure);
      expect(text).toContain('UNIQUE constraint failed');
      expect(text).toContain('stendar_books_fees.fill_id');
    }
    expect(stored.fees).toEqual([{ fee_id: feeIdentifier, amount: '0.01' }]);
  });

  it('rejects a fill whose order is not in stendar_books_orders', async () => {
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      const inserted = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              insertFill(
                resource,
                context,
                fillIdentifier,
                missingOrderIdentifier,
                'fill-1',
                recordedAt,
              );
            }),
          ),
        ),
      );
      const fills = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => access.queryRows(context, 'SELECT fill_id FROM stendar_books_fills')),
        ),
      );
      return { inserted, fills };
    });

    expect(result.inserted._tag).toBe('Failure');
    if (result.inserted._tag === 'Failure') {
      expect(failureText(result.inserted.failure)).toContain('FOREIGN KEY constraint failed');
    }
    expect(result.fills).toEqual([]);
  });

  it('rejects an order identifier outside ord_[0-9a-f]{32}', async () => {
    expect(() => orderId(malformedOrderIdentifier)).toThrow(TypeError);
    expect(orderId(orderIdentifier)).toBe(orderIdentifier);
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      const inserted = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              insertOrder(
                resource,
                context,
                malformedOrderIdentifier,
                actionIdentifier,
                recordedAt,
              );
            }),
          ),
        ),
      );
      const orders = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => access.queryRows(context, 'SELECT order_id FROM stendar_books_orders')),
        ),
      );
      return { inserted, orders };
    });

    expect(result.inserted._tag).toBe('Failure');
    if (result.inserted._tag === 'Failure') {
      expect(failureText(result.inserted.failure)).toContain('CHECK constraint failed');
    }
    expect(result.orders).toEqual([]);
  });

  it('rejects a negative amount string and accepts a canonical non-negative decimal', () => {
    expect(
      CashObservationSchema.safeParse({
        id: firstObservationIdentifier,
        accountId: 'acct-1',
        asset: 'USD',
        amount: '-1',
        executionPosture: 'verification_fixture',
        provenance,
        recordedAt,
      }).success,
    ).toBe(false);
    expect(BooksOrderSchema.safeParse(storedOrder('-1')).success).toBe(false);
    expect(BooksOrderSchema.safeParse(storedOrder('1.0')).success).toBe(false);
    expect(BooksOrderSchema.safeParse(storedOrder('01')).success).toBe(false);
    const parsed = BooksOrderSchema.safeParse(storedOrder('10'));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.quantity).toBe('10');
    expect(BooksOrderSchema.safeParse(storedOrder('0')).success).toBe(true);
    expect(BooksOrderSchema.safeParse(storedOrder('0.5')).success).toBe(true);
  });

  it('rejects exchange consequences that repeat a fill id', () => {
    expect(
      ExchangeConsequencesSchema.safeParse({
        executionPosture: 'verification_fixture',
        provenance,
        actionId: actionIdentifier,
        proposingPrincipalKind: 'agent',
        proposingPrincipalId: 'agent-1',
        order: {
          id: orderIdentifier,
          accountId: 'acct-1',
          instrumentId: 'VTK-USD',
          side: 'buy',
          orderType: 'limit',
          quantity: '10',
          limitPrice: '1',
          worstPrice: null,
          timeInForce: 'good_til_cancelled',
          status: 'working',
          cancellationPending: false,
        },
        fills: [
          {
            id: fillIdentifier,
            providerFillRef: 'fill-1',
            quantity: '4',
            price: '0.98',
            fee: { id: feeIdentifier, amount: '0.01', asset: 'USD' },
          },
          {
            id: fillIdentifier,
            providerFillRef: 'fill-2',
            quantity: '2',
            price: '1',
            fee: { id: secondFeeIdentifier, amount: '0.01', asset: 'USD' },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('accepts an observation batch whose items use different postures', () => {
    expect(
      ObservationBatchSchema.safeParse({
        accounts: [
          {
            accountId: 'acct-1',
            executionPosture: 'verification_fixture',
            provenance,
          },
        ],
        instruments: [],
        cash: [
          {
            accountId: 'acct-1',
            asset: 'USD',
            amount: '10',
            executionPosture: 'paper_mode',
            provenance,
          },
        ],
        holdings: [],
      }).success,
    ).toBe(true);
  });

  it('rejects an instrument id that is not base-quote', async () => {
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource }) => {
      await Effect.runPromise(installSchema(resource));
      const orderParametersWithInstrument = [
        ...orderParameters(orderIdentifier, actionIdentifier, recordedAt),
      ];
      orderParametersWithInstrument[2] = 'btc-usd';
      const orderInserted = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              resource.writeTransaction(context).execute(
                `INSERT INTO stendar_books_orders (
                  order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
                  time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
                  action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
                  provenance_binding_id, source_sequence, observed_at, recorded_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                orderParametersWithInstrument,
              );
            }),
          ),
        ),
      );
      const holdingInserted = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              resource.writeTransaction(context).execute(
                `INSERT INTO stendar_books_holding_observations (
                  observation_id, account_id, instrument_id, quantity, execution_posture,
                  provenance_binding_id, source_sequence, observed_at, recorded_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                  firstObservationIdentifier,
                  'acct-1',
                  'hello',
                  '1',
                  'verification_fixture',
                  bindingId,
                  1,
                  observedAt,
                  recordedAt,
                ],
              );
            }),
          ),
        ),
      );
      return { orderInserted, holdingInserted };
    });

    expect(result.orderInserted._tag).toBe('Failure');
    expect(result.holdingInserted._tag).toBe('Failure');
    if (result.orderInserted._tag === 'Failure') {
      expect(failureText(result.orderInserted.failure)).toContain('CHECK constraint failed');
    }
    if (result.holdingInserted._tag === 'Failure') {
      expect(failureText(result.holdingInserted.failure)).toContain('CHECK constraint failed');
    }
  });

  it('rejects a negative amount string in a cash observation column', async () => {
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      const inserted = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              insertCash(
                resource,
                context,
                firstObservationIdentifier,
                '-1',
                1,
                observedAt,
                recordedAt,
              );
            }),
          ),
        ),
      );
      const canonical = await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertCash(
              resource,
              context,
              firstObservationIdentifier,
              '0',
              1,
              observedAt,
              recordedAt,
            );
            insertCash(
              resource,
              context,
              secondObservationIdentifier,
              '0.5',
              2,
              laterObservedAt,
              laterRecordedAt,
            );
          }),
        ),
      );
      const rows = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access.queryRows(
              context,
              'SELECT amount FROM stendar_books_cash_observations ORDER BY source_sequence',
            ),
          ),
        ),
      );
      return { inserted, rows, canonical };
    });

    expect(result.inserted._tag).toBe('Failure');
    if (result.inserted._tag === 'Failure') {
      expect(failureText(result.inserted.failure)).toContain('CHECK constraint failed');
    }
    expect(result.canonical).toBeUndefined();
    expect(result.rows).toEqual([{ amount: '0' }, { amount: '0.5' }]);
  });

  it('reads a committed order and its fills after the database scope is released', async () => {
    const databasePath = createDatabasePath();
    await withDatabase(databasePath, async ({ resource }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
            insertFill(
              resource,
              context,
              secondFillIdentifier,
              orderIdentifier,
              'fill-2',
              laterRecordedAt,
            );
            insertFill(resource, context, fillIdentifier, orderIdentifier, 'fill-1', recordedAt);
          }),
        ),
      );
    });

    const stored = await withDatabase(databasePath, async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => ({
            order: readOrder(context, access, orderIdentifier),
            fills: readFillsForOrder(context, access, orderIdentifier),
          })),
        ),
      ),
    );

    expect(stored.order).toMatchObject({
      id: orderId(orderIdentifier),
      quantity: DecimalSchema.parse('10'),
      executionPosture: 'verification_fixture',
      provenance: { bindingId, sourceSequence: 1, observedAt },
      actionId: actionIdentifier,
      proposingPrincipalKind: 'agent',
      proposingPrincipalId: 'agent-1',
    } satisfies Partial<BooksOrder>);
    expect(stored.fills.map((fill) => fill.id)).toEqual([fillIdentifier, secondFillIdentifier]);
  });

  it('orders fills by recorded instant when the offsets differ', async () => {
    const databasePath = createDatabasePath();
    const fills = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
            insertFill(
              resource,
              context,
              fillIdentifier,
              orderIdentifier,
              'fill-offset',
              '2026-10-07T11:00:03.000-01:00',
            );
            insertFill(
              resource,
              context,
              secondFillIdentifier,
              orderIdentifier,
              'fill-z',
              '2026-10-07T12:00:02.000Z',
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => readFillsForOrder(context, access, orderIdentifier)),
        ),
      );
    });

    expect(fills.map((fill) => fill.id)).toEqual([secondFillIdentifier, fillIdentifier]);
  });

  it('orders fills by recorded instant when one timestamp omits the fraction', async () => {
    const databasePath = createDatabasePath();
    const fills = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
            insertFill(
              resource,
              context,
              fillIdentifier,
              orderIdentifier,
              'fill-fraction',
              '2026-10-07T12:00:00.001Z',
            );
            insertFill(
              resource,
              context,
              secondFillIdentifier,
              orderIdentifier,
              'fill-whole',
              '2026-10-07T12:00:00Z',
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => readFillsForOrder(context, access, orderIdentifier)),
        ),
      );
    });

    expect(fills.map((fill) => fill.id)).toEqual([secondFillIdentifier, fillIdentifier]);
  });

  it('orders observations with no source sequence by observed time', async () => {
    const databasePath = createDatabasePath();
    const latest = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertCash(
              resource,
              context,
              firstObservationIdentifier,
              '5',
              null,
              observedAt,
              laterRecordedAt,
            );
            insertCash(
              resource,
              context,
              laterObservationIdentifier,
              '9',
              null,
              laterObservedAt,
              recordedAt,
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            readLatestObservation(context, access, {
              kind: 'cash',
              bindingId,
              accountId: 'acct-1',
              asset: 'USD',
            }),
          ),
        ),
      );
    });

    expect(latest?.id).toBe(laterObservationIdentifier);
    expect(latest).toMatchObject({ amount: '9' });
  });

  it('orders equal source sequences by observed time', async () => {
    const databasePath = createDatabasePath();
    const latest = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertCash(
              resource,
              context,
              firstObservationIdentifier,
              '5',
              5,
              observedAt,
              laterRecordedAt,
            );
            insertCash(
              resource,
              context,
              secondObservationIdentifier,
              '6',
              5,
              laterObservedAt,
              recordedAt,
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            readLatestObservation(context, access, {
              kind: 'cash',
              bindingId,
              accountId: 'acct-1',
              asset: 'USD',
            }),
          ),
        ),
      );
    });

    expect(latest?.id).toBe(secondObservationIdentifier);
    expect(latest).toMatchObject({ amount: '6' });
    expect(latest?.provenance.sourceSequence).toBe(5);
  });

  it('breaks equal observation instants by recorded time', async () => {
    const databasePath = createDatabasePath();
    const latest = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertCash(
              resource,
              context,
              firstObservationIdentifier,
              '5',
              null,
              '2026-10-07T12:00:00.000Z',
              '2026-10-07T13:00:01.000+01:00',
            );
            insertCash(
              resource,
              context,
              secondObservationIdentifier,
              '6',
              null,
              '2026-10-07T13:00:00.000+01:00',
              '2026-10-07T12:00:02.000Z',
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            readLatestObservation(context, access, {
              kind: 'cash',
              bindingId,
              accountId: 'acct-1',
              asset: 'USD',
            }),
          ),
        ),
      );
    });

    expect(latest?.id).toBe(secondObservationIdentifier);
    expect(latest).toMatchObject({ amount: '6' });
  });

  it('breaks equal recorded instants by observation id', async () => {
    const databasePath = createDatabasePath();
    const latest = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            insertCash(
              resource,
              context,
              secondObservationIdentifier,
              '6',
              null,
              '2026-10-07T12:00:00.000Z',
              '2026-10-07T12:00:01.000Z',
            );
            insertCash(
              resource,
              context,
              firstObservationIdentifier,
              '5',
              null,
              '2026-10-07T13:00:00.000+01:00',
              '2026-10-07T13:00:01.000+01:00',
            );
          }),
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            readLatestObservation(context, access, {
              kind: 'cash',
              bindingId,
              accountId: 'acct-1',
              asset: 'USD',
            }),
          ),
        ),
      );
    });

    expect(latest?.id).toBe(secondObservationIdentifier);
  });

  it('returns the highest source sequence for every observation id and insert order', async () => {
    const middleObservedAt = '2026-10-07T12:02:00.000Z';
    const logicalRows = [
      { amount: '10', sequence: 10, observed: observedAt },
      { amount: '5', sequence: 5, observed: laterObservedAt },
      { amount: '7', sequence: null, observed: middleObservedAt },
    ] as const;
    const identifiers = [
      firstObservationIdentifier,
      secondObservationIdentifier,
      laterObservationIdentifier,
    ] as const;
    const idAssignments = [
      [identifiers[0], identifiers[1], identifiers[2]],
      [identifiers[0], identifiers[2], identifiers[1]],
      [identifiers[1], identifiers[0], identifiers[2]],
      [identifiers[1], identifiers[2], identifiers[0]],
      [identifiers[2], identifiers[0], identifiers[1]],
      [identifiers[2], identifiers[1], identifiers[0]],
    ] as const;

    for (const assignment of idAssignments) {
      for (const insertForward of [true, false]) {
        const rows = logicalRows.map((row, index) => {
          const id = assignment[index];
          assert(id !== undefined);
          return { id, amount: row.amount, sequence: row.sequence, observed: row.observed };
        });
        const ordered = insertForward ? rows : [...rows].reverse();
        const databasePath = createDatabasePath();
        const latest = await withDatabase(databasePath, async ({ resource, access }) => {
          await Effect.runPromise(installSchema(resource));
          await Effect.runPromise(
            resource.write((context) =>
              Effect.sync(() => {
                for (const row of ordered) {
                  insertCash(
                    resource,
                    context,
                    row.id,
                    row.amount,
                    row.sequence,
                    row.observed,
                    recordedAt,
                  );
                }
              }),
            ),
          );
          return Effect.runPromise(
            resource.read((context) =>
              Effect.sync(() =>
                readLatestObservation(context, access, {
                  kind: 'cash',
                  bindingId,
                  accountId: 'acct-1',
                  asset: 'USD',
                }),
              ),
            ),
          );
        });

        expect(latest?.id).toBe(assignment[0]);
        expect(latest).toMatchObject({ amount: '10' });
        expect(latest?.provenance.sourceSequence).toBe(10);
      }
    }
  });

  it('fails a read when a stored order time is not a timestamp', async () => {
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            resource.writeTransaction(context).execute(
              `INSERT INTO stendar_books_orders (
                order_id, account_id, instrument_id, side, order_type, quantity, limit_price, worst_price,
                time_in_force, status, cancellation_pending, filled_quantity, remaining_quantity, gross_proceeds,
                action_id, proposing_principal_kind, proposing_principal_id, execution_posture,
                provenance_binding_id, source_sequence, observed_at, recorded_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                ...orderParameters(orderIdentifier, actionIdentifier, recordedAt).slice(0, 21),
                'not-a-time',
              ],
            );
          }),
        ),
      );
      try {
        await Effect.runPromise(
          resource.read((context) =>
            Effect.sync(() => readOrder(context, access, orderIdentifier)),
          ),
        );
        return null;
      } catch (cause) {
        return cause;
      }
    });

    expect(result).toBeInstanceOf(BooksStoredFactError);
  });

  it('leaves no order when the write fails after the insert', async () => {
    const databasePath = createDatabasePath();
    const stored = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      let failed = false;
      try {
        await Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() => {
              insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
              throw new Error('injected failure after order insert');
            }),
          ),
        );
      } catch (cause) {
        failed =
          cause instanceof Error && cause.message.includes('injected failure after order insert');
      }
      const order = await Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      );
      return { failed, order };
    });

    expect(stored.failed).toBe(true);
    expect(stored.order).toBeNull();
  });

  it('keeps both orders when two writes commit concurrently', async () => {
    const databasePath = createDatabasePath();
    const orders = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        Effect.all(
          [
            resource.write((context) =>
              Effect.sync(() => {
                insertOrder(resource, context, orderIdentifier, actionIdentifier, recordedAt);
              }),
            ),
            resource.write((context) =>
              Effect.sync(() => {
                insertOrder(
                  resource,
                  context,
                  secondOrderIdentifier,
                  secondActionIdentifier,
                  laterRecordedAt,
                );
              }),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            [orderIdentifier, secondOrderIdentifier].map(
              (id) => readOrder(context, access, id)?.id,
            ),
          ),
        ),
      );
    });

    expect(orders).toEqual([orderIdentifier, secondOrderIdentifier]);
  });

  it('reads an order committed before the writing process is killed', async () => {
    const databasePath = createDatabasePath();
    const child = spawnOrderProcess(databasePath, 'commit');
    try {
      await waitForChildOutput(child, 'committed');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withDatabase(databasePath, async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      ),
    );

    expect(stored?.id).toBe(orderIdentifier);
    expect(stored?.quantity).toBe('10');
  }, 30_000);

  it('leaves no order when the writing process is killed before commit', async () => {
    const databasePath = createDatabasePath();
    const child = spawnOrderProcess(databasePath, 'hold');
    try {
      await waitForChildOutput(child, 'holding');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withDatabase(databasePath, async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) => Effect.sync(() => readOrder(context, access, orderIdentifier))),
      ),
    );

    expect(stored).toBeNull();
  }, 30_000);

  it('rejects a malformed order id and observation identity before reading', async () => {
    const databasePath = createDatabasePath();
    const result = await withDatabase(databasePath, async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource));
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => {
            let orderError: unknown;
            let identityError: unknown;
            try {
              readOrder(context, access, malformedOrderIdentifier);
            } catch (cause) {
              orderError = cause;
            }
            try {
              readLatestObservation(context, access, {
                kind: 'cash',
                bindingId,
                accountId: 'acct-1',
              });
            } catch (cause) {
              identityError = cause;
            }
            return { orderError, identityError };
          }),
        ),
      );
    });

    expect(result.orderError).toBeInstanceOf(BooksReadInputError);
    expect(result.identityError).toBeInstanceOf(BooksReadInputError);
  });
});
